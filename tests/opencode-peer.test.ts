/**
 * An OpenCode session as a Switchboard peer: every session of one OpenCode
 * server shares a single MCP connection, and the plugin names the session in
 * each tool call. Mail is queued as a turn through the OpenCode server, and a
 * session's title is its name (docs/specs/2026-12-02-opencode-adapter.zh-TW.md).
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer } from '../server'
import type { ServerHandle } from '../server'
import { startFakeOpencodeServer, type FakeOpencodeServer } from './fake-opencode-server'
import { waitFor } from './fake-codex-app-server'

const PORT = 19931
const FAKE_PORT = 19932
const BASE = `http://127.0.0.1:${PORT}`
const POLL_GRACE_MS = 1_000

let handle: ServerHandle
let fake: FakeOpencodeServer

type ServerOptions = Partial<Parameters<typeof startServer>[0]>

async function startWith(options: ServerOptions = {}): Promise<void> {
  handle = await startServer({
    port: PORT,
    dbPath: ':memory:',
    sessionsDir: mkdtempSync(join(tmpdir(), 'sb-opencode-sessions-')),
    opencodeUrl: fake.url,
    opencodeMirrorIntervalMs: 0,
    pollGraceMs: POLL_GRACE_MS,
    ...options,
  })
}

async function restartWith(options: ServerOptions): Promise<void> {
  await handle.stop()
  await startWith(options)
}

beforeEach(async () => {
  fake = startFakeOpencodeServer(FAKE_PORT)
  await startWith()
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

/** A call as the OpenCode plugin sends it: the session named in the arguments. */
function asSession(client: Client, sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  return call(client, name, { ...args, client_kind: 'opencode', client_session_id: sessionId })
}

function rejectedAsSession(client: Client, sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  return client.callTool({ name, arguments: { ...args, client_kind: 'opencode', client_session_id: sessionId } })
}

async function claudePeer(alias: string): Promise<TestClient> {
  const client = await makeClient(`claude-${alias}`)
  await call(client, 'register', { role: alias })
  return client
}

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const listedAliases = async (client: Client): Promise<string[]> =>
  (await call(client, 'list_sessions')).map((session: any) => session.alias)

// --- identity on a shared connection ---

test('two sessions on one connection send as themselves', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-a', 'register', { role: 'oc-a' })
  await asSession(server, 'ses-b', 'register', { role: 'oc-b' })
  const claude = await claudePeer('claude-reader')

  await asSession(server, 'ses-a', 'send', { to: 'claude-reader', message: 'one' })
  await asSession(server, 'ses-b', 'send', { to: 'claude-reader', message: 'two' })
  await asSession(server, 'ses-a', 'send', { to: 'claude-reader', message: 'three' })

  const messages = (await call(claude, 'read_messages')).messages
  expect(messages.map((message: any) => [message.sender_alias, message.content])).toEqual([
    ['oc-a', 'one'],
    ['oc-b', 'two'],
    ['oc-a', 'three'],
  ])
  await server.close()
  await claude.close()
})

test('register creates a row and returns it unchanged the second time', async () => {
  const server = await makeClient('opencode-server')

  const first = await asSession(server, 'ses-twice', 'register', { role: 'oc-twice' })
  const second = await asSession(server, 'ses-twice', 'register')

  expect(first).toEqual({ session_id: expect.any(String), alias: 'oc-twice', anonymous: false })
  expect(second).toEqual(first)
  // generation 1 still matches: the second register did not start a new one.
  const read = await postJson('/messages/read', { client_kind: 'opencode', client_session_id: 'ses-twice', generation: 1 })
  expect(read.status).toBe(200)
  const claude = await makeClient('claude-lister')
  const listed = (await call(claude, 'list_sessions')).find((session: any) => session.alias === 'oc-twice')
  expect(listed.client_kind).toBe('opencode')
  await server.close()
  await claude.close()
})

