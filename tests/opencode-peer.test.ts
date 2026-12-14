/**
 * An OpenCode session as a Switchboard peer: OpenCode names the calling
 * session in each tools/call's _meta, every session of one service shares a
 * single MCP connection, and mail is queued as a turn through the background
 * service. A session's title is its name
 * (docs/specs/2026-12-03-opencode-2x.zh-TW.md).
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'fs'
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
const OTHER_FAKE_PORT = 19933
const BASE = `http://127.0.0.1:${PORT}`
const META_KEY = 'ai.opencode/sessionID'

let handle: ServerHandle
let fake: FakeOpencodeServer
let serviceFile: string
let logged: string[]
let restoreStderr: () => void

type ServerOptions = Partial<Parameters<typeof startServer>[0]>

async function startWith(options: ServerOptions = {}): Promise<void> {
  handle = await startServer({
    port: PORT,
    dbPath: ':memory:',
    sessionsDir: mkdtempSync(join(tmpdir(), 'sb-opencode-sessions-')),
    opencodeServiceFile: serviceFile,
    opencodeMirrorIntervalMs: 0,
    ...options,
  })
}

async function restartWith(options: ServerOptions): Promise<void> {
  await handle.stop()
  await startWith(options)
}

beforeEach(async () => {
  fake = startFakeOpencodeServer(FAKE_PORT)
  serviceFile = join(mkdtempSync(join(tmpdir(), 'sb-opencode-state-')), 'service.json')
  fake.writeServiceFile(serviceFile)
  logged = []
  const write = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    logged.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  restoreStderr = () => { process.stderr.write = write }
  await startWith()
})

afterEach(async () => {
  await handle.stop()
  fake.stop()
  restoreStderr()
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

/**
 * A call as OpenCode sends it: the session named in _meta. A session that
 * calls a tool exists in OpenCode, so the fake service learns it (untitled)
 * unless the test gave it a title or removed it.
 */
function callAsSession(client: Client, sessionId: string, name: string, args: Record<string, unknown> = {}) {
  if (!fake.titles.has(sessionId)) fake.titles.set(sessionId, null)
  return client.callTool({ name, arguments: args, _meta: { [META_KEY]: sessionId, progressToken: 1 } })
}

