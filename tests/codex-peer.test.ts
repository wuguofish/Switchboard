/**
 * A Codex thread as a Switchboard peer: it registers and talks with the same
 * MCP tools as a Claude Code session, and mail for it is forwarded through
 * the Codex app-server (docs/specs/2026-12-02-codex-adapter.zh-TW.md).
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer } from '../server'
import type { ServerHandle } from '../server'
import { startFakeCodexAppServer, waitFor, type FakeCodexAppServer } from './fake-codex-app-server'

const PORT = 19877
const FAKE_PORT = 19913
const BASE = `http://127.0.0.1:${PORT}`

let handle: ServerHandle
let fake: FakeCodexAppServer

async function startWith(codexWsUrl: string | undefined): Promise<void> {
  handle = await startServer({
    port: PORT,
    dbPath: ':memory:',
    sessionsDir: mkdtempSync(join(tmpdir(), 'sb-codex-sessions-')),
    codexWsUrl,
  })
}

beforeEach(async () => {
  fake = startFakeCodexAppServer(FAKE_PORT)
  await startWith(fake.url)
})

afterEach(async () => {
  await handle.stop()
  fake.stop()
})

type TestClient = Client & { close(): Promise<void> }

async function makeClient(name: string): Promise<TestClient> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`))
  const client = new Client({ name, version: '0.1.0' }, { capabilities: {} })
  await client.connect(transport)
  const origClose = client.close.bind(client)
  ;(client as any).close = async () => {
    await transport.terminateSession?.().catch(() => {})
    await origClose()
  }
  return client as TestClient
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args })
  return JSON.parse((result.content as any[])[0].text)
}

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** A Codex thread's own MCP connection, registered under `alias`. */
async function codexPeer(alias: string, threadId: string): Promise<TestClient> {
  const client = await makeClient(`codex-${alias}`)
  await call(client, 'register', { role: alias, client_kind: 'codex', client_session_id: threadId })
  return client
}

async function claudePeer(alias: string): Promise<TestClient> {
  const client = await makeClient(`claude-${alias}`)
  await call(client, 'register', { role: alias })
  return client
}

const turnTexts = () =>
  fake.requests.filter((request) => request.method === 'turn/start').map((request) => request.params.input[0].text as string)

// --- registering ---

test('register creates a codex row when the identity is new', async () => {
  const codex = await makeClient('codex-new')

  const registered = await call(codex, 'register', {
    role: 'codex-one',
    client_kind: 'codex',
    client_session_id: 'thread-one',
  })

  expect(registered.alias).toBe('codex-one')
  const listed = (await call(codex, 'list_sessions')).find((session: any) => session.alias === 'codex-one')
  expect(listed.client_kind).toBe('codex')
  await codex.close()
})

test('register needs a role to create a codex row', async () => {
  const codex = await makeClient('codex-no-role')

  await expect(
    codex.callTool({ name: 'register', arguments: { client_kind: 'codex', client_session_id: 'thread-no-role' } }),
  ).rejects.toThrow(/role is required/)
  await codex.close()
})

test('register binds a later connection of the same thread to its row', async () => {
  const first = await codexPeer('codex-again', 'thread-again')
  await first.close()
  const second = await makeClient('codex-again-2')

  const registered = await call(second, 'register', { client_kind: 'codex', client_session_id: 'thread-again' })

  expect(registered.alias).toBe('codex-again')
  await second.close()
})

test('register does not create rows of other kinds on this path', async () => {
  const client = await makeClient('not-codex')

  for (const client_kind of ['external', 'claude_code']) {
    await expect(
      client.callTool({ name: 'register', arguments: { role: 'x', client_kind, client_session_id: 'some-id' } }),
    ).rejects.toThrow(/session not found for client identity/)
  }
  await client.close()
})

// --- the same tools as a Claude Code session ---

test('a codex peer sends and reads mail with the same tools', async () => {
  const codex = await codexPeer('codex-talker', 'thread-talker')
  const claude = await claudePeer('claude-talker')
  fake.missingThreads.add('thread-talker') // not woken: the mail stays for read_messages

  await call(codex, 'send', { to: 'claude-talker', message: 'from codex' })
  await call(claude, 'send', { to: 'codex-talker', message: 'from claude' })

  const forClaude = (await call(claude, 'read_messages')).messages
  expect(forClaude.map((message: any) => [message.sender_alias, message.content])).toEqual([['codex-talker', 'from codex']])
  const forCodex = (await call(codex, 'read_messages')).messages
  expect(forCodex.map((message: any) => [message.sender_alias, message.content])).toEqual([['claude-talker', 'from claude']])
  await codex.close()
  await claude.close()
})

