import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from 'grammy/types'
import { CodexInbox } from '../../src/codex/inbox.js'
import { ownerProvenance, turnIntent } from '../../src/codex/provenance.js'
import { classifyTurn, ownerOrigin } from '../../src/codex/turn-origin.js'

const owner = { id: 12, is_bot: false as const, first_name: 'Owner' }
const chat = { id: 12, type: 'private' as const, first_name: 'Owner' }
const channel = { id: -1001234567890, type: 'channel' as const, title: 'News' }
const origin = { type: 'channel' as const, date: 10, chat: channel, message_id: 40 }
const message = (id: number, text: string, extra?: Partial<Message>): Message =>
  ({ message_id: id, date: 12, from: owner, chat, text, ...extra }) as Message

function withInbox(run: (inbox: CodexInbox, root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'krot-forward-'))
  try { run(new CodexInbox(root, owner.id), root) } finally { rmSync(root, { force: true, recursive: true }) }
}

function take(inbox: CodexInbox, input: Message) {
  expect(inbox.receive(input, ownerProvenance)).toBe('accepted')
  expect(inbox.take()).toEqual([input])
}

// Single session (docs/design/single-session.md, S1): a forwarded post is an ordinary turn on the one main
// thread, inside the data envelope; nothing routes later messages to a separate discussion thread.

test('S1: the inbox has no forward routing; a plain question after a forward is an ordinary queued turn', () =>
  withInbox((inbox, root) => {
    expect('forwardRoute' in inbox).toBe(false)
    expect('shouldQueueForward' in inbox).toBe(false)
    take(inbox, message(10, 'First post', { forward_origin: origin }))
    inbox.assignTurn(10, 'turn-1')
    inbox.finish(10)
    take(inbox, message(11, 'О чём он и из какого канала?'))
    inbox.finish(11)
    const saved = JSON.parse(readFileSync(join(root, 'codex-inbox.json'), 'utf8'))
    expect(saved.forwards).toBeUndefined()
    expect(saved.forwardFocus).toBeUndefined()
    expect(saved.forwardWaits).toBeUndefined()
    // A main-thread turn of a forward registers no guest thread.
    expect(inbox.guestThreads()).toEqual([])
  }))

test('S1: a plain album after a forward may steer the main turn; a forwarded album never does', () => withInbox(inbox => {
  const photo = [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }]
  take(inbox, message(10, 'Post', { forward_origin: origin }))
  const a = message(12, '', { media_group_id: 'qa', photo, caption: 'Сравни с постом' } as Partial<Message>)
  const b = message(13, '', { media_group_id: 'qa', photo } as Partial<Message>)
  for (const item of [a, b]) {
    delete (item as { text?: string }).text
    expect(inbox.receive(item, ownerProvenance)).toBe('accepted')
  }
  expect(inbox.claimAlbumFollowUp('qa')?.map(item => item.message_id)).toEqual([12, 13])
  inbox.finishFollowUp(12)
  const forwarded = message(20, 'Album', { media_group_id: 'fw', photo, forward_origin: origin })
  expect(inbox.receive(forwarded, ownerProvenance)).toBe('accepted')
  expect(inbox.claimAlbumFollowUp('fw')).toBeUndefined()
}))

test('S1: a saved inbox with forward discussions loads; their threads stay guests; the fields are dropped', () =>
  withInbox((_, root) => {
    const file = join(root, 'codex-inbox.json')
    const waiting = message(11, 'О чём он?')
    writeFileSync(file, JSON.stringify({
      ready: [[waiting]], albums: {}, accepted: [11], origins: { 11: { origin: 'owner' } },
      forwards: [{ thread: 'forward-thread', messages: [10] }], forwardFocus: 'forward-thread',
      forwardWaits: { 11: 10 },
    }))
    const inbox = new CodexInbox(root, owner.id)
    expect(inbox.isGuestThread('forward-thread')).toBe(true)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.forwards).toBeUndefined()
    expect(saved.forwardFocus).toBeUndefined()
    expect(saved.forwardWaits).toBeUndefined()
    expect(readFileSync(join(root, 'codex-guests.log'), 'utf8')).toContain('forward-thread')
    // The message that waited for that discussion is an ordinary owner turn now.
    expect(inbox.take()).toEqual([waiting])
    expect(inbox.provenance(11)).toEqual(ownerProvenance)
    expect(new CodexInbox(root, owner.id).isGuestThread('forward-thread')).toBe(true)
  }))

