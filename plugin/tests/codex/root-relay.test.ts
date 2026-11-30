import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentTools } from '../../src/codex/chat-actions.js'
import { CodexSession } from '../../src/codex/session.js'
import { GUEST_THREAD_CONFIG } from '../../src/codex/public-profile.js'

const relay = join(import.meta.dir, '../../scripts/codex-root-relay.py')
const localConfig = `
from types import SimpleNamespace

config = SimpleNamespace(
    socket='/run/test-backend/rpc.sock',
    workspace='/srv/test-backend/workspace',
    telegram_inbox='/srv/test-bot/inbox',
    restart_unit=None,
)
`

test('root relay exits when its trusted config is missing', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import patch

def load_config():
    raise OSError('private config path fixture')

script = sys.argv[1]
with patch.object(sys, 'argv', [script]), patch.dict(sys.modules, {'root_backend': SimpleNamespace(load_config=load_config)}):
    try:
        runpy.run_path(script, run_name='__main__')
    except SystemExit as error:
        assert str(error) == 'Trusted root backend configuration is unavailable'
    else:
        raise AssertionError('The relay must exit before opening the backend')
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay shuts down cleanly on the bridge stop signal', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import asyncio
import os
import runpy
import signal
import sys

run_relay = runpy.run_path(sys.argv[1])['run_relay']
closed = False

async def simulated_backend(config):
    asyncio.get_running_loop().call_soon(os.kill, os.getpid(), signal.SIGTERM)
    try:
        await asyncio.sleep(5)
        raise AssertionError('The relay ignored shutdown')
    finally:
        global closed
        closed = True

run_relay.__globals__['relay'] = simulated_backend
asyncio.run(run_relay(None))
assert closed
`, relay], { stderr: 'pipe', timeout: 3000 })
  expect(check.exitCode, check.stderr.toString()).toBe(0)
})

test('[R12][R13] root relay admits only the owner Telegram tools and their text result', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import json
import runpy
import sys
${localConfig}

relay = runpy.run_path(sys.argv[1])
allowed_request = relay['allowed_request']
valid_chat_call = relay['valid_chat_call']
valid_chat_result = relay['valid_chat_result']
tools = json.load(sys.stdin)
tool = tools[0]
opened = {'thread'}
params = {
    'cwd': config.workspace, 'approvalPolicy': 'on-request', 'sandbox': 'workspace-write',
    'dynamicTools': tools,
}
assert allowed_request({'method': 'thread/start', 'params': params}, opened, config)
assert not allowed_request({'method': 'thread/start', 'params': dict(params, cwd='/srv/other/workspace')}, opened, config)
assert not allowed_request({'method': 'thread/start', 'params': dict(params, dynamicTools=tools + [tool])}, opened, config)
assert not allowed_request({'method': 'thread/start', 'params': dict(params, dynamicTools=[dict(tool, name='other')] + tools[1:])}, opened, config)
assert not allowed_request({'method': 'thread/resume', 'params': dict(params, threadId='thread')}, opened, config)
resume = dict(params, threadId='thread')
del resume['dynamicTools']
assert not allowed_request({'method': 'thread/resume', 'params': resume}, opened, config)
assert allowed_request({'method': 'thread/resume', 'params': dict(resume, excludeTurns=True)}, opened, config)
# A side thread forks the main thread ephemerally to reuse its prompt cache.
fork = dict(resume, excludeTurns=True)
assert allowed_request({'method': 'thread/fork', 'params': dict(fork, ephemeral=True)}, opened, config)
assert not allowed_request({'method': 'thread/fork', 'params': dict(fork, ephemeral=False)}, opened, config)
assert not allowed_request({'method': 'thread/start', 'params': dict(params, ephemeral=True)}, opened, config)
assert not allowed_request({'method': 'thread/fork', 'params': dict(fork, ephemeral=True, threadId='other')}, opened, config)

call = {
    'threadId': 'thread', 'turnId': 'turn', 'callId': 'call', 'namespace': None,
    'tool': 'telegram_action', 'arguments': {'action': 'reply', 'text': 'Working'},
}
assert valid_chat_call(call, opened)
assert not valid_chat_call(dict(call, threadId='child'), opened)
assert not valid_chat_call(dict(call, namespace='custom'), opened)
assert not valid_chat_call(dict(call, tool='other'), opened)
assert not valid_chat_call(dict(call, arguments={'action':'reply', 'chat_id':321}), opened)
assert not allowed_request({'method': 'item/tool/call', 'params': call}, opened, config)
send = dict(call, tool='send_component', arguments={'component': 'kpi', 'data': {'title': 'x'}, 'target': 5})
assert valid_chat_call(send, opened)
assert valid_chat_call(dict(call, tool='update_component', arguments={'message_id': 7, 'component': 'kpi', 'data': {}}), opened)
assert valid_chat_call(dict(call, tool='component_schema', arguments={'component': 'kpi'}), opened)
assert not valid_chat_call(dict(send, arguments={'component': 'nope', 'data': {}}), opened)
assert not valid_chat_call(dict(send, arguments={'component': 'kpi', 'data': {}, 'chat_id': 321}), opened)
assert not valid_chat_call(dict(call, tool='component_schema', arguments={'action': 'reply'}), opened)

assert valid_chat_result({'success':True, 'contentItems':[{'type':'inputText','text':'{"ok":true}'}]})
assert not valid_chat_result({'success':True, 'contentItems':[{'type':'inputImage','imageUrl':'https://example.com/image.jpg'}]})
assert not valid_chat_result({'success':True, 'contentItems':[{'type':'inputText','text':'x' * 8193}]})
assert not valid_chat_result({'success':1, 'contentItems':[{'type':'inputText','text':'sent'}]})
# R42: render_preview takes one message ID or one draft text and may answer with one inline PNG after its text.
preview = dict(call, tool='render_preview', arguments={'message_id': 7})
assert valid_chat_call(preview, opened)
assert valid_chat_call(dict(preview, arguments={'text': 'Черновик'}), opened)
assert not valid_chat_call(dict(preview, arguments={}), opened)
assert not valid_chat_call(dict(preview, arguments={'message_id': 7, 'text': 'x'}), opened)
assert not valid_chat_call(dict(preview, arguments={'message_id': 0}), opened)
assert not valid_chat_call(dict(preview, arguments={'message_id': True}), opened)
assert not valid_chat_call(dict(preview, arguments={'text': 'x' * 3901}), opened)
assert not valid_chat_call(dict(preview, arguments={'message_id': 7, 'chat_id': 321}), opened)
facts = {'type':'inputText','text':'{"ok":true}'}
assert valid_chat_result({'success':True, 'contentItems':[facts, {'type':'inputImage','imageUrl':'data:image/png;base64,iVBORw0KGgo='}]})
assert not valid_chat_result({'success':True, 'contentItems':[facts, {'type':'inputImage','imageUrl':'https://example.com/image.png'}]})
assert not valid_chat_result({'success':True, 'contentItems':[facts, {'type':'inputImage','imageUrl':'data:image/svg+xml;base64,PHN2Zz4='}]})
assert not valid_chat_result({'success':True, 'contentItems':[facts, {'type':'inputImage','imageUrl':'data:image/png;base64,<script>'}]})
assert not valid_chat_result({'success':True, 'contentItems':[facts, {'type':'inputImage','imageUrl':'data:image/png;base64,' + 'A' * 4_000_001}]})
assert not valid_chat_result({'success':True, 'contentItems':[facts, facts]})
`, relay], { stdin: Buffer.from(JSON.stringify(agentTools)), stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('F1 (forward): root relay admits a forward thread only read-only, tool-free and with the exact guest config', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import json
import runpy
import sys
${localConfig}

relay = runpy.run_path(sys.argv[1])
allowed_request = relay['allowed_request']
expected = json.load(sys.stdin)
assert relay['GUEST_THREAD_CONFIG'] == expected, 'relay guest config drifted from public-profile.ts'
opened = {'thread'}
guest = {'cwd': config.workspace, 'approvalPolicy': 'never', 'sandbox': 'read-only', 'config': expected}
resume = dict(guest, threadId='thread', excludeTurns=True)
owner = {'cwd': config.workspace, 'approvalPolicy': 'on-request', 'sandbox': 'workspace-write'}
assert allowed_request({'method': 'thread/start', 'params': guest}, opened, config), 'forward start'
assert allowed_request({'method': 'thread/resume', 'params': resume}, opened, config), 'forward resume'
assert allowed_request({'method': 'thread/start', 'params': owner}, opened, config), 'owner start'
bare = dict(guest)
del bare['config']
assert not allowed_request({'method': 'thread/start', 'params': bare}, opened, config), 'forward without config'
assert not allowed_request({'method': 'thread/start', 'params': dict(owner, config=expected)}, opened, config), 'owner with config'
flipped = dict(expected, **{'features.shell_tool': True})
assert not allowed_request({'method': 'thread/start', 'params': dict(guest, config=flipped)}, opened, config), 'shell on'
extra = dict(expected, model_provider='other')
assert not allowed_request({'method': 'thread/start', 'params': dict(guest, config=extra)}, opened, config), 'extra key'
assert not allowed_request({'method': 'thread/start', 'params': dict(guest, dynamicTools=[])}, opened, config), 'forward tools'
assert not allowed_request({'method': 'thread/fork', 'params': resume}, opened, config), 'forward fork'
assert not allowed_request({'method': 'thread/start', 'params': dict(guest, sandbox='workspace-write')}, opened, config), 'never+write'
assert not allowed_request({'method': 'thread/start', 'params': dict(guest, approvalPolicy='on-request')}, opened, config), 'read-only+approvals'
`, relay], { stdin: Buffer.from(JSON.stringify(GUEST_THREAD_CONFIG)), stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('N2: the relay rejects numeric substitutes for boolean guest config values', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import runpy
import sys
${localConfig}

relay = runpy.run_path(sys.argv[1])
guest = {'cwd':config.workspace, 'approvalPolicy':'never', 'sandbox':'read-only'}
expected = relay['GUEST_THREAD_CONFIG']
def accepts(overrides):
    return relay['allowed_request']({'method':'thread/start', 'params':dict(guest, config=overrides)}, set(), config)
assert accepts(expected)
for substitute in (0, 0.0):
    assert not accepts(dict(expected, **{'features.shell_tool':substitute})), 'accepted a non-boolean feature value'
`, relay], { stderr: 'pipe' })
  expect(check.exitCode, check.stderr.toString()).toBe(0)
})