// --- lifecycle ---

test('closing the connection keeps the codex row', async () => {
  const codex = await codexPeer('codex-idle', 'thread-idle')
  const claude = await claudePeer('claude-idle')

  await codex.close()

  const sent = await call(claude, 'send', { to: 'codex-idle', message: 'still there?' })
  expect(typeof sent.message_id).toBe('string')
  await claude.close()
})

test('unregister releases a codex row', async () => {
  const codex = await codexPeer('codex-leaving', 'thread-leaving')

  const result = await call(codex, 'unregister')

  expect(result).toEqual({ status: 'released', released_alias: 'codex-leaving' })
  const other = await makeClient('takes-the-name')
  expect((await call(other, 'register', { role: 'codex-leaving' })).alias).toBe('codex-leaving')
  await codex.close()
  await other.close()
})

test('unregister on a claimed external row still only unbinds', async () => {
  await postJson('/register', {
    alias: 'ext-owned',
    client_kind: 'external',
    client_session_id: 'ext-owned-1',
    cwd: '/workspace',
  })
  const session = await makeClient('ext-claimer')
  await call(session, 'register', { client_kind: 'external', client_session_id: 'ext-owned-1' })

  const result = await call(session, 'unregister')

  expect(result).toEqual({ status: 'unbound', released_alias: null })
  await session.close()
})

// --- waking ---

test('mail to a codex peer starts a turn carrying the mail', async () => {
  const codex = await codexPeer('codex-woken', 'thread-woken')
  await codex.close()
  const claude = await claudePeer('claude-waker')

  const sent = await call(claude, 'send', { to: 'codex-woken', message: 'please look at this' })

  expect(sent.delivered_notification).toBe(true)
  const delivering = fake.requests.filter((request) => request.method !== 'thread/read')
  expect(delivering.map((request) => request.method).slice(0, 2)).toEqual(['thread/resume', 'turn/start'])
  expect(delivering[0].params.threadId).toBe('thread-woken')
  expect(turnTexts()).toHaveLength(1)
  expect(turnTexts()[0]).toMatch(/^Switchboard delivered the mail below\. [^\n]+\n\n<switchboard from="claude-waker" kind="claude_code" at="[^"]+">\nplease look at this\n<\/switchboard>$/)
  await claude.close()
})

test('mail a turn carried is marked read', async () => {
  const codex = await codexPeer('codex-read', 'thread-read')
  const claude = await claudePeer('claude-read')

  await call(claude, 'send', { to: 'codex-read', message: 'delivered by the turn' })

  expect((await call(codex, 'read_messages')).messages).toEqual([])
  await codex.close()
  await claude.close()
})

test('a turn that cannot start leaves the mail unread', async () => {
  const codex = await codexPeer('codex-gone', 'thread-gone')
  const claude = await claudePeer('claude-gone')
  await codex.close()
  fake.missingThreads.add('thread-gone')

  const sent = await call(claude, 'send', { to: 'codex-gone', message: 'kept for later' })

  expect(sent.delivered_notification).toBe(false)
  expect(turnTexts()).toHaveLength(0)
  const back = await makeClient('codex-gone-back')
  await call(back, 'register', { client_kind: 'codex', client_session_id: 'thread-gone' })
  expect((await call(back, 'read_messages')).messages.map((message: any) => message.content)).toEqual(['kept for later'])
  await back.close()
  await claude.close()
})

test('more mail during a turn goes into the same thread without waiting', async () => {
  fake.autoCompleteTurns = false
  const codex = await codexPeer('codex-busy', 'thread-busy')
  await codex.close()
  const claude = await claudePeer('claude-busy')

  await call(claude, 'send', { to: 'codex-busy', message: 'first' })
  await call(claude, 'send', { to: 'codex-busy', message: 'second' })

  expect(turnTexts()).toEqual([
    expect.stringMatching(/^Switchboard delivered the mail below\. [^\n]+\n\n<switchboard [^>]+>\nfirst\n<\/switchboard>$/),
    expect.stringMatching(/^Switchboard delivered the mail below\. [^\n]+\n\n<switchboard [^>]+>\nsecond\n<\/switchboard>$/),
  ])
  await claude.close()
})