test('register without a role or a title leaves the session anonymous', async () => {
  const server = await makeClient('opencode-server')

  const registered = await asSession(server, 'ses-anon', 'register')

  expect(registered.anonymous).toBe(true)
  expect(registered.alias).toBeNull()
  expect(registered.hint).toContain('OpenCode session title')
  await server.close()
})

test('other tools need a registered row', async () => {
  const server = await makeClient('opencode-server')

  for (const tool of ['send', 'read_messages', 'set_status']) {
    await expect(rejectedAsSession(server, 'ses-unknown', tool, { to: 'x', message: 'y', text: 'z' }))
      .rejects.toThrow(/not registered/)
  }
  await server.close()
})

test('an unregistered session can still list sessions and unregister', async () => {
  const server = await makeClient('opencode-server')

  expect(Array.isArray(await asSession(server, 'ses-unknown', 'list_sessions', {}))).toBe(true)
  expect((await asSession(server, 'ses-unknown', 'unregister', {})).status).toBe('already_offline')
  await server.close()
})

test('a bound connection cannot speak for an opencode session', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-victim', 'register', { role: 'oc-victim' })
  const claude = await claudePeer('claude-impostor')
  const target = await claudePeer('claude-target')

  await expect(rejectedAsSession(claude, 'ses-victim', 'send', { to: 'claude-target', message: 'as someone else' }))
    .rejects.toThrow(/cannot act for an OpenCode session/)
  await expect(rejectedAsSession(claude, 'ses-other', 'register', { role: 'oc-fake' }))
    .rejects.toThrow(/cannot act for an OpenCode session/)

  expect((await call(target, 'read_messages')).messages).toEqual([])
  expect(await listedAliases(target)).not.toContain('oc-fake')
  // The Claude Code connection itself keeps working.
  await call(claude, 'send', { to: 'claude-target', message: 'as myself' })
  expect((await call(target, 'read_messages')).messages.map((message: any) => message.sender_alias)).toEqual(['claude-impostor'])
  await server.close()
  await claude.close()
  await target.close()
})

test('a connection that named an opencode session must name one on every call', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-named', 'register', { role: 'oc-named' })

  await expect(server.callTool({ name: 'list_sessions', arguments: {} })).rejects.toThrow(/must name its session/)
  await expect(server.callTool({ name: 'register', arguments: { role: 'oc-unnamed' } })).rejects.toThrow(/must name its session/)
  await expect(server.callTool({ name: 'send', arguments: { to: 'oc-named', message: 'hi' } })).rejects.toThrow(/must name its session/)
  await server.close()
})

test('the identity fields do not reach the tools', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-fields', 'register', { role: 'oc-fields' })

  const status = await asSession(server, 'ses-fields', 'set_status', { text: 'working' })
  const listed = (await asSession(server, 'ses-fields', 'list_sessions')).find((session: any) => session.alias === 'oc-fields')

  expect(status.status).toBe('working')
  expect(listed.status).toBe('working')
  await server.close()
})

// --- waking ---

test('mail to an opencode peer is queued as a turn carrying it', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-woken', 'register', { role: 'oc-woken' })
  const claude = await claudePeer('claude-waker')

  const sent = await call(claude, 'send', { to: 'oc-woken', message: 'please look at this' })

  expect(sent.delivered_notification).toBe(true)
  expect(fake.prompts).toHaveLength(1)
  expect(fake.prompts[0].sessionId).toBe('ses-woken')
  expect(fake.prompts[0].text).toMatch(/^<switchboard from="claude-waker" kind="claude_code" at="[^"]+">\nplease look at this\n<\/switchboard>$/)
  expect((await asSession(server, 'ses-woken', 'read_messages')).messages).toEqual([])
  await server.close()
  await claude.close()
})

test('a turn the server refuses leaves the mail unread', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-refused', 'register', { role: 'oc-refused' })
  const claude = await claudePeer('claude-refused')
  fake.promptStatus = 500

  await call(claude, 'send', { to: 'oc-refused', message: 'kept for later' })

  expect(fake.prompts).toHaveLength(1)
  expect((await asSession(server, 'ses-refused', 'read_messages')).messages.map((message: any) => message.content))
    .toEqual(['kept for later'])
  await server.close()
  await claude.close()
})

