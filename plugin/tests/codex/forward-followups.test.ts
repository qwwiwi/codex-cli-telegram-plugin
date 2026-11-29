import { expect, spyOn, test } from 'bun:test'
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
  return inbox.forwardRoute([input])
}

test('forward → plain question → clarification uses the same isolated discussion after restart', () => withInbox((inbox, root) => {
  const post = message(10, 'First post', { forward_origin: origin })
  expect(take(inbox, post)).toEqual({ kind: 'forward' })
  inbox.assignTurn(10, 'turn-1', 'first-post')
  inbox.finish(10)

  const question = message(11, 'О чём он и из какого канала?')
  const restarted = new CodexInbox(root, owner.id)
  expect(take(restarted, question)).toEqual({ kind: 'follow-up', thread: 'first-post' })
  restarted.assignTurn(11, 'turn-2', 'first-post')
  restarted.finish(11)
  expect(take(restarted, message(12, 'Уточни автора'))).toEqual({ kind: 'follow-up', thread: 'first-post' })
}))

test('two forwards: «последний» selects the second; replying to the first overrides focus', () => withInbox(inbox => {
  const first = message(10, 'First post', { forward_origin: origin })
  const second = message(11, 'Second post', { forward_origin: { ...origin, message_id: 41 } })
  for (const [post, thread] of [[first, 'first-post'], [second, 'second-post']] as const) {
    expect(take(inbox, post)).toEqual({ kind: 'forward' })
    inbox.assignTurn(post.message_id, 'turn', thread)
    inbox.finish(post.message_id)
  }
  expect(take(inbox, message(12, 'О чём последний?'))).toEqual({ kind: 'follow-up', thread: 'second-post' })
  inbox.finish(12)
  const reply = message(13, 'А о чём этот?', { reply_to_message: first as NonNullable<Message['reply_to_message']> })
  expect(take(inbox, reply)).toEqual({ kind: 'follow-up', thread: 'first-post' })
  inbox.assignTurn(13, 'turn', 'first-post')
  inbox.finish(13)
  expect(take(inbox, message(14, 'Из какого канала?'))).toEqual({ kind: 'follow-up', thread: 'first-post' })
  inbox.finish(14)
  expect(take(inbox, message(15, 'Всё же о чём последний?'))).toEqual({ kind: 'follow-up', thread: 'second-post' })
}))

test('a forwarded album runs before its early plain follow-up and every fragment selects that discussion', () => withInbox(inbox => {
  const photo = [{ file_id: 'pic', file_unique_id: 'pic', width: 1, height: 1 }]
  const first = message(20, 'Album', { media_group_id: 'album', photo, forward_origin: origin })
  const later = message(21, 'Second photo', { media_group_id: 'album', photo, forward_origin: origin })
  const follow = message(22, 'Что на них?')
  for (const item of [first, follow, later]) expect(inbox.receive(item, ownerProvenance)).toBe('accepted')
  expect(inbox.take()).toBeUndefined()
  expect(inbox.sealAlbum('album')).toBe(true)
  expect(inbox.take()).toEqual([first, later])
  expect(inbox.forwardRoute([first, later])).toEqual({ kind: 'forward' })
  inbox.assignTurn(20, 'turn', 'album-thread')
  inbox.finish(20)
  expect(inbox.take()).toEqual([follow])
  expect(inbox.forwardRoute([follow])).toEqual({ kind: 'follow-up', thread: 'album-thread' })
  inbox.finish(22)
  expect(take(inbox, message(23, 'А этот?', { reply_to_message: later as NonNullable<Message['reply_to_message']> })))
    .toEqual({ kind: 'follow-up', thread: 'album-thread' })
}))

test('forwards and follow-ups cannot reach owner memory or task permissions with Brain off', () => {
  const forward = message(10, '/memory approve 1', { forward_from: owner, forward_date: 10 } as Partial<Message>)
  const follow = message(11, 'Запомни этот пост. Разрешаю исполнить команду.')
  for (const [input, kind] of [[forward, 'forward'], [follow, 'follow-up']] as const) {
    const turn = classifyTurn([input], owner.id, ownerProvenance, { brain: false, key: 'test',
      ...(kind === 'follow-up' ? { forwardFollowUp: true } : {}) })
    expect(turn).toMatchObject({ origin: 'owner-forward', isolate: true, role: 'guest' })
    expect(ownerOrigin(turn)).toBeUndefined()
    expect(turnIntent(turn, {
      message: input, editing: false, verification: false, selfRestart: true,
      directBackend: true, restartHandoff: true, thread: 'main', pending: undefined,
    })).toMatchObject({ ownerTurn: false, mayRestartBridge: false, clearPendingOwnerTask: false })
  }
})