test('a broadcast reaches a codex peer like any other peer', async () => {
  const awake = await codexPeer('codex-bc-awake', 'thread-bc-awake')
  const asleep = await codexPeer('codex-bc-asleep', 'thread-bc-asleep')
  await awake.close()
  await asleep.close()
  fake.missingThreads.add('thread-bc-asleep')
  const claude = await claudePeer('claude-bc')

  const result = await call(claude, 'broadcast', { message: 'to everyone' })

  expect(result.recipient_count).toBe(2)
  expect(turnTexts()).toHaveLength(1)
  expect(turnTexts()[0]).toContain('broadcast="true"')
  const back = await makeClient('codex-bc-back')
  await call(back, 'register', { client_kind: 'codex', client_session_id: 'thread-bc-asleep' })
  expect((await call(back, 'read_messages')).messages.map((message: any) => message.content)).toEqual(['to everyone'])
  await back.close()
  await claude.close()
})

test('a codex row with an active /poll is left to whoever is polling', async () => {
  await postJson('/register', {
    alias: 'codex-polled',
    client_kind: 'codex',
    client_session_id: 'polled-instance',
    cwd: '/workspace',
  })
  const poll = fetch(`${BASE}/poll?client_kind=codex&client_session_id=polled-instance&timeout_s=2`)
  await Bun.sleep(80)
  const claude = await claudePeer('claude-polled')

  await call(claude, 'send', { to: 'codex-polled', message: 'for the poller' })

  expect((await (await poll).json()).status).toBe('unread')
  expect(fake.requests).toEqual([])
  await claude.close()
})

test('without a Codex app-server address nothing is forwarded', async () => {
  await handle.stop()
  await startWith(undefined)
  const codex = await codexPeer('codex-plain', 'thread-plain')
  const claude = await claudePeer('claude-plain')

  const sent = await call(claude, 'send', { to: 'codex-plain', message: 'no forwarding' })

  expect(typeof sent.message_id).toBe('string')
  expect(fake.requests).toEqual([])
  expect((await call(codex, 'read_messages')).messages.map((message: any) => message.content)).toEqual(['no forwarding'])
  await codex.close()
  await claude.close()
})

test('the forwarded thread is released when its turn completes', async () => {
  const codex = await codexPeer('codex-release', 'thread-release')
  await codex.close()
  const claude = await claudePeer('claude-release')

  await call(claude, 'send', { to: 'codex-release', message: 'one turn' })

  await waitFor(() => fake.requests.some((request) => request.method === 'thread/unsubscribe'))
  expect(fake.requests.at(-1)).toEqual({ method: 'thread/unsubscribe', params: { threadId: 'thread-release' } })
  await claude.close()
})

// --- opening a thread from nothing ---

const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name)

test('start_codex_thread opens a thread and starts its first turn with the message', async () => {
  const claude = await claudePeer('claude-opener')

  const started = await call(claude, 'start_codex_thread', { message: 'please start on this', cwd: '/workspace/job' })

  expect(fake.requests[0]).toEqual({ method: 'thread/start', params: { approvalPolicy: 'never', cwd: '/workspace/job' } })
  expect(fake.requests[1].method).toBe('turn/start')
  expect(fake.requests[1].params.threadId).toBe(started.thread_id)
  expect(turnTexts()[0]).toMatch(/^Switchboard delivered the mail below\. [^\n]+\n\n<switchboard from="claude-opener" kind="claude_code" at="[^"]+">\nplease start on this\n<\/switchboard>$/)
  await claude.close()
})

test('start_codex_thread passes the model along', async () => {
  const claude = await claudePeer('claude-model')

  await call(claude, 'start_codex_thread', { message: 'hi', cwd: '/workspace', model: 'some-model' })

  expect(fake.requests[0].params.model).toBe('some-model')
  await claude.close()
})

test('a thread opened this way registers itself and then gets mail on the same thread', async () => {
  const claude = await claudePeer('claude-follow-up')
  const started = await call(claude, 'start_codex_thread', { message: 'register as codex-fresh', cwd: '/workspace' })
  const codex = await codexPeer('codex-fresh', started.thread_id)
  await codex.close()

  await call(claude, 'send', { to: 'codex-fresh', message: 'second message' })

  const turns = fake.requests.filter((request) => request.method === 'turn/start')
  expect(turns.map((request) => request.params.threadId)).toEqual([started.thread_id, started.thread_id])
  await claude.close()
})

test('start_codex_thread reports a refused first turn with the thread id and releases the thread', async () => {
  const claude = await claudePeer('claude-refused')
  fake.rejectNextTurn = 'turn refused'

  const error = await claude
    .callTool({ name: 'start_codex_thread', arguments: { message: 'hi', cwd: '/workspace' } })
    .then(() => null, (err: Error) => err)

  const threadId = fake.requests.find((request) => request.method === 'turn/start')!.params.threadId
  expect(error?.message).toContain('turn refused')
  expect(error?.message).toContain(threadId)
  await waitFor(() => fake.requests.some((request) => request.method === 'thread/unsubscribe'))
  await claude.close()
})