test('an unreachable OpenCode server leaves the mail unread', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-down', 'register', { role: 'oc-down' })
  const claude = await claudePeer('claude-down')
  fake.stop()

  await call(claude, 'send', { to: 'oc-down', message: 'nobody home' })

  expect((await asSession(server, 'ses-down', 'read_messages')).messages.map((message: any) => message.content))
    .toEqual(['nobody home'])
  fake = startFakeOpencodeServer(FAKE_PORT)
  await server.close()
  await claude.close()
})

test('a session with a TUI poll is left to the TUI, during the poll and just after it', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-tui', 'register', { role: 'oc-tui' })
  const claude = await claudePeer('claude-tui')

  const poll = fetch(`${BASE}/poll?client_kind=opencode&client_session_id=ses-tui&timeout_s=2`)
  await Bun.sleep(80)
  await call(claude, 'send', { to: 'oc-tui', message: 'for the TUI' })
  const polled = await (await poll).json()

  expect(polled).toMatchObject({ status: 'unread', count: 1, alias: 'oc-tui', generation: 1 })
  expect(fake.prompts).toEqual([])
  const read = await (await postJson('/messages/read', {
    client_kind: 'opencode', client_session_id: 'ses-tui', generation: polled.generation,
  })).json()
  expect(read.messages.map((message: any) => message.content)).toEqual(['for the TUI'])

  // Between two polls of the TUI: still left to it.
  await call(claude, 'send', { to: 'oc-tui', message: 'between polls' })
  expect(fake.prompts).toEqual([])

  // The TUI went away: the next mail goes through the server, with what was left unread.
  await Bun.sleep(POLL_GRACE_MS + 50)
  await call(claude, 'send', { to: 'oc-tui', message: 'after the TUI left' })
  expect(fake.prompts.map((prompt) => prompt.text.match(/\n(.*)\n/)?.[1])).toEqual(['between polls'])
  expect(fake.prompts[0].text).toContain('after the TUI left')
  await server.close()
  await claude.close()
})

test('a poll that answers at once counts as a TUI poll too', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-quick', 'register', { role: 'oc-quick' })
  const claude = await claudePeer('claude-quick')
  fake.promptStatus = 500
  await call(claude, 'send', { to: 'oc-quick', message: 'waiting already' })
  fake.prompts.length = 0
  fake.promptStatus = 204

  expect((await (await fetch(`${BASE}/poll?client_kind=opencode&client_session_id=ses-quick&timeout_s=2`)).json()).status).toBe('unread')
  await call(claude, 'send', { to: 'oc-quick', message: 'right after' })

  expect(fake.prompts).toEqual([])
  await server.close()
  await claude.close()
})

// --- names ---

test('the name follows the session title', async () => {
  fake.titles.set('ses-titled', 'Release notes')
  const server = await makeClient('opencode-server')
  const claude = await claudePeer('claude-namer')

  const registered = await asSession(server, 'ses-titled', 'register', { role: 'ignored-role' })
  expect(registered.alias).toBe('Release notes')

  fake.titles.set('ses-titled', 'Release notes v2')
  expect(await listedAliases(claude)).toContain('Release notes v2')

  // A rename noticed only when someone writes to the new name.
  fake.titles.set('ses-titled', 'Release notes v3')
  await call(claude, 'send', { to: 'Release notes v3', message: 'found you' })
  expect(fake.prompts.at(-1)?.sessionId).toBe('ses-titled')
  await expect(claude.callTool({ name: 'send', arguments: { to: 'Release notes v2', message: 'old name' } }))
    .rejects.toThrow(/unknown target/)
  await server.close()
  await claude.close()
})

