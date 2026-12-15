/**
 * Antigravity CLI (`agy`) as a Switchboard peer (#58):
 * - Recognized from initialize `clientInfo.name === "antigravity-client"` and
 *   per-call `tools/call` `_meta["antigravity.google/conversation_id"]` +
 *   `_meta["antigravity.google/root_conversation_id"]`.
 * - Subagents (`parent_conversation_id` present or `conversation_id !== root_conversation_id`),
 *   missing `_meta`, mixed OpenCode/Antigravity `_meta`, and identity arguments are refused
 *   before creating rows, auto-binding, renewing leases, or running tools.
 * - No MCP push callback is registered: liveness is honest (active `/poll` or 5-min lease),
 *   and closing the shared MCP transport leaves active top-level rows intact.
 * - Two-phase hook delivery: zero-wait `GET /poll?...&deliver=1` peeks unread mail and
 *   renews the lease without marking read; `POST /messages/ack` marks an explicit batch
 *   of message IDs read under generation and ownerless guards.
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Database } from 'bun:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer, type ServerHandle } from '../server'

const PORT = 19941
const BASE = `http://127.0.0.1:${PORT}`

const CONV_META = 'antigravity.google/conversation_id'
const ROOT_META = 'antigravity.google/root_conversation_id'
const PARENT_META = 'antigravity.google/parent_conversation_id'
const OPENCODE_META = 'ai.opencode/sessionID'

let handle: ServerHandle
let tempDir: string
let dbPath: string

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'sb-agy-test-'))
  dbPath = join(tempDir, 'switchboard.db')
  handle = await startServer({
    port: PORT,
    dbPath,
    sessionsDir: join(tempDir, 'sessions'),
  })
})

afterEach(async () => {
  await handle.stop()
  rmSync(tempDir, { recursive: true, force: true })
})

type TestClient = Client & {
  sessionId(): string | undefined
  terminateAndClose(): Promise<void>
  close(): Promise<void>
}

async function makeClient(name: string): Promise<TestClient> {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`))
  const client = new Client({ name, version: '1.0.0' }, { capabilities: {} })
  await client.connect(transport)
  const origClose = client.close.bind(client)
  ;(client as any).sessionId = () => transport.sessionId
  ;(client as any).terminateAndClose = async () => {
    await transport.terminateSession()
    await origClose()
  }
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

function topLevelMeta(conversationId: string): Record<string, unknown> {
  return {
    [CONV_META]: conversationId,
    [ROOT_META]: conversationId,
    'antigravity.google/artifacts_dir': `/tmp/brain/${conversationId}`,
    progressToken: 'tok:1',
  }
}

function subagentMeta(conversationId: string, rootId: string, parentId = rootId): Record<string, unknown> {
  return {
    [CONV_META]: conversationId,
    [ROOT_META]: rootId,
    [PARENT_META]: parentId,
    progressToken: 'tok:2',
  }
}

function callAsAgy(
  client: Client,
  conversationId: string,
  name: string,
  args: Record<string, unknown> = {},
  metaOverride?: Record<string, unknown>,
) {
  return client.callTool({
    name,
    arguments: args,
    _meta: metaOverride ?? topLevelMeta(conversationId),
  })
}

async function asAgy(
  client: Client,
  conversationId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  const result = await callAsAgy(client, conversationId, name, args)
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

// --- initialize & _meta identity isolation ---

test('an antigravity-client connection refuses a first register without _meta with zero side effects', async () => {
  const agy = await makeClient('antigravity-client')
  const claude = await claudePeer('observer')

  await expect(agy.callTool({ name: 'register', arguments: { role: 'xiaoyu' } }))
    .rejects.toThrow(CONV_META)

  // No row was created and the alias was not taken.
  const sessions = await call(claude, 'list_sessions')
  expect(sessions.map((s: any) => s.alias)).toEqual(['observer'])

  const db = new Database(dbPath, { readonly: true })
  const count = db.query<{ c: number }, []>(`SELECT COUNT(*) as c FROM sessions WHERE alias = 'xiaoyu'`).get()!.c
  db.close()
  expect(count).toBe(0)

  // A subsequent valid top-level register on the same connection succeeds cleanly.
  const registered = await asAgy(agy, 'conv-1', 'register', { role: 'xiaoyu' })
  expect(registered).toEqual({
    session_id: expect.any(String),
    alias: 'xiaoyu',
    anonymous: false,
  })
  expect((await call(claude, 'list_sessions')).find((s: any) => s.alias === 'xiaoyu')?.client_kind).toBe('antigravity')

  await agy.close()
  await claude.close()
})

test('missing root_conversation_id, mismatched root, subagent parent_conversation_id, mixed _meta, and identity args are all refused', async () => {
  const agy = await makeClient('antigravity-client')

  // Missing root_conversation_id
  await expect(agy.callTool({
    name: 'register',
    arguments: { role: 'bad-1' },
    _meta: { [CONV_META]: 'conv-1' },
  })).rejects.toThrow(ROOT_META)

  // Mismatched conversation_id !== root_conversation_id (without parent_conversation_id)
  await expect(agy.callTool({
    name: 'register',
    arguments: { role: 'bad-2' },
    _meta: { [CONV_META]: 'conv-child', [ROOT_META]: 'conv-root' },
  })).rejects.toThrow(/subagent/)

  // Subagent with parent_conversation_id
  await expect(callAsAgy(agy, 'conv-sub', 'register', { role: 'bad-3' }, subagentMeta('conv-sub', 'conv-root')))
    .rejects.toThrow(/subagent/)

  // Even when conv === root, presence of parent_conversation_id is refused
  await expect(agy.callTool({
    name: 'register',
    arguments: { role: 'bad-4' },
    _meta: { [CONV_META]: 'conv-1', [ROOT_META]: 'conv-1', [PARENT_META]: '' },
  })).rejects.toThrow(/subagent/)

  // Mixed OpenCode and Antigravity _meta
  await expect(agy.callTool({
    name: 'register',
    arguments: { role: 'bad-5' },
    _meta: { ...topLevelMeta('conv-1'), [OPENCODE_META]: 'oc-1' },
  })).rejects.toThrow(/both OpenCode and Antigravity/)

  // OpenCode _meta on an antigravity-client connection
  await expect(agy.callTool({
    name: 'register',
    arguments: { role: 'bad-6' },
    _meta: { [OPENCODE_META]: 'oc-1' },
  })).rejects.toThrow(/Antigravity connection cannot act for an OpenCode session/)

  // Identity arguments passed alongside valid _meta
  for (const extraArgs of [
    { client_kind: 'antigravity', client_session_id: 'other' },
    { client_session_id: 'other' },
    { cc_session_id: 'other' },
  ]) {
    await expect(callAsAgy(agy, 'conv-1', 'register', { role: 'bad-arg', ...extraArgs }))
      .rejects.toThrow(/do not pass cc_session_id, client_kind, or client_session_id/)
  }

  // Register without a role on a brand-new conversation is refused
  await expect(callAsAgy(agy, 'conv-1', 'register', {}))
    .rejects.toThrow(/role is required/)

  await agy.close()
})

test('unknown handshake clientInfo locks onto Antigravity on any antigravity.google/* _meta key even when the first call fails validation', async () => {
  // Case 1: first call carries subagent _meta (fails validation), second call carries no _meta at all.
  const unknownSub = await makeClient('future-agy-name')
  await expect(
    callAsAgy(unknownSub, 'conv-sub', 'register', { role: 'sub-try' }, subagentMeta('conv-sub', 'conv-root')),
  ).rejects.toThrow(/subagent/)

  await expect(unknownSub.callTool({ name: 'register', arguments: { role: 'fallback-row' } }))
    .rejects.toThrow(CONV_META)

  // Case 2: first call carries only antigravity.google/artifacts_dir (namespace match, missing conversation_id).
  const unknownNamespace = await makeClient('future-agy-name-2')
  await expect(unknownNamespace.callTool({
    name: 'register',
    arguments: { role: 'ns-try' },
    _meta: { 'antigravity.google/artifacts_dir': '/tmp/brain/conv-1' },
  })).rejects.toThrow(CONV_META)

  await expect(unknownNamespace.callTool({ name: 'register', arguments: { role: 'fallback-row-2' } }))
    .rejects.toThrow(CONV_META)

  const db = new Database(dbPath, { readonly: true })
  const count = db.query<{ c: number }, []>(`SELECT COUNT(*) as c FROM sessions`).get()!.c
  db.close()
  expect(count).toBe(0)

  await unknownSub.close()
  await unknownNamespace.close()
})

test('two top-level conversations and a subagent interleave on one MCP connection; closing the connection keeps both rows', async () => {
  const agy = await makeClient('antigravity-client')
  const claude = await claudePeer('ayu')

  const regA = await asAgy(agy, 'conv-a', 'register', { role: 'xiaoyu-a' })
  const regB = await asAgy(agy, 'conv-b', 'register', { role: 'xiaoyu-b' })
  expect(regA.session_id).not.toBe(regB.session_id)

  // Subagent spawned under conv-a tries to read, send, unregister, and hijack register — all refused.
  const subMeta = subagentMeta('conv-sub-a', 'conv-a')
  for (const [tool, args] of [
    ['register', { role: 'hijack' }],
    ['read_messages', {}],
    ['send', { to: 'ayu', message: 'spoof' }],
    ['unregister', {}],
    ['list_sessions', {}],
  ] as const) {
    await expect(callAsAgy(agy, 'conv-sub-a', tool, args, subMeta)).rejects.toThrow(/subagent/)
  }

  // Both top-level conversations send and receive independently on the shared connection.
  await asAgy(agy, 'conv-a', 'send', { to: 'ayu', message: 'from A' })
  await asAgy(agy, 'conv-b', 'send', { to: 'ayu', message: 'from B' })

  const receivedByAyu = (await call(claude, 'read_messages')).messages
  expect(receivedByAyu.map((m: any) => [m.sender_alias, m.sender_kind, m.content])).toEqual([
    ['xiaoyu-a', 'antigravity', 'from A'],
    ['xiaoyu-b', 'antigravity', 'from B'],
  ])

  await call(claude, 'send', { to: 'xiaoyu-a', message: 'reply to A' })
  await call(claude, 'send', { to: 'xiaoyu-b', message: 'reply to B' })

  // Closing the MCP connection (DELETE /mcp) must genuinely destroy the MCP session
  // while leaving both top-level conversation rows active.
  const closedMcpSessionId = agy.sessionId()
  expect(closedMcpSessionId).toEqual(expect.any(String))

  // Also verify GET /mcp returns 405 immediately for antigravity-client so Go's
  // net/http MCP client never hangs waiting for buffered 200 SSE headers in Bun.
  const getSseResp = await fetch(`${BASE}/mcp`, {
    method: 'GET',
    headers: {
      accept: 'text/event-stream',
      'mcp-session-id': closedMcpSessionId!,
    },
  })
  expect(getSseResp.status).toBe(405)

  await agy.terminateAndClose()

  const probeClosed = await fetch(`${BASE}/mcp`, {
    method: 'GET',
    headers: { 'mcp-session-id': closedMcpSessionId! },
  })
  expect(probeClosed.status).toBe(404)

  const onlineAliases = (await call(claude, 'list_sessions')).map((s: any) => s.alias)
  expect(onlineAliases).toContain('xiaoyu-a')
  expect(onlineAliases).toContain('xiaoyu-b')

  // A fresh antigravity-client connection reads each conversation's own inbox.
  const agy2 = await makeClient('antigravity-client')
  expect((await asAgy(agy2, 'conv-a', 'read_messages')).messages.map((m: any) => m.content)).toEqual(['reply to A'])
  expect((await asAgy(agy2, 'conv-b', 'read_messages')).messages.map((m: any) => m.content)).toEqual(['reply to B'])

  await agy2.close()
  await claude.close()
})

test('a bound connection or OpenCode connection cannot speak for an Antigravity session, and client_kind "antigravity" cannot be claimed via register args', async () => {
  const agy = await makeClient('antigravity-client')
  await asAgy(agy, 'conv-real', 'register', { role: 'xiaoyu' })

  const claude = await claudePeer('claude-bound')
  await expect(callAsAgy(claude, 'conv-real', 'read_messages'))
    .rejects.toThrow(/cannot act for an Antigravity session/)

  // Bound Claude connection still works as itself.
  const target = await claudePeer('target')
  await call(claude, 'send', { to: 'target', message: 'still claude' })
  expect((await call(target, 'read_messages')).messages.map((m: any) => m.sender_alias)).toEqual(['claude-bound'])

  // OpenCode connection cannot cross over to Antigravity _meta.
  const oc = await makeClient('opencode-service')
  await oc.callTool({ name: 'register', arguments: { role: 'oc-one' }, _meta: { [OPENCODE_META]: 'oc-1' } })
  await expect(callAsAgy(oc, 'conv-real', 'read_messages'))
    .rejects.toThrow(/OpenCode connection cannot act for an Antigravity session/)

  // Unbound impostor cannot claim an Antigravity row via arguments.
  const impostor = await makeClient('impostor')
  await expect(impostor.callTool({
    name: 'register',
    arguments: { client_kind: 'antigravity', client_session_id: 'conv-real' },
  })).rejects.toThrow(/Antigravity names its conversation in _meta itself/)

  await agy.close()
  await claude.close()
  await target.close()
  await oc.close()
  await impostor.close()
})

test('re-registering an active conversation keeps its generation; unregister releases and subsequent register bumps generation', async () => {
  const agy = await makeClient('antigravity-client')

  const first = await asAgy(agy, 'conv-gen', 'register', { role: 'xiaoyu' })
  const second = await asAgy(agy, 'conv-gen', 'register')
  expect(second).toEqual(first)

  const peek1 = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-gen&deliver=1`)).json()
  expect(peek1).toEqual({ status: 'empty', generation: 1, delivery: null, polling: false })

  // Renaming via register(role) on an active row also keeps generation 1.
  const renamed = await asAgy(agy, 'conv-gen', 'register', { role: 'xiaoyu-v2' })
  expect(renamed.alias).toBe('xiaoyu-v2')
  const peekAfterRename = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-gen&deliver=1`)).json()
  expect(peekAfterRename.generation).toBe(1)

  // Unregister releases the row and does NOT renew lease to keep it online.
  const rel = await asAgy(agy, 'conv-gen', 'unregister')
  expect(rel).toEqual({ status: 'released', released_alias: 'xiaoyu-v2' })

  // Re-registering after release requires a role and bumps generation to 2.
  await expect(callAsAgy(agy, 'conv-gen', 'register')).rejects.toThrow(/role is required/)
  const revived = await asAgy(agy, 'conv-gen', 'register', { role: 'xiaoyu-v3' })
  expect(revived.session_id).toBe(first.session_id)
  const peek2 = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-gen&deliver=1`)).json()
  expect(peek2.generation).toBe(2)

  await agy.close()
})

// --- honest online / delivered_notification & lease renewal ---

test('antigravity skips MCP push callbacks: expired lease reports offline and delivered_notification=false even while MCP stays connected; tool calls renew lease', async () => {
  const agy = await makeClient('antigravity-client')
  const claude = await claudePeer('ayu')
  await asAgy(agy, 'conv-lease', 'register', { role: 'xiaoyu' })

  // Backdate last_seen_at past the 5-minute lease TTL while keeping the MCP client open.
  const db = new Database(dbPath)
  const expiredIso = new Date(Date.now() - 10 * 60_000).toISOString()
  db.query(`UPDATE sessions SET last_seen_at = ? WHERE client_kind = 'antigravity' AND client_session_id = 'conv-lease'`).run(expiredIso)
  db.close()

  // Because no pushCallback was registered and no /poll is open, xiaoyu is honestly offline.
  expect((await call(claude, 'list_sessions')).map((s: any) => s.alias)).not.toContain('xiaoyu')
  const sentWhileOffline = await call(claude, 'send', { to: 'xiaoyu', message: 'are you awake?' })
  expect(sentWhileOffline.delivered_notification).toBe(false)

  // A successful MCP tool call from xiaoyu renews last_seen_at and puts it back online.
  await asAgy(agy, 'conv-lease', 'set_status', { text: 'busy coding' })
  expect((await call(claude, 'list_sessions')).map((s: any) => s.alias)).toContain('xiaoyu')

  const sentWhileBusy = await call(claude, 'send', { to: 'xiaoyu', message: 'now you are online' })
  expect(sentWhileBusy.delivered_notification).toBe(true)

  await agy.close()
  await claude.close()
})

test('count-only /poll wakes immediately when mail arrives for antigravity and /external/send attaches sender_notice', async () => {
  const agy = await makeClient('antigravity-client')
  const claude = await claudePeer('ayu')
  await asAgy(agy, 'conv-watch', 'register', { role: 'xiaoyu' })

  const peekUrl = `${BASE}/poll?client_kind=antigravity&client_session_id=conv-watch&deliver=1`
  const polling = async () => (await (await fetch(peekUrl)).json()).polling
  expect(await polling()).toBe(false)
  const pollPromise = fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-watch&timeout_s=30`)
  const deadline = Date.now() + 2_000
  while (!await polling() && Date.now() < deadline) await Bun.sleep(10)
  expect(await polling()).toBe(true)

  const extSend = await postJson('/external/send', {
    from: 'ayu',
    to: 'xiaoyu',
    message: 'doorbell test',
  })
  expect(extSend.status).toBe(200)
  expect((await extSend.json()).delivered_notification).toBe(true)

  const pollResp = await pollPromise
  expect(pollResp.status).toBe(200)
  const pollBody = await pollResp.json()
  expect(pollBody).toMatchObject({
    status: 'unread',
    count: 1,
    alias: 'xiaoyu',
  })

  // Mail is still unread and carries sender_notice because 'ayu' is a registered non-external session.
  const peek = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-watch&deliver=1`)).json()
  expect(peek.status).toBe('unread')
  expect(peek.polling).toBe(false)
  expect(peek.delivery.messages).toHaveLength(1)
  expect(peek.delivery.messages[0]).toMatchObject({
    sender_alias: 'ayu',
    sender_kind: 'claude_code',
    content: 'doorbell test',
    sender_notice: expect.stringContaining('/external/send'),
  })

  await agy.close()
  await claude.close()
})

// --- two-phase delivery: GET /poll?...&deliver=1 and POST /messages/ack ---

test('two-phase delivery peeks without marking read, renews lease, and acks only matching unread IDs of the exact generation', async () => {
  const agy = await makeClient('antigravity-client')
  const claude = await claudePeer('ayu')
  await asAgy(agy, 'conv-hook', 'register', { role: 'xiaoyu' })
  await asAgy(agy, 'conv-other', 'register', { role: 'other-agy' })

  // Backdate lease to verify zero-wait deliver=1 renews it even when inbox is empty.
  const db = new Database(dbPath)
  const expiredIso = new Date(Date.now() - 10 * 60_000).toISOString()
  db.query(`UPDATE sessions SET last_seen_at = ? WHERE client_session_id = 'conv-hook'`).run(expiredIso)
  db.close()

  const emptyPeek = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-hook&deliver=1`)).json()
  expect(emptyPeek).toEqual({ status: 'empty', generation: 1, delivery: null, polling: false })
  expect((await call(claude, 'list_sessions')).map((s: any) => s.alias)).toContain('xiaoyu')

  // Send two messages to xiaoyu and one to other-agy.
  const m1 = (await call(claude, 'send', { to: 'xiaoyu', message: 'first' })).message_id
  const m2 = (await call(claude, 'send', { to: 'xiaoyu', message: 'second' })).message_id
  const mOther = (await call(claude, 'send', { to: 'other-agy', message: 'not yours' })).message_id

  // Peek returns m1 & m2 without marking them read.
  const peek1 = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-hook&deliver=1`)).json()
  expect(peek1.status).toBe('unread')
  expect(peek1.generation).toBe(1)
  expect(peek1.delivery.messages.map((m: any) => [m.id, m.content])).toEqual([
    [m1, 'first'],
    [m2, 'second'],
  ])

  // Before ack arrives, a third message m3 lands in xiaoyu's inbox.
  const m3 = (await call(claude, 'send', { to: 'xiaoyu', message: 'arrived after peek' })).message_id

  // Empty ack is valid and marks zero rows.
  const emptyAck = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'conv-hook',
    generation: 1,
    message_ids: [],
  })
  expect(emptyAck.status).toBe(200)
  expect(await emptyAck.json()).toEqual({ acked_count: 0 })

  // Ack [m1, m2, mOther] (including a foreign message ID and duplicate m1):
  // only m1 & m2 are marked read; m3 and other-agy's mOther remain unread!
  const ackResp = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'conv-hook',
    generation: 1,
    message_ids: [m1, m2, m1, mOther],
  })
  expect(ackResp.status).toBe(200)
  expect(await ackResp.json()).toEqual({ acked_count: 2 })

  // Retrying the exact same ack is idempotent and reports 0 newly acked rows.
  const retryAck = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'conv-hook',
    generation: 1,
    message_ids: [m1, m2],
  })
  expect(retryAck.status).toBe(200)
  expect(await retryAck.json()).toEqual({ acked_count: 0 })

  // Only m3 remains unread for xiaoyu; mOther remains unread for other-agy.
  const peekAfterAck = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-hook&deliver=1`)).json()
  expect(peekAfterAck.delivery.messages.map((m: any) => m.id)).toEqual([m3])

  const peekOther = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-other&deliver=1`)).json()
  expect(peekOther.delivery.messages.map((m: any) => m.id)).toEqual([mOther])

  // Unregister & re-register bumps xiaoyu to generation 2; a late generation-1 ack for m3 is rejected with 409!
  await asAgy(agy, 'conv-hook', 'unregister')
  await asAgy(agy, 'conv-hook', 'register', { role: 'xiaoyu' })

  const staleAck = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'conv-hook',
    generation: 1,
    message_ids: [m3],
  })
  expect(staleAck.status).toBe(409)
  expect(await staleAck.json()).toEqual({
    code: 'stale_generation',
    error: 'generation mismatch: current generation is 2',
    current_generation: 2,
  })

  // m3 is still safely unread until generation 2 acknowledges it.
  const validAckGen2 = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'conv-hook',
    generation: 2,
    message_ids: [m3],
  })
  expect(validAckGen2.status).toBe(200)
  expect(await validAckGen2.json()).toEqual({ acked_count: 1 })

  const finalPeek = await (await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=conv-hook&deliver=1`)).json()
  expect(finalPeek).toEqual({ status: 'empty', generation: 2, delivery: null, polling: false })

  await agy.close()
  await claude.close()
})

test('HTTP /register refuses antigravity, while deliver=1 and /messages/ack enforce antigravity-only, strict validation, and large ID batches', async () => {
  // HTTP POST /register does not serve antigravity (MCP _meta is the only registration path)
  const httpReg = await postJson('/register', {
    alias: 'http-agy',
    client_kind: 'antigravity',
    client_session_id: 'conv-http',
    cwd: '/workspace',
  })
  expect(httpReg.status).toBe(400)
  expect(await httpReg.json()).toEqual({
    error: 'client_kind must be one of: claude_code, codex, external',
  })

  // Unknown session -> no-session on deliver=1, 404 on /messages/ack
  const noSession = await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=missing&deliver=1`)
  expect(noSession.status).toBe(200)
  expect(await noSession.json()).toEqual({ status: 'no-session' })

  const ackMissing = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'missing',
    generation: 1,
    message_ids: [],
  })
  expect(ackMissing.status).toBe(404)
  expect(await ackMissing.json()).toEqual({ error: 'session not found' })

  // Bad deliver values, wrong client_kind, or owner credentials on deliver=1 -> 400
  expect((await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=x&deliver=0`)).status).toBe(400)
  expect((await fetch(`${BASE}/poll?client_kind=codex&client_session_id=x&deliver=1`)).status).toBe(400)
  expect((await fetch(`${BASE}/poll?cc_session_id=x&deliver=1`)).status).toBe(400)
  expect((await fetch(`${BASE}/poll?client_kind=antigravity&client_session_id=x&deliver=1&owner_token=t&generation=1`)).status).toBe(400)

  // Large message_ids list (>1000 items) is chunked cleanly within a single transaction
  const agy = await makeClient('antigravity-client')
  const claude = await claudePeer('ayu')
  await asAgy(agy, 'conv-chunk', 'register', { role: 'xiaoyu-chunk' })
  const realId = (await call(claude, 'send', { to: 'xiaoyu-chunk', message: 'needle' })).message_id
  const paddedIds = Array.from({ length: 1200 }, (_, i) => `nonexistent-id-${i}`).concat(realId)
  const chunkAck = await postJson('/messages/ack', {
    client_kind: 'antigravity',
    client_session_id: 'conv-chunk',
    generation: 1,
    message_ids: paddedIds,
  })
  expect(chunkAck.status).toBe(200)
  expect(await chunkAck.json()).toEqual({ acked_count: 1 })
  await agy.close()
  await claude.close()

  // Validation errors on /messages/ack -> 400, non-POST -> 405
  expect((await fetch(`${BASE}/messages/ack`)).status).toBe(405)
  for (const badBody of [
    { client_kind: 'codex', client_session_id: 'x', generation: 1, message_ids: [] },
    { client_kind: 'antigravity', client_session_id: '', generation: 1, message_ids: [] },
    { client_kind: 'antigravity', client_session_id: 'x', generation: 0, message_ids: [] },
    { client_kind: 'antigravity', client_session_id: 'x', generation: 1, owner_token: 't', message_ids: [] },
    { client_kind: 'antigravity', client_session_id: 'x', generation: 1 },
    { client_kind: 'antigravity', client_session_id: 'x', generation: 1, message_ids: 'not-an-array' },
    { client_kind: 'antigravity', client_session_id: 'x', generation: 1, message_ids: ['ok', ''] },
    { client_kind: 'antigravity', client_session_id: 'x', generation: 1, message_ids: [123] },
  ]) {
    const resp = await postJson('/messages/ack', badBody)
    expect(resp.status).toBe(400)
  }
})