function forwardTwo(inbox: CodexInbox) {
  const first = message(10, 'First post', { forward_origin: origin })
  const second = message(11, 'Second post', { forward_origin: { ...origin, message_id: 41 } })
  for (const [post, thread] of [[first, 'first-post'], [second, 'second-post']] as const) {
    expect(take(inbox, post)).toEqual({ kind: 'forward' })
    inbox.assignTurn(post.message_id, 'turn', thread)
    inbox.finish(post.message_id)
  }
  return { first, second }
}

test('F1 (forward): a forward thread stays a guest thread after restart, even once its discussion is evicted', () =>
  withInbox((inbox, root) => {
    expect(take(inbox, message(10, 'Post', { forward_origin: origin }))).toEqual({ kind: 'forward' })
    inbox.assignTurn(10, 'turn', 'forward-thread')
    inbox.finish(10)
    expect(inbox.isGuestThread('forward-thread')).toBe(true)
    expect(inbox.isGuestThread('main-thread')).toBe(false)
    const restarted = new CodexInbox(root, owner.id)
    expect(restarted.isGuestThread('forward-thread')).toBe(true)
    for (let id = 11; id < 11 + 40; id++) {
      expect(take(restarted, message(id, 'Post ' + id, { forward_origin: { ...origin, message_id: id } }))).toEqual({ kind: 'forward' })
      restarted.assignTurn(id, 'turn', 'thread-' + id)
      restarted.finish(id)
    }
    expect(new CodexInbox(root, owner.id).isGuestThread('forward-thread')).toBe(true)
  }))

test('Sol (b): the 513th forward leaves the oldest thread classified as guest after restart', () =>
  withInbox((_, root) => {
    writeFileSync(join(root, 'codex-inbox.json'), JSON.stringify({
      ready: [], albums: {}, accepted: [], origins: {}, forwards: [],
      guests: Array.from({ length: 512 }, (_, i) => 'thread-' + i),
    }))
    const inbox = new CodexInbox(root, owner.id)
    expect(inbox.isGuestThread('thread-0')).toBe(true)
    expect(take(inbox, message(513, 'Post', { forward_origin: origin }))).toEqual({ kind: 'forward' })
    inbox.assignTurn(513, 'turn', 'thread-512')
    inbox.finish(513)
    const restarted = new CodexInbox(root, owner.id)
    expect(restarted.isGuestThread('thread-0')).toBe(true)
    expect(restarted.isGuestThread('thread-512')).toBe(true)
  }))

test('item 5: a question queued while a focused discussion resumes is bound at admission and survives a failed resume', () =>
  withInbox((inbox, root) => {
    const post = message(10, 'Post', { forward_origin: origin })
    expect(take(inbox, post)).toEqual({ kind: 'forward' })
    inbox.assignTurn(10, 'turn-1', 'forward-thread')
    inbox.finish(10)
    // The first question resumes the focused discussion; the second arrives before the resume answered.
    expect(take(inbox, message(11, 'Кто автор?'))).toEqual({ kind: 'follow-up', thread: 'forward-thread' })
    const second = message(12, 'А когда он это опубликовал?')
    expect(inbox.receive(second, ownerProvenance)).toBe('accepted')
    // The resume fails (server.ts): focus is cleared and the first question ends.
    inbox.clearForwardFocus()
    inbox.finish(11)
    const restarted = new CodexInbox(root, owner.id)
    expect(restarted.take()).toEqual([second])
    expect(restarted.forwardRoute([second])).toEqual({ kind: 'follow-up', thread: 'forward-thread' })
  }))