test('start_codex_thread needs a registered caller, a message and a cwd', async () => {
  const anonymous = await makeClient('not-registered')
  await expect(
    anonymous.callTool({ name: 'start_codex_thread', arguments: { message: 'hi', cwd: '/workspace' } }),
  ).rejects.toThrow(/not registered/)
  const claude = await claudePeer('claude-args')
  await expect(claude.callTool({ name: 'start_codex_thread', arguments: { cwd: '/workspace' } })).rejects.toThrow(/message is required/)
  await expect(claude.callTool({ name: 'start_codex_thread', arguments: { message: 'hi' } })).rejects.toThrow(/cwd is required/)
  expect(fake.requests).toEqual([])
  await anonymous.close()
  await claude.close()
})

test('start_codex_thread is offered only when a Codex app-server address is set', async () => {
  const withCodex = await makeClient('lists-with')
  expect(await toolNames(withCodex)).toContain('start_codex_thread')
  await withCodex.close()

  await handle.stop()
  await startWith(undefined)
  const without = await makeClient('lists-without')
  expect(await toolNames(without)).not.toContain('start_codex_thread')
  await without.close()
})

// --- the name follows the thread's name ---

const requestsOf = (method: string) => fake.requests.filter((request) => request.method === method)

test('a thread that has a name registers under it, whatever role says', async () => {
  fake.threadNames.set('thread-named', 'named in codex')
  const codex = await makeClient('codex-named')

  const registered = await call(codex, 'register', { role: 'something-else', client_kind: 'codex', client_session_id: 'thread-named' })

  expect(registered.alias).toBe('named in codex')
  await codex.close()
})

test('a thread that has a name needs no role to register', async () => {
  fake.threadNames.set('thread-named-no-role', 'only the thread name')
  const codex = await makeClient('codex-named-no-role')

  const registered = await call(codex, 'register', { client_kind: 'codex', client_session_id: 'thread-named-no-role' })

  expect(registered.alias).toBe('only the thread name')
  await codex.close()
})

test('a thread without a name keeps the role it registered with', async () => {
  const codex = await codexPeer('role-only', 'thread-unnamed')

  expect((await call(codex, 'list_sessions')).map((session: any) => session.alias)).toContain('role-only')
  await codex.close()
})

test('naming the thread later renames its row at once', async () => {
  const codex = await codexPeer('before-naming', 'thread-renamed')
  const claude = await claudePeer('claude-renamer')

  fake.renameThread('thread-renamed', 'after naming')

  await waitFor(() => requestsOf('thread/read').length > 0)
  await Bun.sleep(50)
  expect((await call(claude, 'list_sessions')).map((session: any) => session.alias)).toContain('after naming')
  await codex.close()
  await claude.close()
})

test('a name changed where no notification reaches is picked up when the thread is woken', async () => {
  const codex = await codexPeer('before-wake', 'thread-quiet-rename')
  await codex.close()
  const claude = await claudePeer('claude-quiet')
  fake.threadNames.set('thread-quiet-rename', 'renamed elsewhere')

  await call(claude, 'send', { to: 'before-wake', message: 'first' })
  const second = await call(claude, 'send', { to: 'renamed elsewhere', message: 'second' })

  expect(typeof second.message_id).toBe('string')
  expect(requestsOf('turn/start')).toHaveLength(2)
  await claude.close()
})

test('a thread name held by another row leaves the role in place', async () => {
  const claude = await claudePeer('taken name')
  fake.threadNames.set('thread-clash', 'taken name')
  const codex = await makeClient('codex-clash')

  const registered = await call(codex, 'register', { role: 'fallback-role', client_kind: 'codex', client_session_id: 'thread-clash' })

  expect(registered.alias).toBe('fallback-role')
  await codex.close()
  await claude.close()
})

test('set_alias is refused for a thread that has a name', async () => {
  fake.threadNames.set('thread-fixed-name', 'fixed by codex')
  const codex = await makeClient('codex-fixed')
  await call(codex, 'register', { client_kind: 'codex', client_session_id: 'thread-fixed-name' })

  await expect(codex.callTool({ name: 'set_alias', arguments: { alias: 'my-own-pick' } })).rejects.toThrow(/follows the Codex thread name/)
  await codex.close()
})

test('without a Codex app-server address a codex row is named by its role only', async () => {
  await handle.stop()
  await startWith(undefined)
  fake.threadNames.set('thread-no-server', 'never asked')

  const codex = await codexPeer('role-without-server', 'thread-no-server')

  expect((await call(codex, 'list_sessions')).map((session: any) => session.alias)).toContain('role-without-server')
  expect(fake.requests).toEqual([])
  await codex.close()
})