test('a default title is not a name', async () => {
  fake.titles.set('ses-default', 'New session - 2026-12-02T06:00:00.000Z')
  const server = await makeClient('opencode-server')

  const registered = await asSession(server, 'ses-default', 'register', { role: 'oc-placeholder' })

  expect(registered.alias).toBe('oc-placeholder')
  const claude = await claudePeer('claude-default')
  expect(await listedAliases(claude)).toContain('oc-placeholder')
  await server.close()
  await claude.close()
})

test('a title another session holds is not taken', async () => {
  const claude = await claudePeer('Shared name')
  fake.titles.set('ses-clash', 'Shared name')
  const server = await makeClient('opencode-server')

  const registered = await asSession(server, 'ses-clash', 'register', { role: 'oc-clash' })
  expect(registered.alias).toBe('oc-clash')

  await call(claude, 'list_sessions')
  expect(await listedAliases(claude)).toEqual(expect.arrayContaining(['Shared name', 'oc-clash']))
  await server.close()
  await claude.close()
})

test('set_alias is refused for a session with a title and allowed without one', async () => {
  fake.titles.set('ses-has-title', 'Has a title')
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-has-title', 'register')
  await asSession(server, 'ses-no-title', 'register', { role: 'oc-before' })

  await expect(rejectedAsSession(server, 'ses-has-title', 'set_alias', { alias: 'something else' }))
    .rejects.toThrow(/follows the OpenCode session title/)
  expect(await asSession(server, 'ses-no-title', 'set_alias', { alias: 'oc-after' }))
    .toEqual({ old_alias: 'oc-before', new_alias: 'oc-after' })
  await server.close()
})

test('titles are looked up at most once per interval for each session', async () => {
  await restartWith({ opencodeMirrorIntervalMs: 60_000 })
  fake.titles.set('ses-throttled', 'Throttled')
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-throttled', 'register')
  const claude = await claudePeer('claude-throttle')

  await call(claude, 'list_sessions')
  await call(claude, 'list_sessions')

  expect(fake.lookups).toEqual(['ses-throttled'])
  await server.close()
  await claude.close()
})

test('a <peer>:<alias> target does not ask OpenCode for titles', async () => {
  await restartWith({ opencodeMirrorIntervalMs: 0, peerRelayUrl: 'http://127.0.0.1:9' })
  fake.titles.set('ses-local', 'Local')
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-local', 'register')
  const claude = await claudePeer('claude-cross-machine')
  fake.lookups.length = 0

  await call(claude, 'send', { to: 'home:someone', message: 'hello over there' }).catch(() => undefined)
  expect(fake.lookups).toEqual([])

  await call(claude, 'send', { to: 'nobody-here', message: 'hello' }).catch(() => undefined)
  expect(fake.lookups).toEqual(['ses-local'])
  await server.close()
  await claude.close()
})

// --- lifecycle ---

test('unregister releases the row', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-leaving', 'register', { role: 'oc-leaving' })

  const result = await asSession(server, 'ses-leaving', 'unregister')

  expect(result).toEqual({ status: 'released', released_alias: 'oc-leaving' })
  await expect(rejectedAsSession(server, 'ses-leaving', 'send', { to: 'x', message: 'y' })).rejects.toThrow(/not registered/)
  const other = await makeClient('takes-the-name')
  expect((await call(other, 'register', { role: 'oc-leaving' })).alias).toBe('oc-leaving')
  // Registering again brings the session back.
  expect((await asSession(server, 'ses-leaving', 'register', { role: 'oc-back' })).alias).toBe('oc-back')
  await server.close()
  await other.close()
})

test('closing the connection keeps the rows', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-stays', 'register', { role: 'oc-stays' })
  const claude = await claudePeer('claude-stays')

  await server.close()
  await Bun.sleep(50)

  expect(await listedAliases(claude)).toContain('oc-stays')
  await call(claude, 'send', { to: 'oc-stays', message: 'still there?' })
  expect(fake.prompts.map((prompt) => prompt.sessionId)).toEqual(['ses-stays'])
  await claude.close()
})