async function asSession(client: Client, sessionId: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await callAsSession(client, sessionId, name, args)
  return JSON.parse((result.content as any[])[0].text)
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

function expectNoPasswordLogged(): void {
  const all = logged.join('')
  expect(all).not.toContain(fake.password)
  expect(all).not.toContain(Buffer.from(`opencode:${fake.password}`).toString('base64'))
}

// --- identity from _meta ---

test('a session registers itself and is listed as opencode under its title', async () => {
  fake.titles.set('ses-a', 'Reviewer A')
  const service = await makeClient('opencode-service')
  const claude = await claudePeer('claude-lister')

  const registered = await asSession(service, 'ses-a', 'register')

  expect(registered).toEqual({ session_id: expect.any(String), alias: 'Reviewer A', anonymous: false })
  expect((await call(claude, 'list_sessions')).find((row: any) => row.alias === 'Reviewer A')?.client_kind).toBe('opencode')
  await service.close()
  await claude.close()
})

test('two sessions on one connection send as themselves', async () => {
  fake.titles.set('ses-a', 'oc-a')
  fake.titles.set('ses-b', 'oc-b')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-a', 'register')
  await asSession(service, 'ses-b', 'register')
  const claude = await claudePeer('claude-reader')

  await asSession(service, 'ses-a', 'send', { to: 'claude-reader', message: 'one' })
  await asSession(service, 'ses-b', 'send', { to: 'claude-reader', message: 'two' })
  await asSession(service, 'ses-a', 'send', { to: 'claude-reader', message: 'three' })

  const messages = (await call(claude, 'read_messages')).messages
  expect(messages.map((message: any) => [message.sender_alias, message.sender_kind, message.content])).toEqual([
    ['oc-a', 'opencode', 'one'],
    ['oc-b', 'opencode', 'two'],
    ['oc-a', 'opencode', 'three'],
  ])
  await service.close()
  await claude.close()
})

test('register returns an active row unchanged the second time', async () => {
  const service = await makeClient('opencode-service')

  const first = await asSession(service, 'ses-twice', 'register', { role: 'oc-twice' })
  const second = await asSession(service, 'ses-twice', 'register')

  expect(first).toEqual({ session_id: expect.any(String), alias: 'oc-twice', anonymous: false })
  expect(second).toEqual(first)
  // generation 1 still matches: the second register did not start a new one.
  const read = await postJson('/messages/read', { client_kind: 'opencode', client_session_id: 'ses-twice', generation: 1 })
  expect(read.status).toBe(200)
  await service.close()
})

test('other tools need a registered row', async () => {
  const service = await makeClient('opencode-service')

  for (const tool of ['send', 'read_messages', 'set_status']) {
    await expect(callAsSession(service, 'ses-unknown', tool, { to: 'x', message: 'y', text: 'z' }))
      .rejects.toThrow(/not registered/)
  }
  await service.close()
})

test('an unregistered session can still list sessions and unregister', async () => {
  const service = await makeClient('opencode-service')

  expect(Array.isArray(await asSession(service, 'ses-unknown', 'list_sessions'))).toBe(true)
  expect((await asSession(service, 'ses-unknown', 'unregister')).status).toBe('already_offline')
  await service.close()
})

test('a bound connection cannot speak for an opencode session', async () => {
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-victim', 'register', { role: 'oc-victim' })
  const claude = await claudePeer('claude-impostor')
  const target = await claudePeer('claude-target')

  await expect(callAsSession(claude, 'ses-victim', 'send', { to: 'claude-target', message: 'as someone else' }))
    .rejects.toThrow(/cannot act for an OpenCode session/)
  await expect(callAsSession(claude, 'ses-other', 'register', { role: 'oc-fake' }))
    .rejects.toThrow(/cannot act for an OpenCode session/)

  expect((await call(target, 'read_messages')).messages).toEqual([])
  expect(await listedAliases(target)).not.toContain('oc-fake')
  // The Claude Code connection itself keeps working.
  await call(claude, 'send', { to: 'claude-target', message: 'as myself' })
  expect((await call(target, 'read_messages')).messages.map((message: any) => message.sender_alias)).toEqual(['claude-impostor'])
  await service.close()
  await claude.close()
  await target.close()
})

test('a connection that carried _meta must carry it on every call', async () => {
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-named', 'register', { role: 'oc-named' })

  await expect(service.callTool({ name: 'list_sessions', arguments: {} })).rejects.toThrow(META_KEY)
  await expect(service.callTool({ name: 'register', arguments: { role: 'oc-unnamed' } })).rejects.toThrow(META_KEY)
  await expect(service.callTool({ name: 'send', arguments: { to: 'oc-named', message: 'hi' } })).rejects.toThrow(META_KEY)
  await service.close()
})

test('register refuses client_kind "opencode" in the arguments, so no connection can claim an OpenCode row', async () => {
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-owned', 'register', { role: 'oc-owned' })
  const impostor = await makeClient('impostor')
  const target = await claudePeer('claude-claim-target')

  await expect(impostor.callTool({
    name: 'register',
    arguments: { client_kind: 'opencode', client_session_id: 'ses-owned' },
  })).rejects.toThrow(/OpenCode names its session in _meta itself/)

  // The impostor's connection stayed unbound: it cannot send as the OpenCode session.
  await expect(impostor.callTool({ name: 'send', arguments: { to: 'claude-claim-target', message: 'as oc-owned' } }))
    .rejects.toThrow(/not registered/)
  expect((await call(target, 'read_messages')).messages).toEqual([])
  await service.close()
  await impostor.close()
  await target.close()
})

test('identity fields in the arguments are ignored next to _meta', async () => {
  fake.titles.set('ses-real', 'oc-real')
  const service = await makeClient('opencode-service')

  const registered = await asSession(service, 'ses-real', 'register', { client_kind: 'opencode', client_session_id: 'ses-other' })
  const status = await asSession(service, 'ses-real', 'set_status', { text: 'working', client_kind: 'opencode', client_session_id: 'ses-other' })

  expect(registered.alias).toBe('oc-real')
  expect(status.status).toBe('working')
  await service.close()
})

// --- names ---

test('a session without a title field is anonymous until it has a title', async () => {
  const service = await makeClient('opencode-service')

  const anonymous = await asSession(service, 'ses-new', 'register')
  expect(anonymous).toMatchObject({ alias: null, anonymous: true })
  expect(anonymous.hint).toContain('OpenCode session title')

  expect((await asSession(service, 'ses-new', 'register', { role: 'placeholder' })).alias).toBe('placeholder')

  fake.titles.set('ses-new', 'Titled later')
  expect((await asSession(service, 'ses-new', 'list_sessions')).map((row: any) => row.alias)).toContain('Titled later')
  await service.close()
})

test('the name follows the session title', async () => {
  fake.titles.set('ses-titled', 'Release notes')
  const service = await makeClient('opencode-service')
  const claude = await claudePeer('claude-namer')

  const registered = await asSession(service, 'ses-titled', 'register', { role: 'ignored-role' })
  expect(registered.alias).toBe('Release notes')

  fake.titles.set('ses-titled', 'Release notes v2')
  expect(await listedAliases(claude)).toContain('Release notes v2')

  // A rename noticed only when someone writes to the new name.
  fake.titles.set('ses-titled', 'Release notes v3')
  await call(claude, 'send', { to: 'Release notes v3', message: 'found you' })
  expect(fake.prompts.at(-1)?.sessionId).toBe('ses-titled')
  await expect(claude.callTool({ name: 'send', arguments: { to: 'Release notes v2', message: 'old name' } }))
    .rejects.toThrow(/unknown target/)
  await service.close()
  await claude.close()
})

test('a title another session holds is not taken', async () => {
  const claude = await claudePeer('Shared name')
  fake.titles.set('ses-clash', 'Shared name')
  const service = await makeClient('opencode-service')

  const registered = await asSession(service, 'ses-clash', 'register', { role: 'oc-clash' })
  expect(registered.alias).toBe('oc-clash')

  await call(claude, 'list_sessions')
  expect(await listedAliases(claude)).toEqual(expect.arrayContaining(['Shared name', 'oc-clash']))
  await service.close()
  await claude.close()
})

test('set_alias is refused for a session with a title and allowed without one', async () => {
  fake.titles.set('ses-has-title', 'Has a title')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-has-title', 'register')
  await asSession(service, 'ses-no-title', 'register', { role: 'oc-before' })

  await expect(callAsSession(service, 'ses-has-title', 'set_alias', { alias: 'something else' }))
    .rejects.toThrow(/follows the OpenCode session title/)
  expect(await asSession(service, 'ses-no-title', 'set_alias', { alias: 'oc-after' }))
    .toEqual({ old_alias: 'oc-before', new_alias: 'oc-after' })
  await service.close()
})

test('titles are looked up at most once per interval for each session', async () => {
  await restartWith({ opencodeMirrorIntervalMs: 60_000 })
  fake.titles.set('ses-throttled', 'Throttled')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-throttled', 'register')
  const claude = await claudePeer('claude-throttle')

  await call(claude, 'list_sessions')
  await call(claude, 'list_sessions')

  expect(fake.lookups).toEqual(['ses-throttled'])
  await service.close()
  await claude.close()
})

test('a <peer>:<alias> target does not ask OpenCode for titles', async () => {
  await restartWith({ peerRelayUrl: 'http://127.0.0.1:9' })
  fake.titles.set('ses-local', 'Local')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-local', 'register')
  const claude = await claudePeer('claude-cross-machine')
  fake.lookups.length = 0

  await call(claude, 'send', { to: 'home:someone', message: 'hello over there' }).catch(() => undefined)
  expect(fake.lookups).toEqual([])

  await call(claude, 'send', { to: 'nobody-here', message: 'hello' }).catch(() => undefined)
  expect(fake.lookups).toEqual(['ses-local'])
  await service.close()
  await claude.close()
})

test('a title lookup failure is logged once per reason, without the password', async () => {
  fake.titles.set('ses-quiet', 'oc-quiet')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-quiet', 'register')
  fake.writeServiceFile(serviceFile, { password: 'stale' })

  await asSession(service, 'ses-quiet', 'list_sessions')
  await asSession(service, 'ses-quiet', 'list_sessions')

  expect(logged.filter((line) => line.includes('opencode title lookup for ses-quiet failed'))).toEqual([
    `switchboard: opencode title lookup for ses-quiet failed: ${fake.url} refused the password in ${serviceFile} (401)\n`,
  ])
  expect(logged.join('')).not.toContain('stale')
  await service.close()
})

// --- waking ---

test('mail is queued as a turn carrying it, and the session answers as itself', async () => {
  fake.titles.set('ses-woken', 'oc-woken')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-woken', 'register')
  const claude = await claudePeer('claude-waker')

  const sent = await call(claude, 'send', { to: 'oc-woken', message: 'please look at this' })

  expect(sent.delivered_notification).toBe(true)
  expect(fake.unauthorized).toBe(0)
  expect(fake.prompts).toHaveLength(1)
  expect(fake.prompts[0]).toMatchObject({ sessionId: 'ses-woken', delivery: 'queue' })
  expect(fake.prompts[0].text).toMatch(/^Switchboard delivered the mail below\. [^\n]+\n\n<switchboard from="claude-waker" kind="claude_code" at="[^"]+">\nplease look at this\n<\/switchboard>$/)
  expect((await asSession(service, 'ses-woken', 'read_messages')).messages).toEqual([])

  await asSession(service, 'ses-woken', 'send', { to: 'claude-waker', message: 'on it' })
  expect((await call(claude, 'read_messages')).messages.map((message: any) => [message.sender_alias, message.content]))
    .toEqual([['oc-woken', 'on it']])
  await service.close()
  await claude.close()
})

test('a service restarted on another port with another password still gets the mail', async () => {
  fake.titles.set('ses-moved', 'oc-moved')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-moved', 'register')
  const claude = await claudePeer('claude-mover')

  fake.stop()
  fake = startFakeOpencodeServer(OTHER_FAKE_PORT)
  fake.password = 'after-restart'
  fake.titles.set('ses-moved', 'oc-moved')
  fake.writeServiceFile(serviceFile)
  const sent = await call(claude, 'send', { to: 'oc-moved', message: 'found you' })

  expect(sent.delivered_notification).toBe(true)
  expect(fake.prompts.map((prompt) => prompt.text)).toEqual([expect.stringContaining('found you')])
  await service.close()
  await claude.close()
})

const failures: Array<[string, () => void, RegExp]> = [
  ['the service file is missing', () => renameSync(serviceFile, `${serviceFile}.moved`), /cannot read .*service\.json \(ENOENT\)/],
  ['the service is not running', () => fake.stop(), /cannot reach http:\/\/127\.0\.0\.1:\d+ \(\w+\)/],
  ['the password is wrong', () => fake.writeServiceFile(serviceFile, { password: 'stale' }), /\(401\)$/m],
  ['the service does not know the session', () => fake.titles.delete('ses-fail'), /has no session ses-fail \(404 SessionNotFoundError\)/],
  ['the service refuses the turn', () => { fake.promptStatus = 500 }, /answered 500 FakeRefusal/],
]

for (const [situation, breakIt, reason] of failures) {
  test(`when ${situation}, sending succeeds, the mail stays unread and one line says why`, async () => {
    const service = await makeClient('opencode-service')
    await asSession(service, 'ses-fail', 'register', { role: 'oc-fail' })
    const claude = await claudePeer('claude-failing')
    breakIt()

    const sent = await call(claude, 'send', { to: 'oc-fail', message: 'kept for later' })

    expect(sent.message_id).toEqual(expect.any(String))
    const wakeLines = logged.filter((line) => line.startsWith('switchboard: opencode wake skipped for oc-fail: '))
    expect(wakeLines).toHaveLength(1)
    expect(wakeLines[0]).toMatch(reason)
    expectNoPasswordLogged()
    expect((await asSession(service, 'ses-fail', 'read_messages')).messages.map((message: any) => message.content))
      .toEqual(['kept for later'])
    await service.close()
    await claude.close()
  })
}

test('without a service file nothing is forwarded or looked up', async () => {
  await restartWith({ opencodeServiceFile: undefined })
  fake.titles.set('ses-plain', 'Ignored title')
  const service = await makeClient('opencode-service')
  const registered = await asSession(service, 'ses-plain', 'register', { role: 'oc-plain' })
  const claude = await claudePeer('claude-plain')

  await call(claude, 'send', { to: 'oc-plain', message: 'no forwarding' })

  expect(registered.alias).toBe('oc-plain')
  expect(fake.prompts).toEqual([])
  expect(fake.lookups).toEqual([])
  expect((await asSession(service, 'ses-plain', 'read_messages')).messages.map((message: any) => message.content))
    .toEqual(['no forwarding'])
  await service.close()
  await claude.close()
})

// --- lifecycle ---

test('unregister releases the row', async () => {
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-leaving', 'register', { role: 'oc-leaving' })

  const result = await asSession(service, 'ses-leaving', 'unregister')

  expect(result).toEqual({ status: 'released', released_alias: 'oc-leaving' })
  await expect(callAsSession(service, 'ses-leaving', 'send', { to: 'x', message: 'y' })).rejects.toThrow(/not registered/)
  const other = await makeClient('takes-the-name')
  expect((await call(other, 'register', { role: 'oc-leaving' })).alias).toBe('oc-leaving')
  // Registering again brings the session back.
  expect((await asSession(service, 'ses-leaving', 'register', { role: 'oc-back' })).alias).toBe('oc-back')
  await service.close()
  await other.close()
})

test('closing the connection keeps the rows', async () => {
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-stays', 'register', { role: 'oc-stays' })
  const claude = await claudePeer('claude-stays')

  await service.close()
  await Bun.sleep(50)

  expect(await listedAliases(claude)).toContain('oc-stays')
  await call(claude, 'send', { to: 'oc-stays', message: 'still there?' })
  expect(fake.prompts.map((prompt) => prompt.sessionId)).toEqual(['ses-stays'])
  await claude.close()
})

test('a broadcast reaches an opencode peer like any other peer', async () => {
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-bc-awake', 'register', { role: 'oc-bc-awake' })
  await asSession(service, 'ses-bc-asleep', 'register', { role: 'oc-bc-asleep' })
  const claude = await claudePeer('claude-bc')
  fake.promptStatus = 500

  const result = await call(claude, 'broadcast', { message: 'to everyone' })

  expect(result.recipient_count).toBe(2)
  expect(fake.prompts.map((prompt) => prompt.sessionId).sort()).toEqual(['ses-bc-asleep', 'ses-bc-awake'])
  expect(fake.prompts[0].text).toContain('broadcast="true"')
  expect((await asSession(service, 'ses-bc-asleep', 'read_messages')).messages.map((message: any) => message.content))
    .toEqual(['to everyone'])
  await service.close()
  await claude.close()
})

// --- no poll grace ---

test('a Claude Code session that just polled gets its next mail by socket at once', async () => {
  const claudeDir = mkdtempSync(join(tmpdir(), 'sb-opencode-claude-'))
  const socketPath = join(claudeDir, 'inbox.sock')
  mkdirSync(join(claudeDir, 'sessions'))
  // A dead pid: the record only points the daemon at the socket.
  writeFileSync(join(claudeDir, 'sessions', '999999.json'), JSON.stringify({
    pid: 999999, sessionId: 'cc-prompt', peerProtocol: 1, messagingSocketPath: socketPath,
  }))
  let socketWrites = 0
  const listener = Bun.listen({ unix: socketPath, socket: { data() { socketWrites++ } } })
  const previousClaudeDir = process.env.SWITCHBOARD_CLAUDE_DIR
  process.env.SWITCHBOARD_CLAUDE_DIR = claudeDir
  try {
    await restartWith({ deliverContentOverSocket: true })
    const prompt = await makeClient('cc-prompt')
    await call(prompt, 'register', { role: 'cc-prompt', cc_session_id: 'cc-prompt' })
    const sender = await claudePeer('claude-sender')

    // The Stop-hook shim polled and left; nobody is waiting, so the socket carries the next mail.
    expect((await (await fetch(`${BASE}/poll?cc_session_id=cc-prompt&timeout_s=1`)).json()).status).toBe('timeout')
    await call(sender, 'send', { to: 'cc-prompt', message: 'right after the poll' })
    await waitFor(() => socketWrites > 0)
    await prompt.close()
    await sender.close()
  } finally {
    listener.stop(true)
    if (previousClaudeDir === undefined) delete process.env.SWITCHBOARD_CLAUDE_DIR
    else process.env.SWITCHBOARD_CLAUDE_DIR = previousClaudeDir
  }
})