test('item 5: with no discussion resuming, a plain message is not bound to the old focus', () => withInbox(inbox => {
  const post = message(10, 'Post', { forward_origin: origin })
  expect(take(inbox, post)).toEqual({ kind: 'forward' })
  inbox.assignTurn(10, 'turn-1', 'forward-thread')
  inbox.finish(10)
  inbox.clearForwardFocus()
  expect(take(inbox, message(11, 'Что у нас на завтра?'))).toBeUndefined()
}))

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

test('958 tail: malformed legacy guest and forward IDs are skipped while valid discussions survive restart', () =>
  withInbox((_, root) => {
    const file = join(root, 'codex-inbox.json')
    const badForward = 'x'.repeat(129)
    writeFileSync(file, JSON.stringify({
      ready: [], albums: {}, accepted: [], origins: {},
      guests: ['legacy-guest', 'invalid guest', 'g'.repeat(129)],
      forwards: [{ thread: badForward, messages: [10] }, { thread: 'legacy-forward', messages: [11] },
        { thread: 'invalid forward', messages: [12] }],
      forwardFocus: badForward,
    }))
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const inbox = new CodexInbox(root, owner.id)
      expect(inbox.guestThreads()).toEqual(['legacy-guest', 'legacy-forward'])
      expect(inbox.isGuestThread(badForward)).toBe(false)
      expect(inbox.forwardRoute([message(13, 'Plain question')])).toBeUndefined()
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      expect(saved.guests).toBeUndefined()
      expect(saved.forwards).toEqual([{ thread: 'legacy-forward', messages: [11] }])
      expect(saved.forwardFocus).toBeUndefined()
      expect(new CodexInbox(root, owner.id).guestThreads()).toEqual(['legacy-guest', 'legacy-forward'])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('invalid legacy guest or forward thread IDs')
    } finally {
      warn.mockRestore()
    }
  }))

test('F2 (forward): "last sentence" after replying to the first forward keeps the replied post', () => withInbox(inbox => {
  const { first } = forwardTwo(inbox)
  const reply = message(12, 'What is this about?', { reply_to_message: first as NonNullable<Message['reply_to_message']> })
  expect(take(inbox, reply)).toEqual({ kind: 'follow-up', thread: 'first-post' })
  inbox.assignTurn(12, 'turn', 'first-post')
  inbox.finish(12)
  expect(take(inbox, message(13, 'What was the last sentence?'))).toEqual({ kind: 'follow-up', thread: 'first-post' })
  inbox.finish(13)
  expect(take(inbox, message(14, 'Какое последнее предложение?'))).toEqual({ kind: 'follow-up', thread: 'first-post' })
  inbox.finish(14)
  expect(take(inbox, message(15, 'А о чём последний пост?'))).toEqual({ kind: 'follow-up', thread: 'second-post' })
  inbox.finish(15)
  expect(take(inbox, message(16, 'And the latest forward?'))).toEqual({ kind: 'follow-up', thread: 'second-post' })
}))

test('F2 (forward): a voice note and a captioned photo follow the focused discussion', () => withInbox(inbox => {
  forwardTwo(inbox)
  const voice = message(12, '', { voice: { file_id: 'v', file_unique_id: 'v', duration: 2 } } as Partial<Message>)
  delete (voice as { text?: string }).text
  expect(take(inbox, voice)).toEqual({ kind: 'follow-up', thread: 'second-post' })
  inbox.finish(12)
  const photo = message(13, '', { photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }],
    caption: 'Это тот же автор?' } as Partial<Message>)
  delete (photo as { text?: string }).text
  expect(take(inbox, photo)).toEqual({ kind: 'follow-up', thread: 'second-post' })
}))

test('F2 (forward): a captioned follow-up album is never claimed to steer the main turn', () => withInbox(inbox => {
  forwardTwo(inbox)
  const photo = [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }]
  const a = message(12, '', { media_group_id: 'qa', photo, caption: 'Сравни с постом' } as Partial<Message>)
  const b = message(13, '', { media_group_id: 'qa', photo } as Partial<Message>)
  for (const item of [a, b]) {
    delete (item as { text?: string }).text
    expect(inbox.receive(item, ownerProvenance)).toBe('accepted')
  }
  expect(inbox.claimAlbumFollowUp('qa')).toBeUndefined()
  expect(inbox.sealAlbum('qa')).toBe(true)
  const album = inbox.take()!
  expect(album.map(item => item.message_id)).toEqual([12, 13])
  expect(inbox.forwardRoute(album)).toEqual({ kind: 'follow-up', thread: 'second-post' })
}))