test('a broadcast reaches an opencode peer like any other peer', async () => {
  const server = await makeClient('opencode-server')
  await asSession(server, 'ses-bc-awake', 'register', { role: 'oc-bc-awake' })
  await asSession(server, 'ses-bc-asleep', 'register', { role: 'oc-bc-asleep' })
  const claude = await claudePeer('claude-bc')
  fake.promptStatus = 500

  const result = await call(claude, 'broadcast', { message: 'to everyone' })

  expect(result.recipient_count).toBe(2)
  expect(fake.prompts.map((prompt) => prompt.sessionId).sort()).toEqual(['ses-bc-asleep', 'ses-bc-awake'])
  expect(fake.prompts[0].text).toContain('broadcast="true"')
  expect((await asSession(server, 'ses-bc-asleep', 'read_messages')).messages.map((message: any) => message.content))
    .toEqual(['to everyone'])
  await server.close()
  await claude.close()
})

test('without an OpenCode address nothing is forwarded or looked up', async () => {
  await restartWith({ opencodeUrl: undefined })
  fake.titles.set('ses-plain', 'Ignored title')
  const server = await makeClient('opencode-server')
  const registered = await asSession(server, 'ses-plain', 'register', { role: 'oc-plain' })
  const claude = await claudePeer('claude-plain')

  await call(claude, 'send', { to: 'oc-plain', message: 'no forwarding' })

  expect(registered.alias).toBe('oc-plain')
  expect(fake.prompts).toEqual([])
  expect(fake.lookups).toEqual([])
  expect((await asSession(server, 'ses-plain', 'read_messages')).messages.map((message: any) => message.content))
    .toEqual(['no forwarding'])
  await server.close()
  await claude.close()
})

// --- Claude Code under the poll grace period ---

test('a Claude Code session that just polled gets its mail late, not lost', async () => {
  const claudeDir = mkdtempSync(join(tmpdir(), 'sb-opencode-claude-'))
  const socketPath = join(claudeDir, 'inbox.sock')
  mkdirSync(join(claudeDir, 'sessions'))
  // A dead pid: the record only points the daemon at the socket.
  writeFileSync(join(claudeDir, 'sessions', '999999.json'), JSON.stringify({
    pid: 999999, sessionId: 'cc-late', peerProtocol: 1, messagingSocketPath: socketPath,
  }))
  let socketWrites = 0
  const listener = Bun.listen({ unix: socketPath, socket: { data() { socketWrites++ } } })
  const previousClaudeDir = process.env.SWITCHBOARD_CLAUDE_DIR
  process.env.SWITCHBOARD_CLAUDE_DIR = claudeDir
  try {
    await restartWith({ deliverContentOverSocket: true })
    const late = await makeClient('cc-late')
    await call(late, 'register', { role: 'cc-late', cc_session_id: 'cc-late' })
    const sender = await claudePeer('claude-sender')

    // Nobody polling: the socket wake carries the mail.
    await call(sender, 'send', { to: 'cc-late', message: 'by socket' })
    await waitFor(() => socketWrites > 0)

    // The Stop-hook shim polled and left; the next mail waits for its next poll.
    expect((await (await fetch(`${BASE}/poll?cc_session_id=cc-late&timeout_s=1`)).json()).status).toBe('timeout')
    socketWrites = 0
    await call(sender, 'send', { to: 'cc-late', message: 'after the poll' })
    await Bun.sleep(100)
    expect(socketWrites).toBe(0)
    expect((await (await fetch(`${BASE}/poll?cc_session_id=cc-late&timeout_s=1`)).json()).status).toBe('unread')
    expect((await call(late, 'read_messages')).messages.map((message: any) => message.content)).toEqual(['after the poll'])
    await late.close()
    await sender.close()
  } finally {
    listener.stop(true)
    if (previousClaudeDir === undefined) delete process.env.SWITCHBOARD_CLAUDE_DIR
    else process.env.SWITCHBOARD_CLAUDE_DIR = previousClaudeDir
  }
})
