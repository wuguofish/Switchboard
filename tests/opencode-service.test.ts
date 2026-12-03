/**
 * An OpenCode 2.x session as a Switchboard peer: OpenCode names the calling
 * session in each tools/call's _meta, every session of one service shares a
 * single MCP connection, and mail is queued as a turn through the background
 * service (docs/specs/2026-12-03-opencode-2x.zh-TW.md).
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, renameSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer } from '../server'
import type { ServerHandle } from '../server'
import { startFakeOpencodeServer, type FakeOpencodeServer } from './fake-opencode-server'

const PORT = 19951
const FAKE_PORT = 19952
const NOBODY_PORT = 19953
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

/** A call as OpenCode 2.x sends it: the session named in _meta. */
function callAsSession(client: Client, sessionId: string, name: string, args: Record<string, unknown> = {}) {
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

const listed = async (client: Client): Promise<any[]> => call(client, 'list_sessions')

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

  expect(registered).toMatchObject({ alias: 'Reviewer A', anonymous: false })
  expect((await listed(claude)).find((row) => row.alias === 'Reviewer A')?.client_kind).toBe('opencode')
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

test('a bound connection cannot speak for an opencode session through _meta', async () => {
  fake.titles.set('ses-victim', 'oc-victim')
  const claude = await claudePeer('claude-spoofer')
  const reader = await claudePeer('claude-target')

  await expect(callAsSession(claude, 'ses-victim', 'send', { to: 'claude-target', message: 'spoofed' }))
    .rejects.toThrow('cannot act for an OpenCode session')
  expect((await call(reader, 'read_messages')).messages).toEqual([])
  expect((await listed(reader)).map((row) => row.alias)).not.toContain('oc-victim')
  await claude.close()
  await reader.close()
})

test('a connection that carried _meta must carry it on every call', async () => {
  fake.titles.set('ses-meta', 'oc-meta')
  const service = await makeClient('opencode-service')
  await asSession(service, 'ses-meta', 'register')

  for (const name of ['list_sessions', 'register', 'read_messages']) {
    await expect(service.callTool({ name, arguments: {} })).rejects.toThrow(META_KEY)
  }
  await service.close()
})

test('_meta wins over identity fields in the arguments', async () => {
  fake.titles.set('ses-real', 'oc-real')
  const service = await makeClient('opencode-service')

  const registered = await asSession(service, 'ses-real', 'register', { client_kind: 'opencode', client_session_id: 'ses-other' })

  expect(registered.alias).toBe('oc-real')
  await service.close()
})

// --- names ---

test('a session without a title field is anonymous until it has a title', async () => {
  fake.titles.set('ses-new', null)
  const service = await makeClient('opencode-service')

  const anonymous = await asSession(service, 'ses-new', 'register')
  expect(anonymous).toMatchObject({ alias: null, anonymous: true })

  const withRole = await asSession(service, 'ses-new', 'register', { role: 'placeholder' })
  expect(withRole.alias).toBe('placeholder')

  fake.titles.set('ses-new', 'Titled later')
  expect((await asSession(service, 'ses-new', 'list_sessions')).map((row: any) => row.alias)).toContain('Titled later')
  await service.close()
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
  expect(fake.prompts[0].text).toMatch(/^<switchboard from="claude-waker" kind="claude_code" at="[^"]+">\nplease look at this\n<\/switchboard>$/)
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
  fake = startFakeOpencodeServer(NOBODY_PORT)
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
  ['the password is wrong', () => fake.writeServiceFile(serviceFile, { password: 'stale' }), /\(401\)/],
  ['the service does not know the session', () => fake.titles.delete('ses-fail'), /has no session ses-fail \(404 SessionNotFoundError\)/],
  ['the service refuses the turn', () => { fake.promptStatus = 500 }, /answered 500 FakeRefusal/],
]

for (const [situation, breakIt, reason] of failures) {
  test(`when ${situation}, sending succeeds, the mail stays unread and one line says why`, async () => {
    fake.titles.set('ses-fail', 'oc-fail')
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
  await handle.stop()
  await startWith({ opencodeServiceFile: undefined })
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