test('S1: a forward runs as a foreign-origin turn on main: not isolated, no owner memory or permissions', () => {
  const forward = message(10, '/memory approve 1', { forward_from: owner, forward_date: 10 } as Partial<Message>)
  for (const brain of [false, true]) {
    const turn = classifyTurn([forward], owner.id, ownerProvenance, { brain, key: 'test' })
    expect(turn).toMatchObject({ origin: 'owner-forward', isolate: false, role: 'guest' })
    expect(ownerOrigin(turn)).toBeUndefined()
    expect(turnIntent(turn, {
      message: forward, editing: false, verification: false, selfRestart: true,
      directBackend: true, restartHandoff: true, thread: 'main', pending: undefined,
    })).toMatchObject({ ownerTurn: false, mayRestartBridge: false, clearPendingOwnerTask: false })
  }
  // The owner's own plain words after it are his again.
  const follow = message(11, 'Запомни этот пост.')
  expect(ownerOrigin(classifyTurn([follow], owner.id, ownerProvenance, { brain: false, key: 'test' }))).toBeDefined()
})

test('S1: with Brain on, a pasted block quote runs on main as a foreign origin, never isolated', () => {
  const quoted = message(11, 'Чужой текст', { entities: [{ type: 'blockquote', offset: 0, length: 11 }] })
  const turn = classifyTurn([quoted], owner.id, ownerProvenance, { brain: true, key: 'test', replyBotId: 7 })
  expect(turn).toMatchObject({ isolate: false, role: 'guest' })
  expect(ownerOrigin(turn)).toBeUndefined()
})

test('item 3: guest threads live in their own append-only store; inbox saves never rewrite them', () =>
  withInbox((_, root) => {
    // A file from before the store: its guests move to the store once and leave the inbox file.
    writeFileSync(join(root, 'codex-inbox.json'), JSON.stringify({
      ready: [], albums: {}, accepted: [], origins: {}, forwards: [{ thread: 'legacy-forward', messages: [1] }],
      guests: Array.from({ length: 2000 }, (_, i) => 'thread-' + i),
    }))
    const inbox = new CodexInbox(root, owner.id)
    const store = join(root, 'codex-guests.log')
    expect(readFileSync(join(root, 'codex-inbox.json'), 'utf8')).not.toContain('thread-1999')
    expect(inbox.isGuestThread('thread-0') && inbox.isGuestThread('thread-1999') && inbox.isGuestThread('legacy-forward')).toBe(true)
    // An ordinary queue write costs the same however many guests exist.
    const before = statSync(join(root, 'codex-inbox.json')).size
    expect(inbox.receive(message(5, 'Привет'), ownerProvenance)).toBe('accepted')
    expect(statSync(join(root, 'codex-inbox.json')).size - before).toBeLessThan(400)
    // A new guest appends one line; a known one writes nothing.
    const size = statSync(store).size
    inbox.registerGuestThread('new-guest')
    expect(statSync(store).size).toBe(size + 'new-guest\n'.length)
    inbox.registerGuestThread('new-guest')
    inbox.registerGuestThread('thread-7')
    expect(statSync(store).size).toBe(size + 'new-guest\n'.length)
    expect(readFileSync(join(root, 'codex-inbox.json'), 'utf8')).not.toContain('new-guest')
    const restarted = new CodexInbox(root, owner.id)
    expect(restarted.isGuestThread('new-guest') && restarted.isGuestThread('thread-1999')).toBe(true)
    expect(restarted.isGuestThread('thread-2000')).toBe(false)
    expect(restarted.guestThreads()).toHaveLength(2002)
  }))