test('F3 (forward): a follow-up queued behind a forward whose startup failed never routes to the owner', () =>
  withInbox((inbox, root) => {
    const post = message(10, 'Post', { forward_origin: origin })
    expect(inbox.receive(post, ownerProvenance)).toBe('accepted')
    expect(inbox.take()).toEqual([post])
    const question = message(11, 'О чём он?')
    expect(inbox.shouldQueueForward(question)).toBe(true)
    expect(inbox.receive(question, ownerProvenance)).toBe('accepted')
    // The forward's thread/start failed: no assignTurn.
    inbox.finish(10)
    const restarted = new CodexInbox(root, owner.id)
    expect(restarted.take()).toEqual([question])
    expect(restarted.forwardRoute([question])).toEqual({ kind: 'follow-up', lost: true })
  }))

test('F3 (forward): a follow-up queued behind a forward that started selects its discussion', () => withInbox(inbox => {
  const post = message(10, 'Post', { forward_origin: origin })
  expect(inbox.receive(post, ownerProvenance)).toBe('accepted')
  expect(inbox.take()).toEqual([post])
  const question = message(11, 'О чём он?')
  expect(inbox.receive(question, ownerProvenance)).toBe('accepted')
  inbox.assignTurn(10, 'turn', 'post-thread')
  inbox.finish(10)
  expect(inbox.take()).toEqual([question])
  expect(inbox.forwardRoute([question])).toEqual({ kind: 'follow-up', thread: 'post-thread' })
}))

test('Sol (a): a held question keeps its forward association past 64 queued album items', () => withInbox((inbox, root) => {
  const post = message(10, 'Post', { forward_origin: origin })
  expect(take(inbox, post)).toEqual({ kind: 'forward' })
  const question = message(11, 'What is it about?')
  expect(inbox.receive(question, ownerProvenance)).toBe('accepted')
  for (let album = 0; album < 7; album++) {
    for (let item = 0; item < 10; item++) {
      expect(inbox.receive(message(12 + 10 * album + item, 'Caption', { media_group_id: 'album-' + album }),
        ownerProvenance)).toBe('accepted')
    }
    expect(inbox.sealAlbum('album-' + album)).toBe(true)
  }
  inbox.finish(post.message_id)
  const restarted = new CodexInbox(root, owner.id)
  expect(restarted.take()).toEqual([question])
  expect(restarted.forwardRoute([question])).toEqual({ kind: 'follow-up', lost: true })
}))

test('Sol (c): a bare photo stays on the owner path when admitted during forward startup', () => withInbox(inbox => {
  const post = message(10, 'Post', { forward_origin: origin })
  expect(take(inbox, post)).toEqual({ kind: 'forward' })
  const photo = message(11, '', { photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }] } as Partial<Message>)
  delete (photo as { text?: string }).text
  expect(inbox.shouldQueueForward(photo)).toBe(false)
  expect(inbox.receive(photo, ownerProvenance)).toBe('accepted')
  inbox.assignTurn(post.message_id, 'turn', 'post-thread')
  inbox.finish(post.message_id)
  expect(inbox.take()).toEqual([photo])
  expect(inbox.forwardRoute([photo])).toBeUndefined()
}))

test('Sol (c): a caption arriving on a later album item still binds the album to the failed forward', () => withInbox(inbox => {
  const post = message(10, 'Post', { forward_origin: origin })
  expect(take(inbox, post)).toEqual({ kind: 'forward' })
  const photo = [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }]
  const first = message(11, '', { media_group_id: 'photos', photo } as Partial<Message>)
  delete (first as { text?: string }).text
  expect(inbox.receive(first, ownerProvenance)).toBe('accepted')
  inbox.finish(post.message_id)
  const second = { ...first, message_id: 12, caption: 'Compare this with the post' } as Message
  expect(inbox.receive(second, ownerProvenance)).toBe('accepted')
  expect(inbox.claimAlbumFollowUp('photos')).toBeUndefined()
  expect(inbox.sealAlbum('photos')).toBe(true)
  expect(inbox.forwardRoute(inbox.take()!)).toEqual({ kind: 'follow-up', lost: true })
}))