test('root relay scopes turn input and controls to the configured inbox and opened threads', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
${localConfig}

allowed = runpy.run_path(sys.argv[1])['allowed_request']
opened = {'thread'}

def request(method, **params):
    return allowed({'method':method, 'params':params}, opened, config)

def input_request(method, path=None, thread='thread', text='See attachment'):
    items = [{'type':'text', 'text':text, 'text_elements':[]}]
    if path is not None:
        items.append({'type':'localImage', 'path':path})
    extra = {'expectedTurnId':'turn', 'clientUserMessageId':'123'} if method == 'turn/steer' else {}
    return request(method, threadId=thread, input=items, **extra)

with TemporaryDirectory() as directory:
    root = Path(directory).resolve()
    inbox = root / 'inbox'
    inbox.mkdir()
    outside = root / 'outside.png'
    outside.touch()
    config.telegram_inbox = str(inbox)

    for method in ('turn/start', 'turn/steer'):
        assert input_request(method)
        assert input_request(method, str(inbox / 'photo.png'))
        assert not input_request(method, str(inbox / 'photo.png'), thread='unopened')
        assert not input_request(method, str(root / 'inbox-other' / 'photo.png'))
        assert not input_request(method, str(inbox / '..' / 'outside.png'))
        assert not input_request(method, str(inbox / 'photo.png') + chr(0))

assert input_request('turn/start', text='a' * 100001)
assert not input_request('turn/steer', text='a' * 100001)
assert request('turn/interrupt', threadId='thread', turnId='turn')
assert not request('turn/interrupt', threadId='unopened', turnId='turn')
assert not request('turn/interrupt', threadId='thread', turnId='')
assert request('thread/compact/start', threadId='thread')
assert not request('thread/compact/start', threadId='unopened')
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay stages synthetic photos from a pinned inbox and removes its private copies', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
from base64 import b64decode
import os
from pathlib import Path
import runpy
import stat
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

MediaSpool = runpy.run_path(sys.argv[1])['MediaSpool']
png = b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2kAAAAASUVORK5CYII=')

def image(path):
    return {'type':'localImage', 'path':str(path)}

def reject(spool, path):
    try:
        spool.stage([{'type':'text'}, image(path)])
    except (OSError, ValueError):
        return
    raise AssertionError('The relay must refuse this photo source')

with TemporaryDirectory() as directory:
    root = Path(directory).resolve()
    inbox, outside = root / 'inbox', root / 'other.png'
    inbox.mkdir()
    outside.write_bytes(b'outside')
    (inbox / 'photo.png').write_bytes(png)
    (inbox / 'next.png').write_bytes(png)
    (inbox / 'link.png').symlink_to(outside)
    os.link(outside, inbox / 'hardlink.png')
    os.mkfifo(inbox / 'fifo.png')
    spool = MediaSpool(str(inbox), str(root))
    try:
        inputs = [{'type':'text'}, image(inbox / 'photo.png')]
        forwarded = spool.stage(inputs)
        staged = Path(forwarded[1]['path'])
        assert forwarded[0] == inputs[0]
        assert staged.parent.parent == root and staged.parent != inbox and staged.suffix == '.png'
        assert staged.read_bytes() == png
        assert stat.S_IMODE(staged.stat().st_mode) == 0o600
        assert stat.S_IMODE(staged.parent.stat().st_mode) == 0o700
        reject(spool, inbox / 'link.png')
        reject(spool, inbox / 'hardlink.png')
        reject(spool, inbox / 'fifo.png')
        (inbox / 'photo.png').write_bytes(b'replacement')
        assert staged.read_bytes() == png
        inbox.rename(root / 'pinned')
        inbox.mkdir()
        (inbox / 'next.png').write_bytes(b'replacement')
        second = spool.stage([{'type':'text'}, image(inbox / 'next.png')])
        assert Path(second[1]['path']).read_bytes() == png
        with patch.dict(MediaSpool.stage.__globals__, {'MAX_SPOOL_BYTES': 2 * len(png)}):
            reject(spool, inbox / 'next.png')
    finally:
        spool.close()
    assert not staged.parent.exists()
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay admits only one-time decisions for empty local MCP approval forms', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import runpy
import sys

relay = runpy.run_path(sys.argv[1])
valid_form = relay['valid_mcp_form']
valid_decision = relay['valid_mcp_decision']
opened = {'thread'}
workers = {'worker': 'thread'}
form = {
    'threadId': 'worker', 'turnId': 'turn', 'serverName': 'codex_apps', 'mode': 'form',
    'message': 'Approve this write?',
    'requestedSchema': {'type': 'object', 'properties': {}},
    '_meta': {
        'codex_approval_kind': 'mcp_tool_call', 'tool_name': 'github.create_ref',
        'tool_params': {'repository_full_name': 'test/fixture'},
    },
}
assert valid_form(form, opened, workers)
assert valid_form(dict(form, threadId='thread'), opened, workers)
assert valid_form(dict(form, serverName='notes', _meta=dict(form['_meta'], tool_name='task_read')), opened, workers)
assert not valid_form(dict(form, threadId='unrelated'), opened, workers)
assert not valid_form(dict(form, environmentId='remote'), opened, workers)
assert not valid_form(dict(form, mode='url'), opened, workers)
assert not valid_form(dict(form, requestedSchema={'type':'object', 'properties':{'answer':{'type':'string'}}}), opened, workers)
assert not valid_form(dict(form, _meta=dict(form['_meta'], tool_name='github.delete_ref')), opened, workers)
assert not valid_form(dict(form, _meta=dict(form['_meta'], tool_params=dict(form['_meta']['tool_params'], force=True))), opened, workers)
assert not valid_form(dict(form, _meta=dict(form['_meta'], tool_params={'repository_full_name':'test/..'})), opened, workers)

assert valid_decision({'action':'accept', 'content':{}})
assert valid_decision({'action':'decline'})
assert valid_decision({'action':'cancel'})
assert not valid_decision({'action':'accept'})
assert not valid_decision({'action':'accept', 'content':{'answer':'yes'}})
assert not valid_decision({'action':'accept', 'content':{}, '_meta':{'persist':'always'}})
assert not valid_decision({'action':'decline', 'content':{}})
assert not valid_decision({'action':'acceptForSession', 'content':{}})
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay forwards an MCP decision once for its pending RPC ID and pins guest thread permissions (N3)', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import asyncio
from contextlib import ExitStack
import json
import runpy
import sys
from unittest.mock import patch
${localConfig}

source = runpy.run_path(sys.argv[1])

class Socket:
    def __init__(self):
        self.from_server = asyncio.Queue()
        self.to_server = asyncio.Queue()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def send(self, value):
        self.to_server.put_nowait(json.loads(value))

    def __aiter__(self):
        return self

    async def __anext__(self):
        return json.dumps(await self.from_server.get())

async def check():
    socket = Socket()
    reader = asyncio.StreamReader()
    to_client = asyncio.Queue()

    def client(message):
        reader.feed_data((json.dumps(message) + chr(10)).encode())

    async def take(queue):
        return await asyncio.wait_for(queue.get(), 1)

    async def ignored(message):
        client(message)
        client({'id':99, 'method':'test/barrier'})
        assert (await take(to_client))['id'] == 99
        assert socket.to_server.empty()

    async def connect_read_pipe(*_):
        pass

    def connect(path, **_):
        assert path == config.socket
        return socket

    with ExitStack() as stack:
        stack.enter_context(patch.dict(sys.modules, {'websockets': SimpleNamespace(unix_connect=connect)}))
        stack.enter_context(patch.object(asyncio, 'StreamReader', lambda **_: reader))
        stack.enter_context(patch.object(asyncio.get_running_loop(), 'connect_read_pipe', connect_read_pipe))
        stack.enter_context(patch.dict(source['relay'].__globals__, {'write': to_client.put_nowait}))
        spawn = stack.enter_context(patch.object(asyncio, 'create_subprocess_exec'))
        task = asyncio.create_task(source['relay'](config))
        try:
            client({'id':20, 'method':'krot/background/stop', 'params':{}})
            assert await take(to_client) == {'id':20, 'result':{'scheduled':False}}
            spawn.assert_not_called()
            # Item 2: a fresh relay learns the bridge's persisted guests on connect; a pin only ever narrows.
            owner_resume = {'cwd':config.workspace, 'excludeTurns':True, 'approvalPolicy':'on-request',
                            'sandbox':'workspace-write'}
            for bad in ({'threads':'former-guest'}, {'threads':['x' * 129]}, {'threads':[7]}, {'threads':[''], 'extra':1},
                        {'threads':['ok'] * 10001}):
                client({'id':21, 'method':'krot/guests/pin', 'params':bad})
                response = await take(to_client)
                assert response['id'] == 21 and 'error' in response, 'accepted a malformed pin list'
            client({'id':22, 'method':'krot/guests/pin', 'params':{'threads':['former-guest', 'another-guest']}})
            assert await take(to_client) == {'id':22, 'result':{'pinned':2}}
            for method in ('thread/resume', 'thread/fork'):
                client({'id':23, 'method':method, 'params':dict(owner_resume, threadId='former-guest')})
                client({'id':99, 'method':'test/barrier'})
                response = await take(to_client)
                assert response['id'] == 23 and 'error' in response, 'owner reopen of a pinned former guest: ' + method
                assert (await take(to_client))['id'] == 99
                assert socket.to_server.empty()
            opening = {'id':10, 'method':'thread/start', 'params':{
                'cwd':config.workspace, 'approvalPolicy':'on-request', 'sandbox':'workspace-write'}}
            client(opening)
            assert await take(socket.to_server) == opening
            socket.from_server.put_nowait({'id':10, 'result':{'thread':{'id':'thread', 'cwd':config.workspace}}})
            assert (await take(to_client))['id'] == 10
            guest = {'cwd':config.workspace, 'approvalPolicy':'never', 'sandbox':'read-only',
                     'config':source['GUEST_THREAD_CONFIG']}
            for ident, method, thread, extra in (
                (30, 'thread/start', 'guest-started', {}),
                (31, 'thread/resume', 'guest-resumed', {'threadId':'guest-resumed', 'excludeTurns':True}),
                (32, 'thread/resume', 'guest-started', {'threadId':'guest-started', 'excludeTurns':True}),
            ):
                opening = {'id':ident, 'method':method, 'params':dict(guest, **extra)}
                client(opening)
                assert await take(socket.to_server) == opening
                result = {'id':ident, 'result':{'thread':{'id':thread, 'cwd':config.workspace}}}
                socket.from_server.put_nowait(result)
                assert await take(to_client) == result
                if ident == 30:
                    # Item 6: the thread/start result alone pins a guest, before any guest resume of it (step 32).
                    for method in ('thread/resume', 'thread/fork'):
                        client({'id':35, 'method':method, 'params':{'threadId':'guest-started', 'cwd':config.workspace,
                            'excludeTurns':True, 'approvalPolicy':'on-request', 'sandbox':'workspace-write'}})
                        client({'id':99, 'method':'test/barrier'})
                        response = await take(to_client)
                        assert response['id'] == 35 and 'error' in response, 'owner reopen of a started guest: ' + method
                        assert (await take(to_client))['id'] == 99
                        assert socket.to_server.empty()
            text = [{'type':'text', 'text':'Discuss the post.', 'text_elements':[]}]
            for thread in ('guest-started', 'guest-resumed'):
                turn = {'id':33, 'method':'turn/start', 'params':{'threadId':thread, 'input':text,
                    'approvalPolicy':'never', 'sandboxPolicy':{'type':'readOnly', 'networkAccess':False}}}
                client(turn)
                assert await take(socket.to_server) == turn
                writable = {'type':'workspaceWrite', 'writableRoots':[config.workspace], 'networkAccess':True,
                            'excludeTmpdirEnvVar':False, 'excludeSlashTmp':False}
                owner = {'threadId':thread, 'cwd':config.workspace, 'excludeTurns':True,
                         'approvalPolicy':'on-request', 'sandbox':'workspace-write'}
                for method, params in (
                    ('thread/resume', owner),
                    ('thread/fork', owner),
                    ('turn/start', dict(turn['params'], sandboxPolicy=writable)),
                    ('turn/start', dict(turn['params'], approvalPolicy='on-request', sandboxPolicy=writable)),
                ):
                    client({'id':34, 'method':method, 'params':params})
                    client({'id':99, 'method':'test/barrier'})
                    response = await take(to_client)
                    assert response['id'] == 34 and 'error' in response, 'accepted guest permission change: ' + method
                    assert (await take(to_client))['id'] == 99
                    assert socket.to_server.empty()
            for ident, method, extra, returned in (
                (11, 'thread/start', {}, {'id':'other', 'cwd':'/elsewhere'}),
                (12, 'thread/resume', {'threadId':'saved', 'excludeTurns':True}, {'id':'other', 'cwd':config.workspace}),
                (13, 'thread/fork', {'threadId':'thread', 'excludeTurns':True}, {'id':'thread', 'cwd':config.workspace}),
            ):
                opening = {'id':ident, 'method':method, 'params':{
                    'cwd':config.workspace, 'approvalPolicy':'on-request', 'sandbox':'workspace-write', **extra}}
                client(opening)
                assert await take(socket.to_server) == opening
                socket.from_server.put_nowait({'id':ident, 'result':{'thread':returned, 'private':'fixture'}})
                rejected = await take(to_client)
                assert rejected.keys() == {'id', 'error'} and rejected['id'] == ident
            form = {'id':1, 'method':source['MCP_ELICITATION'], 'params':{
                'threadId':'thread', 'turnId':'turn', 'serverName':'notes', 'mode':'form',
                'message':'Allow this tool call?', 'requestedSchema':{'type':'object', 'properties':{}},
                '_meta':{'codex_approval_kind':'mcp_tool_call', 'tool_name':'task_read'}}}
            socket.from_server.put_nowait(form)
            assert await take(to_client) == form

            decision = {'id':1, 'result':{'action':'accept', 'content':{}}}
            for wrong_id in (2, True, '1'):
                await ignored(dict(decision, id=wrong_id))
            for scope in ({'threadId':'other'}, {'threadId':'thread', 'turnId':'other'}):
                resolution = {'method':'serverRequest/resolved', 'params':{'requestId':1, **scope}}
                socket.from_server.put_nowait(resolution)
                assert await take(to_client) == resolution
            client(decision)
            assert await take(socket.to_server) == decision
            await ignored(decision)

            socket.from_server.put_nowait(dict(form, id=3))
            assert (await take(to_client))['id'] == 3
            client({'id':3, 'result':{'action':'accept', 'content':{'extra':True}}})
            assert await take(socket.to_server) == {'id':3, 'result':{'action':'cancel'}}

            socket.from_server.put_nowait(dict(form, id=4))
            assert (await take(to_client))['id'] == 4
            resolution = {'method':'serverRequest/resolved', 'params':{'requestId':4, 'threadId':'thread', 'turnId':'turn'}}
            socket.from_server.put_nowait(resolution)
            assert await take(to_client) == resolution
            await ignored(dict(decision, id=4))
        finally:
            reader.feed_eof()
            await asyncio.wait_for(task, 1)

asyncio.run(check())
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

// The relay loop with an in-memory backend socket (the harness of the N3 test above), for the child-read tests.
const relayLoop = (body: string) => `
import asyncio
from contextlib import ExitStack
import json
import runpy
import sys
from unittest.mock import patch
${localConfig}

source = runpy.run_path(sys.argv[1])

class Socket:
    def __init__(self):
        self.from_server = asyncio.Queue()
        self.to_server = asyncio.Queue()
    async def __aenter__(self):
        return self
    async def __aexit__(self, *_):
        pass
    async def send(self, value):
        self.to_server.put_nowait(json.loads(value))
    def __aiter__(self):
        return self
    async def __anext__(self):
        return json.dumps(await self.from_server.get())

async def check():
    socket = Socket()
    reader = asyncio.StreamReader()
    to_client = asyncio.Queue()
    def client(message):
        reader.feed_data((json.dumps(message) + chr(10)).encode())
    async def take(queue):
        return await asyncio.wait_for(queue.get(), 1)
    async def denied(message):
        client(message)
        response = await take(to_client)
        assert response['id'] == message['id'] and 'error' in response, 'admitted: ' + json.dumps(message)
        assert socket.to_server.empty()
    async def forwarded(message, result):
        client(message)
        assert await take(socket.to_server) == message
        socket.from_server.put_nowait({'id':message['id'], 'result':result})
        response = await take(to_client)
        assert response['id'] == message['id']
        return response['result']
    async def connect_read_pipe(*_):
        pass
    def connect(path, **_):
        return socket
    with ExitStack() as stack:
        stack.enter_context(patch.dict(sys.modules, {'websockets': SimpleNamespace(unix_connect=connect)}))
        stack.enter_context(patch.object(asyncio, 'StreamReader', lambda **_: reader))
        stack.enter_context(patch.object(asyncio.get_running_loop(), 'connect_read_pipe', connect_read_pipe))
        stack.enter_context(patch.dict(source['relay'].__globals__, {'write': to_client.put_nowait}))
        task = asyncio.create_task(source['relay'](config))
        try:
${body}
        finally:
            reader.feed_eof()
            await asyncio.wait_for(task, 1)

asyncio.run(check())
`

test('R-sol-3 a fresh relay answers thread/read and thread/turns/list for a persisted child of the resumed main thread, and nothing for any other thread', () => {
  const body = `
            main = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
            child = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
            foreign = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
            guest_child = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
            pinned = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
            read = lambda thread, ident: {'id':ident, 'method':'thread/read', 'params':{'threadId':thread, 'includeTurns':False}}
            turns = lambda thread, ident: {'id':ident, 'method':'thread/turns/list', 'params':{
                'threadId':thread, 'limit':10, 'itemsView':'full', 'sortDirection':'desc'}}
            spawn = lambda parent: {'subAgent':{'thread_spawn':{'parent_thread_id':parent, 'depth':1}}}
            stored = lambda thread, session: {'thread':{'id':thread, 'cwd':config.workspace, 'sessionId':session,
                'parentThreadId':session, 'source':spawn(session), 'status':{'type':'notLoaded'},
                'preview':'secret child text', 'turns':[]}}
            # Before any owner thread is open nothing is probed.
            await denied(read(child, 1))
            client({'id':2, 'method':'krot/guests/pin', 'params':{'threads':[pinned]}})
            assert (await take(to_client))['id'] == 2
            # The bridge restarted: it resumes its main thread; the relay's sets are otherwise empty.
            resumed = await forwarded({'id':3, 'method':'thread/resume', 'params':{'threadId':main, 'cwd':config.workspace,
                'excludeTurns':True, 'approvalPolicy':'on-request', 'sandbox':'workspace-write'}},
                {'thread':{'id':main, 'cwd':config.workspace}})
            assert resumed['thread']['id'] == main
            # A persisted child: Codex's own record names the main thread as its parent. Filtered metadata only.
            visible = await forwarded(read(child, 4), stored(child, main))
            assert visible == {'thread':{'id':child, 'cwd':config.workspace, 'parentThreadId':main, 'sessionId':main,
                'source':spawn(main), 'status':{'type':'notLoaded'}}}, visible
            history = await forwarded(turns(child, 5), {'data':[{'id':'c-t2', 'status':'completed',
                'items':[{'type':'agentMessage', 'text':'secret child answer'}]}, {'id':'c-t1', 'status':'failed', 'items':[]}],
                'nextCursor':'more'})
            assert history == {'data':[{'id':'c-t2', 'status':'completed', 'items':[]},
                {'id':'c-t1', 'status':'failed', 'items':[]}], 'nextCursor':None}, history
            # A thread of another session learns nothing and gets no history.
            assert await forwarded(read(foreign, 6), stored(foreign, 'other-session')) == {'thread':{}}
            await denied(turns(foreign, 7))
            # A child of a guest (forward) thread: never verified.
            guest = await forwarded({'id':8, 'method':'thread/start', 'params':{'cwd':config.workspace,
                'approvalPolicy':'never', 'sandbox':'read-only', 'config':source['GUEST_THREAD_CONFIG']}},
                {'thread':{'id':'guest-thread', 'cwd':config.workspace}})
            assert guest['thread']['id'] == 'guest-thread'
            assert await forwarded(read(guest_child, 9), stored(guest_child, 'guest-thread')) == {'thread':{}}
            await denied(turns(guest_child, 10))
            # A pinned guest thread and a malformed id are never probed.
            await denied(read(pinned, 11))
            await denied(read('not-a-thread-id', 12))
            # A cursor (more history) is never admitted for a child.
            await denied(dict(turns(child, 13), params=dict(turns(child, 13)['params'], cursor='more')))
            # Probes are bounded per connection: 256, then denied.
            for index in range(253):
                probe = '%08x-0000-4000-8000-000000000000' % index
                assert await forwarded(read(probe, 100 + index), {'thread':{}}) == {'thread':{}}
            await denied(read('99999999-0000-4000-8000-000000000000', 999))
            # The verified child stays readable.
            await forwarded(read(child, 1000), stored(child, main))
`
  const check = Bun.spawnSync(['python3', '-B', '-c', relayLoop(body), relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay limits status reads to server-observed workers in its open session', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import runpy
import sys
${localConfig}

relay = runpy.run_path(sys.argv[1])
observe = relay['observe_workers']
allowed = relay['allowed_request']
metadata = relay['worker_metadata']
opened = {'thread'}
workers = {}
child = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
descendant = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
foreign = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
read = {'method':'thread/read', 'params':{'threadId':child, 'includeTurns':False}}
activity = {'method':'item/started', 'params':{'threadId':'thread',
    'item':{'type':'subAgentActivity', 'kind':'started', 'agentThreadId':child}}}
assert not allowed(read, opened, config, observed_workers=workers)
observe(dict(activity, id=1), opened, workers)
assert not workers
observe(activity, opened, workers)
observe({'method':'item/completed', 'params':{'threadId':child,
    'item':{'type':'collabAgentToolCall', 'agentsStates':{descendant:{'status':'pendingInit'}}}}}, opened, workers)
observe(dict(activity, params={'threadId':'unowned', 'item':dict(activity['params']['item'], agentThreadId=foreign)}), opened, workers)
assert workers == {child:'thread', descendant:'thread'}
assert allowed(read, opened, config, observed_workers=workers)
assert not allowed(dict(read, params=dict(read['params'], includeTurns=True)), opened, config, observed_workers=workers)
assert not allowed(dict(read, params=dict(read['params'], threadId=foreign)), opened, config, observed_workers=workers)

source = {'subAgent':{'thread_spawn':{'parent_thread_id':'thread', 'depth':1}}}
thread = {'id':child, 'cwd':config.workspace, 'source':source, 'parentThreadId':'thread',
    'sessionId':'thread', 'status':{'type':'idle', 'hidden':'fixture'}, 'turns':['secret output']}
visible = metadata(thread, child, opened, 'thread', config.workspace)
assert visible == {'id':child, 'cwd':config.workspace, 'source':source,
    'parentThreadId':'thread', 'sessionId':'thread', 'status':{'type':'idle'}}
assert not metadata(dict(thread, cwd='/tmp'), child, opened, 'thread', config.workspace)
assert not metadata(dict(thread, id=foreign), child, opened, 'thread', config.workspace)
assert not metadata(dict(thread, sessionId='other'), child, opened, 'thread', config.workspace)
assert not metadata(dict(thread, parentThreadId='foreign'), child, opened, 'thread', config.workspace)
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay forwards native unlimited goal budgets on open threads', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import runpy
import sys
${localConfig}

allowed = runpy.run_path(sys.argv[1])['allowed_request']
opened = {'thread'}
params = {'threadId':'thread', 'status':'active', 'origin':'automatic', 'objective':'task', 'tokenBudget':None}
def check(**changes):
    return allowed({'method':'thread/goal/set', 'params':dict(params, **changes)}, opened, config)
assert check()
assert check(origin='user')
assert check(tokenBudget=60000)
assert not check(tokenBudget=1)
assert not check(threadId='different')
assert not check(status='paused')
assert not check(objective='')
assert not allowed({'method':'thread/goal/set', 'params':{k:v for k,v in params.items() if k != 'tokenBudget'}}, opened, config)
assert allowed({'method':'thread/goal/set', 'params':{'threadId':'thread','status':'paused','origin':'user'}}, opened, config)
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay admits an agent turn and the owner restore only in the restricted workspace shape', () => {
  const check = Bun.spawnSync(['python3', '-B', '-c', `
import runpy
import sys
${localConfig}

allowed = runpy.run_path(sys.argv[1])['allowed_request']
opened = {'thread'}
text = [{'type': 'text', 'text': 'Verify the summary.', 'text_elements': []}]

def policy(**changes):
    value = {'type': 'workspaceWrite', 'writableRoots': [config.workspace], 'networkAccess': True,
             'excludeTmpdirEnvVar': False, 'excludeSlashTmp': False}
    value.update(changes)
    return value

def turn(**params):
    return allowed({'method': 'turn/start', 'params': {'threadId': 'thread', 'input': text, **params}}, opened, config)

assert turn(approvalPolicy='never', sandboxPolicy={'type': 'readOnly', 'networkAccess': False}), 'forward discussion'
assert not turn(approvalPolicy='never', sandboxPolicy={'type': 'readOnly', 'networkAccess': True}), 'forward network'
assert not turn(approvalPolicy='on-request', sandboxPolicy={'type': 'readOnly', 'networkAccess': False}), 'forward approval'
assert turn(approvalPolicy='never', sandboxPolicy=policy()), 'agent turn'
assert turn(approvalPolicy='never', sandboxPolicy=policy(writableRoots=[config.workspace + '/sub'])), 'sub root'
assert turn(approvalPolicy='on-request', sandboxPolicy=policy()), 'owner restore'
assert not turn(approvalPolicy='never'), 'policy alone'
assert not turn(sandboxPolicy=policy()), 'sandbox alone'
assert not turn(approvalPolicy='never', sandboxPolicy={'type': 'dangerFullAccess'}), 'full access'
assert not turn(approvalPolicy='on-request', sandboxPolicy={'type': 'dangerFullAccess'}), 'owner full access'
assert not turn(approvalPolicy='on-failure', sandboxPolicy=policy()), 'other approval'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(writableRoots=['/'])), 'root'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(writableRoots=['/srv/test-backend/workspace-other'])), 'sibling'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(writableRoots=[config.workspace + '/../x'])), 'dotdot'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(writableRoots=[config.workspace, '/etc'])), 'extra root'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(writableRoots='/srv')), 'not a list'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(extra=True)), 'extra key'
assert not turn(approvalPolicy='never', sandboxPolicy=policy(networkAccess='enabled')), 'network type'
partial = policy()
del partial['excludeSlashTmp']
assert not turn(approvalPolicy='never', sandboxPolicy=partial), 'partial'
fork = {'cwd': config.workspace, 'approvalPolicy': 'on-request', 'sandbox': 'workspace-write', 'threadId': 'thread',
        'excludeTurns': True, 'ephemeral': True}
assert allowed({'method': 'thread/fork', 'params': dict(fork, lastTurnId='turn-1')}, opened, config), 'fork lastTurnId'
assert not allowed({'method': 'thread/fork', 'params': dict(fork, lastTurnId=7)}, opened, config), 'fork bad lastTurnId'
`, relay], { stderr: 'pipe' })
  expect(check.stderr.toString()).toBe('')
  expect(check.exitCode).toBe(0)
})

test('root relay admits the turn/start the bridge sends for an agent turn and the owner turn after it', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'krot-relay-turns-'))
  const log = join(workspace, 'requests.jsonl')
  const session = new CodexSession({
    cwd: workspace, stateFile: join(workspace, 'thread.json'), env: { ...process.env, KROT_FAKE_LOG: log },
    command: [process.execPath, join(import.meta.dir, 'fake-app-server.ts'), 'chatgpt'],
    // The relay opens every thread with approvals on; the owner restore must match it.
    approve: async () => 'decline',
  }, () => {})
  try {
    await session.initialize()
    // The turn gate admits the next start only once the restore after an untrusted turn has answered.
    const idle = async () => { for (let i = 0; i < 200 && session.isRunning; i++) await Bun.sleep(2) }
    expect((await session.run('agent', [], undefined, { untrusted: true })).status).toBe('completed')
    await idle()
    expect((await session.run('owner')).status).toBe('completed')
    const thread = session.currentThread
    if (!thread) throw new Error('No main thread')
    // R4-1: forward, then /goal: the owner-mode restore the bridge sends must pass the relay too.
    await session.run('forward', [], undefined, { untrusted: true })
    await idle()
    await session.setGoal(thread, 'active', 'Ship the release')
    const requests = (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> })
    const turns = requests.filter(entry => entry.method === 'turn/start').map(entry => entry.params)
    expect(turns.map(turn => turn.approvalPolicy)).toEqual(['never', 'on-request', 'never'])
    const restores = requests.filter(entry => entry.method === 'thread/settings/update').map(entry => entry.params)
    expect(restores.length).toBeGreaterThanOrEqual(2)
    const check = Bun.spawnSync(['python3', '-B', '-c', `
import json
import runpy
import sys
${localConfig}

allowed = runpy.run_path(sys.argv[1])['allowed_request']
config.workspace = sys.argv[2]
turns, restores = json.load(sys.stdin)
opened = {turn['threadId'] for turn in turns}
for turn in turns:
    assert allowed({'method': 'turn/start', 'params': turn}, opened, config), turn
for restore in restores:
    assert allowed({'method': 'thread/settings/update', 'params': restore}, opened, config), restore
    # Only the owner shape on an opened thread, never more than a turn/start may carry.
    assert not allowed({'method': 'thread/settings/update', 'params': dict(restore, threadId='other')}, opened, config)
    assert not allowed({'method': 'thread/settings/update', 'params': dict(restore, sandboxPolicy={'type': 'dangerFullAccess'})}, opened, config)
    assert not allowed({'method': 'thread/settings/update', 'params': dict(restore, model='other')}, opened, config)
    assert not allowed({'method': 'thread/settings/update', 'params': {'threadId': restore['threadId']}}, opened, config)
    assert not allowed({'method': 'thread/settings/update', 'params': dict(restore, approvalPolicy='never', sandboxPolicy={'type': 'readOnly', 'networkAccess': False})}, opened, config)
    assert not allowed({'method': 'thread/settings/update', 'params': restore}, opened, config, guest_opened={restore['threadId']})
`, relay, workspace], { stdin: Buffer.from(JSON.stringify([turns, restores])), stderr: 'pipe' })
    expect(check.stderr.toString()).toBe('')
    expect(check.exitCode).toBe(0)
  } finally {
    session.close()
    rmSync(workspace, { recursive: true, force: true })
  }
})
