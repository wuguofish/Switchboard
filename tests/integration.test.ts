import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { inboxDeliveryText, parseInboxDeliveryLine, UNVERIFIED_SENDER_NOTICE } from '../inbox-delivery'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer } from '../server'
import type { ServerHandle } from '../server'
import { canReadProcessStart, processStart } from '../proc-start'

let handle: ServerHandle
let sessionsDir: string
const TEST_PORT = 19876
const TEST_URL = `http://127.0.0.1:${TEST_PORT}/mcp`

/** Simulate Claude Code's ~/.claude/sessions/<pid>.json for one session. */
/** A sessions-directory record as Claude Code writes it, start time included when the process runs. */
function nameSession(pid: number, sessionId: string, name: string): void {
  const procStart = processStart(pid) ?? undefined
  writeFileSync(join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId, name, peerProtocol: 1, procStart }))
}

beforeEach(async () => {
  sessionsDir = mkdtempSync(join(tmpdir(), 'sb-sessions-'))
  handle = await startServer({
    port: TEST_PORT,
    dbPath: ':memory:',
    ownerLeaseTtlMs: 50,
    sessionsDir,
  })
})

afterEach(async () => {
  await handle.stop()
})

async function makeClient(name: string): Promise<Client & { close(): Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(new URL(TEST_URL))
  const client = new Client({ name, version: '0.1.0' }, { capabilities: {} })
  await client.connect(transport)
  // Override close() to send DELETE so server's transport.onclose fires
  const origClose = client.close.bind(client)
  ;(client as any).close = async () => {
    await transport.terminateSession?.().catch(() => {})
    await origClose()
  }
  return client as Client & { close(): Promise<void> }
}

test('a Claude Code inbox socket receives the tagged mail without a delivery preamble', async () => {
  await handle.stop()
  const claudeHome = mkdtempSync(join(tmpdir(), 'sb-cc-'))
  const socketDir = join(claudeHome, 'sessions')
  mkdirSync(socketDir)
  const socketPath = join(claudeHome, 'inbox.sock')
  writeFileSync(join(socketDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: 'cc-socket', name: 'socket-peer', peerProtocol: 1, messagingSocketPath: socketPath,
  }))
  let received = ''
  const listener = Bun.listen({ unix: socketPath, socket: { data(_socket, chunk) { received += chunk.toString() } } })
  const previous = process.env.SWITCHBOARD_CLAUDE_DIR
  process.env.SWITCHBOARD_CLAUDE_DIR = claudeHome
  try {
    handle = await startServer({ port: TEST_PORT, dbPath: ':memory:', sessionsDir: socketDir, deliverContentOverSocket: true })
    const recipient = await makeClient('socket-peer')
    const sender = await makeClient('socket-sender')
    await recipient.callTool({ name: 'register', arguments: { cc_session_id: 'cc-socket' } })
    await sender.callTool({ name: 'register', arguments: { role: 'socket-sender' } })
    await sender.callTool({ name: 'send', arguments: { to: 'socket-peer', message: 'hello' } })
    for (let i = 0; i < 50 && !received.endsWith('\n'); i++) await Bun.sleep(10)
    expect(JSON.parse(received).message.content).toMatch(/^<switchboard from="socket-sender" kind="claude_code" at="[^"]+">\nhello\n<\/switchboard>$/)
    await sender.close()
    await recipient.close()
  } finally {
    listener.stop()
    if (previous === undefined) delete process.env.SWITCHBOARD_CLAUDE_DIR
    else process.env.SWITCHBOARD_CLAUDE_DIR = previous
  }
})

test('register returns session_id and anonymous flag', async () => {
  const client = await makeClient('test-client-1')
  const result = await client.callTool({
    name: 'register',
    arguments: {}
  })
  const parsed = JSON.parse((result.content as any[])[0].text)
  expect(typeof parsed.session_id).toBe('string')
  expect(parsed.anonymous).toBe(true)
  expect(parsed.alias).toBeNull()
  expect(parsed.hint).toContain('set_alias')
  await client.close()
})

test('register with role returns non-anonymous session', async () => {
  const client = await makeClient('test-client-2')
  const result = await client.callTool({
    name: 'register',
    arguments: { role: 'alpha' }
  })
  const parsed = JSON.parse((result.content as any[])[0].text)
  expect(parsed.alias).toBe('alpha')
  expect(parsed.anonymous).toBe(false)
  expect(parsed.hint).toBeUndefined()
  await client.close()
})

test('set_alias renames session', async () => {
  const client = await makeClient('test-client-3')
  await client.callTool({ name: 'register', arguments: {} })
  const result = await client.callTool({
    name: 'set_alias',
    arguments: { alias: 'beta' }
  })
  const parsed = JSON.parse((result.content as any[])[0].text)
  expect(parsed.new_alias).toBe('beta')
  expect(parsed.old_alias).toBeNull()
  await client.close()
})

test('send 1-to-1: recipient gets message on read_messages', async () => {
  const sender = await makeClient('send-sender')
  const recipient = await makeClient('send-recipient')
  await sender.callTool({ name: 'register', arguments: { role: 'sendA' } })
  await recipient.callTool({ name: 'register', arguments: { role: 'sendB' } })

  const sendResult = await sender.callTool({
    name: 'send',
    arguments: { to: 'sendB', message: 'hello B' },
  })
  const sendParsed = JSON.parse((sendResult.content as any[])[0].text)
  expect(typeof sendParsed.message_id).toBe('string')
  // A successful MCP push is now sufficient for delivered_notification,
  // even when this legacy anonymous identity has no poller lease.
  expect(sendParsed.delivered_notification).toBe(true)

  const readResult = await recipient.callTool({ name: 'read_messages', arguments: {} })
  const readParsed = JSON.parse((readResult.content as any[])[0].text)
  expect(readParsed.messages).toHaveLength(1)
  expect(readParsed.messages[0].content).toBe('hello B')
  expect(readParsed.messages[0].sender_alias).toBe('sendA')

  await sender.close()
  await recipient.close()
})

test('send to unknown target throws', async () => {
  const client = await makeClient('unknown-send')
  await client.callTool({ name: 'register', arguments: { role: 'unk' } })
  await expect(
    client.callTool({ name: 'send', arguments: { to: 'ghost', message: 'x' } })
  ).rejects.toThrow()
  await client.close()
})

test('broadcast fans out to all other sessions', async () => {
  const sender = await makeClient('bcast-sender')
  const r1 = await makeClient('bcast-r1')
  const r2 = await makeClient('bcast-r2')
  await sender.callTool({ name: 'register', arguments: { role: 'bsrc' } })
  await r1.callTool({ name: 'register', arguments: { role: 'br1' } })
  await r2.callTool({ name: 'register', arguments: { role: 'br2' } })

  const bResult = await sender.callTool({
    name: 'broadcast',
    arguments: { message: 'everybody' },
  })
  const bParsed = JSON.parse((bResult.content as any[])[0].text)
  expect(bParsed.recipient_count).toBe(2)

  const r1Read = JSON.parse((
    (await r1.callTool({ name: 'read_messages', arguments: {} })).content as any[]
  )[0].text)
  expect(r1Read.messages).toHaveLength(1)
  expect(r1Read.messages[0].is_broadcast).toBe(true)

  await sender.close()
  await r1.close()
  await r2.close()
})

test('broadcast tool advertises all, same_kind, and same_cwd scopes with all as default', async () => {
  const client = await makeClient('bcast-schema')
  const tools = await client.listTools()
  const broadcast = tools.tools.find((tool) => tool.name === 'broadcast')
  const scope = (broadcast?.inputSchema.properties as any)?.scope

  expect(scope.enum).toEqual(['all', 'same_kind', 'same_cwd'])
  expect(scope.default).toBe('all')

  await client.close()
})

for (const testCase of [
  {
    scope: 'all',
    queuedKind: 'external',
    queuedCwd: '/workspace/other',
    onlineCodexDelivered: true,
    recipientCount: 3,
    notifiedCount: 1,
  },
  {
    scope: 'same_kind',
    queuedKind: 'claude_code',
    queuedCwd: '/workspace/other',
    onlineCodexDelivered: false,
    recipientCount: 1,
    notifiedCount: 0,
  },
  {
    scope: 'same_cwd',
    queuedKind: 'external',
    queuedCwd: '/workspace/shared',
    onlineCodexDelivered: true,
    recipientCount: 3,
    notifiedCount: 1,
  },
] as const) {
  test(`broadcast scope=${testCase.scope} filters recipients and queues offline codex like any other peer`, async () => {
    const senderIdentity = `scope-sender-${testCase.scope}`
    await postJson(REGISTER_URL, {
      alias: `scope-sender-${testCase.scope}`,
      client_kind: 'claude_code',
      client_session_id: senderIdentity,
      cwd: '/workspace/shared',
    })
    const sender = await makeClient(`scope-sender-mcp-${testCase.scope}`)
    await sender.callTool({
      name: 'register',
      arguments: {
        role: `scope-sender-${testCase.scope}`,
        cc_session_id: senderIdentity,
      },
    })

    const onlineCodexId = `online-codex-${testCase.scope}`
    const offlineCodexId = `offline-codex-${testCase.scope}`
    await postJson(REGISTER_URL, {
      alias: onlineCodexId,
      client_kind: 'codex',
      client_session_id: onlineCodexId,
      cwd: '/workspace/shared',
    })
    await postJson(REGISTER_URL, {
      alias: offlineCodexId,
      client_kind: 'codex',
      client_session_id: offlineCodexId,
      cwd: '/workspace/shared',
    })
    await postJson(REGISTER_URL, {
      alias: `queued-${testCase.scope}`,
      client_kind: testCase.queuedKind,
      client_session_id: `queued-${testCase.scope}`,
      cwd: testCase.queuedCwd,
    })

    const onlinePoll = fetch(
      `${POLL_URL}?client_kind=codex&client_session_id=${onlineCodexId}&timeout_s=1`,
    )
    await new Promise((resolve) => setTimeout(resolve, 80))

    const result = JSON.parse(((await sender.callTool({
      name: 'broadcast',
      arguments: {
        message: `scope ${testCase.scope}`,
        scope: testCase.scope,
      },
    })).content as any[])[0].text)
    expect(result.recipient_count).toBe(testCase.recipientCount)
    expect(result.notified_count).toBe(testCase.notifiedCount)

    const onlinePollBody = await (await onlinePoll).json()
    expect(onlinePollBody.status).toBe(
      testCase.onlineCodexDelivered ? 'unread' : 'timeout',
    )

    // An offline codex peer in scope gets a mailbox row like any other kind
    // and reads it when it polls later.
    const offlinePoll = await fetch(
      `${POLL_URL}?client_kind=codex&client_session_id=${offlineCodexId}&timeout_s=1`,
    )
    expect((await offlinePoll.json()).status).toBe(
      testCase.onlineCodexDelivered ? 'unread' : 'timeout',
    )

    // Claude Code and external peers keep the existing durable-mailbox
    // behavior: they were offline at send time but can read the queued row
    // when they poll later.
    const queuedPoll = await fetch(
      `${POLL_URL}?client_kind=${testCase.queuedKind}` +
      `&client_session_id=queued-${testCase.scope}&timeout_s=1`,
    )
    expect((await queuedPoll.json()).status).toBe('unread')

    await sender.close()
  })
}

test('broadcast scope=same_cwd does not match any recipient when sender cwd is NULL', async () => {
  const sender = await makeClient('null-cwd-sender')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'null-cwd-sender', cc_session_id: 'null-cwd-sender' },
  })
  await postJson(REGISTER_URL, {
    alias: 'non-null-cwd-recipient',
    client_kind: 'external',
    client_session_id: 'non-null-cwd-recipient',
    cwd: '/workspace/shared',
  })

  const result = JSON.parse(((await sender.callTool({
    name: 'broadcast',
    arguments: { message: 'NULL cwd never matches', scope: 'same_cwd' },
  })).content as any[])[0].text)
  expect(result.recipient_count).toBe(0)
  expect(result.notified_count).toBe(0)

  await sender.close()
})

test('broadcast scope=same_cwd excludes a NULL recipient cwd when sender cwd is non-NULL', async () => {
  await postJson(REGISTER_URL, {
    alias: 'non-null-cwd-sender',
    client_kind: 'claude_code',
    client_session_id: 'non-null-cwd-sender',
    cwd: '/workspace/shared',
  })
  const sender = await makeClient('non-null-cwd-sender-mcp')
  await sender.callTool({
    name: 'register',
    arguments: {
      role: 'non-null-cwd-sender',
      cc_session_id: 'non-null-cwd-sender',
    },
  })
  await postJson(REGISTER_URL, {
    alias: 'null-cwd-recipient',
    client_kind: 'external',
    client_session_id: 'null-cwd-recipient',
    cwd: null,
  })
  await postJson(REGISTER_URL, {
    alias: 'matching-cwd-recipient',
    client_kind: 'external',
    client_session_id: 'matching-cwd-recipient',
    cwd: '/workspace/shared',
  })

  const result = JSON.parse(((await sender.callTool({
    name: 'broadcast',
    arguments: { message: 'NULL recipient cwd never matches', scope: 'same_cwd' },
  })).content as any[])[0].text)
  expect(result.recipient_count).toBe(1)
  expect(result.notified_count).toBe(0)

  await sender.close()
})

test('broadcast rejects a scope outside the advertised enum', async () => {
  const sender = await makeClient('invalid-scope-sender')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'invalid-scope-sender' },
  })

  await expect(sender.callTool({
    name: 'broadcast',
    arguments: { message: 'invalid scope', scope: 'nearby' },
  })).rejects.toThrow(/scope must be one of/)

  await sender.close()
})

test('read_messages marks as read (second call returns empty)', async () => {
  const a = await makeClient('read-a')
  const b = await makeClient('read-b')
  await a.callTool({ name: 'register', arguments: { role: 'ra' } })
  await b.callTool({ name: 'register', arguments: { role: 'rb' } })
  await a.callTool({ name: 'send', arguments: { to: 'rb', message: 'once' } })

  const first = JSON.parse(((await b.callTool({ name: 'read_messages', arguments: {} })).content as any[])[0].text)
  expect(first.messages).toHaveLength(1)

  const second = JSON.parse(((await b.callTool({ name: 'read_messages', arguments: {} })).content as any[])[0].text)
  expect(second.messages).toHaveLength(0)

  await a.close()
  await b.close()
})

test('a named Claude Code session gets its session name as alias, whatever role it passed', async () => {
  nameSession(process.pid, 'cc-named', '戰情看板阿宇')
  const c = await makeClient('named')
  const reg = JSON.parse(((await c.callTool({
    name: 'register', arguments: { role: 'placeholder', cc_session_id: 'cc-named' },
  })).content as any[])[0].text)
  expect(reg.alias).toBe('戰情看板阿宇')
  await c.close()
})

test('an unnamed session keeps its placeholder role until a name appears, then follows it', async () => {
  nameSession(process.pid, 'cc-unnamed', 'cc-unnam')  // 8-char id prefix = no name yet
  const c = await makeClient('unnamed')
  const reg = JSON.parse(((await c.callTool({
    name: 'register', arguments: { role: 'scratch', cc_session_id: 'cc-unnamed' },
  })).content as any[])[0].text)
  expect(reg.alias).toBe('scratch')

  nameSession(process.pid, 'cc-unnamed', 'RCTX阿宇')  // the user ran /rename
  // No waiting: the next use of Switchboard re-reads the names.
  const list = JSON.parse(((await c.callTool({ name: 'list_sessions', arguments: {} })).content as any[])[0].text)
  expect(list.map((s: any) => s.alias)).toContain('RCTX阿宇')
  expect(list.map((s: any) => s.alias)).not.toContain('scratch')
  await c.close()
})

test('set_alias is refused on a named Claude Code session and points at /rename', async () => {
  nameSession(process.pid, 'cc-fixed', 'LINE總機')
  const c = await makeClient('fixed')
  await c.callTool({ name: 'register', arguments: { cc_session_id: 'cc-fixed' } })
  await expect(c.callTool({ name: 'set_alias', arguments: { alias: 'something-else' } }))
    .rejects.toThrow(/\/rename/)
  await c.close()
})

test('a row keeps its name when the only record for its session belongs to a process that is gone', async () => {
  const c = await makeClient('kept')
  await c.callTool({ name: 'register', arguments: { role: 'kept-name', cc_session_id: 'cc-gone' } })
  nameSession(999_999, 'cc-gone', '幽靈阿宇')
  const list = JSON.parse(((await c.callTool({ name: 'list_sessions', arguments: {} })).content as any[])[0].text)
  expect(list.map((s: any) => s.alias)).toContain('kept-name')
  expect(list.map((s: any) => s.alias)).not.toContain('幽靈阿宇')
  await c.close()
})

test('a session follows the record of its running process, whichever order the old one is listed in', async () => {
  for (const stalePid of [1, 999_999]) {  // sorts before and after this process in the directory
    writeFileSync(join(sessionsDir, `${stalePid}.json`), JSON.stringify({
      pid: stalePid, sessionId: 'cc-twice', name: '舊名字阿宇', peerProtocol: 1, procStart: '1',
    }))
  }
  nameSession(process.pid, 'cc-twice', '新名字阿宇')
  const c = await makeClient('twice')
  const reg = JSON.parse(((await c.callTool({ name: 'register', arguments: { cc_session_id: 'cc-twice' } })).content as any[])[0].text)
  expect(reg.alias).toBe('新名字阿宇')
  await c.close()
})

test.if(canReadProcessStart())('a record without a start time does not let a connection act as the session', async () => {
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: 'cc-nostart', name: '沒有啟動時間阿宇', peerProtocol: 1,
  }))
  const first = await makeClient('first')
  await first.callTool({ name: 'register', arguments: { cc_session_id: 'cc-nostart' } })
  await first.close()

  const later = await makeClient('later')
  await expect(later.callTool({ name: 'read_messages', arguments: {} })).rejects.toThrow()
  await later.close()
})

test('a released row comes back under its session name while the process lives', async () => {
  nameSession(process.pid, 'cc-revive', '戰情看板阿宇')
  const c = await makeClient('revive')
  await c.callTool({ name: 'register', arguments: { cc_session_id: 'cc-revive' } })
  await c.callTool({ name: 'unregister', arguments: {} })  // what a daemon restart does to every row
  await c.close()

  const other = await makeClient('other')
  const list = JSON.parse(((await other.callTool({ name: 'list_sessions', arguments: {} })).content as any[])[0].text)
  const revived = list.find((s: any) => s.alias === '戰情看板阿宇')
  expect(revived?.online).toBe(true)
  await other.close()
})

test('a released row whose process is gone stays released', async () => {
  nameSession(999_999, 'cc-dead', '幽靈阿宇')
  const c = await makeClient('dead')
  await c.callTool({ name: 'register', arguments: { cc_session_id: 'cc-dead' } })
  await c.callTool({ name: 'unregister', arguments: {} })
  const list = JSON.parse(((await c.callTool({ name: 'list_sessions', arguments: {} })).content as any[])[0].text)
  expect(list.map((s: any) => s.alias)).not.toContain('幽靈阿宇')
  await c.close()
})

test('a later connection from the same process is bound to its row without register', async () => {
  nameSession(process.pid, 'cc-auto', 'AutoBound阿宇')
  const first = await makeClient('first')
  await first.callTool({ name: 'register', arguments: { cc_session_id: 'cc-auto' } })
  await first.close()

  const peer = await makeClient('peer')
  await peer.callTool({ name: 'register', arguments: { role: 'peer-row', cc_session_id: 'cc-peer' } })

  const later = await makeClient('later')  // same process, never calls register
  const sent = JSON.parse(((await later.callTool({
    name: 'send', arguments: { to: 'peer-row', message: 'hello from an unregistered connection' },
  })).content as any[])[0].text)
  expect(sent.message_id).toBeString()
  const inbox = JSON.parse(((await peer.callTool({ name: 'read_messages', arguments: {} })).content as any[])[0].text)
  expect(inbox.messages.map((m: any) => m.sender_alias)).toEqual(['AutoBound阿宇'])

  await later.close()
  await peer.close()
})

test.if(canReadProcessStart())('a record left by an earlier process with this pid does not name the caller', async () => {
  // The registry file says pid = this process, but with another start time:
  // it belongs to a session that ran under this pid before, not to the caller.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: 'cc-earlier', name: '前一輪阿宇', peerProtocol: 1, procStart: '1',
  }))
  const first = await makeClient('first')
  await first.callTool({ name: 'register', arguments: { cc_session_id: 'cc-earlier' } })
  await first.close()

  const peer = await makeClient('peer')
  await peer.callTool({ name: 'register', arguments: { role: 'peer-row', cc_session_id: 'cc-peer' } })

  const later = await makeClient('later')
  await expect(later.callTool({ name: 'send', arguments: { to: 'peer-row', message: 'who am I' } })).rejects.toThrow()
  const inbox = JSON.parse(((await peer.callTool({ name: 'read_messages', arguments: {} })).content as any[])[0].text)
  expect(inbox.messages).toEqual([])

  await later.close()
  await peer.close()
})

test('register without cc_session_id from a Claude Code process still finds its row', async () => {
  nameSession(process.pid, 'cc-implicit', 'Implicit阿宇')
  const c = await makeClient('implicit')
  const reg = JSON.parse(((await c.callTool({ name: 'register', arguments: {} })).content as any[])[0].text)
  expect(reg.alias).toBe('Implicit阿宇')
  await c.close()
})

test('a process that never registered is not bound to anything', async () => {
  const c = await makeClient('stranger')
  await expect(c.callTool({ name: 'send', arguments: { to: 'nobody', message: 'x' } })).rejects.toThrow(/not registered/)
  await c.close()
})

test('a name already held by another active session is not stolen', async () => {
  const holder = await makeClient('holder')
  await holder.callTool({ name: 'register', arguments: { role: 'RCTX阿宇', cc_session_id: 'cc-holder' } })
  nameSession(104, 'cc-late', 'RCTX阿宇')
  const late = await makeClient('late')
  const reg = JSON.parse(((await late.callTool({
    name: 'register', arguments: { role: 'late-placeholder', cc_session_id: 'cc-late' },
  })).content as any[])[0].text)
  expect(reg.alias).toBe('late-placeholder')
  await holder.close()
  await late.close()
})

test('list_sessions includes all registered with online flag', async () => {
  const a = await makeClient('ls-a')
  const b = await makeClient('ls-b')
  await a.callTool({ name: 'register', arguments: { role: 'lsA' } })
  await b.callTool({ name: 'register', arguments: { role: 'lsB' } })

  const listResult = JSON.parse(((await a.callTool({ name: 'list_sessions', arguments: {} })).content as any[])[0].text)
  const aliases = listResult.map((s: any) => s.alias).filter(Boolean)
  expect(aliases).toContain('lsA')
  expect(aliases).toContain('lsB')
  const lsA = listResult.find((s: any) => s.alias === 'lsA')
  expect(lsA.online).toBe(true)

  await a.close()
  await b.close()
})

test('recall deletes unread message', async () => {
  const sender = await makeClient('rc-sender')
  const recipient = await makeClient('rc-recip')
  await sender.callTool({ name: 'register', arguments: { role: 'rcs' } })
  await recipient.callTool({ name: 'register', arguments: { role: 'rcr' } })

  const sendResult = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'rcr', message: 'oops' },
  })).content as any[])[0].text)

  const recallResult = JSON.parse(((await sender.callTool({
    name: 'recall',
    arguments: { message_id: sendResult.message_id },
  })).content as any[])[0].text)
  expect(recallResult.recalled_count).toBe(1)

  const readResult = JSON.parse(((await recipient.callTool({
    name: 'read_messages', arguments: {},
  })).content as any[])[0].text)
  expect(readResult.messages).toHaveLength(0)

  await sender.close()
  await recipient.close()
})

test('recall by non-sender throws', async () => {
  const sender = await makeClient('rc2-sender')
  const recipient = await makeClient('rc2-recip')
  await sender.callTool({ name: 'register', arguments: { role: 'rc2s' } })
  await recipient.callTool({ name: 'register', arguments: { role: 'rc2r' } })

  const sendResult = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'rc2r', message: 'you cannot recall this' },
  })).content as any[])[0].text)

  await expect(recipient.callTool({
    name: 'recall',
    arguments: { message_id: sendResult.message_id },
  })).rejects.toThrow()

  await sender.close()
  await recipient.close()
})

test('register(role, cc_session_id) returns same session on second call with same cc_session_id', async () => {
  const c1 = await makeClient('cc-idem-1')
  const first = JSON.parse(((await c1.callTool({
    name: 'register',
    arguments: { role: 'cc-role', cc_session_id: 'cc-abc' },
  })).content as any[])[0].text)
  expect(first.alias).toBe('cc-role')
  expect(first.anonymous).toBe(false)
  await c1.close()

  const c2 = await makeClient('cc-idem-2')
  const second = JSON.parse(((await c2.callTool({
    name: 'register',
    arguments: { role: 'cc-role', cc_session_id: 'cc-abc' },
  })).content as any[])[0].text)
  expect(second.session_id).toBe(first.session_id)
  expect(second.alias).toBe('cc-role')
  await c2.close()
})

test('register(role1, cc_a) then register(role2, cc_a) renames the row (same session_id)', async () => {
  const c1 = await makeClient('rename-1')
  const first = JSON.parse(((await c1.callTool({
    name: 'register',
    arguments: { role: 'old-name', cc_session_id: 'cc-rn' },
  })).content as any[])[0].text)
  await c1.close()

  const c2 = await makeClient('rename-2')
  const second = JSON.parse(((await c2.callTool({
    name: 'register',
    arguments: { role: 'new-name', cc_session_id: 'cc-rn' },
  })).content as any[])[0].text)
  expect(second.session_id).toBe(first.session_id)
  expect(second.alias).toBe('new-name')
  await c2.close()
})

test('register with role conflict on different cc_session_id throws collision', async () => {
  const c1 = await makeClient('conflict-1')
  await c1.callTool({
    name: 'register',
    arguments: { role: 'taken-role', cc_session_id: 'cc-owner' },
  })
  // Note: we keep c1 connected so the row stays active

  const c2 = await makeClient('conflict-2')
  await expect(
    c2.callTool({
      name: 'register',
      arguments: { role: 'taken-role', cc_session_id: 'cc-other' },
    }),
  ).rejects.toThrow()

  await c1.close()
  await c2.close()
})

test('register without cc_session_id still creates a new session each time (Phase 1 fallback)', async () => {
  const c1 = await makeClient('fallback-1')
  const r1 = JSON.parse(((await c1.callTool({
    name: 'register',
    arguments: { role: 'fallback-role-unique-1' },
  })).content as any[])[0].text)
  await c1.close()

  const c2 = await makeClient('fallback-2')
  const r2 = JSON.parse(((await c2.callTool({
    name: 'register',
    arguments: { role: 'fallback-role-unique-2' },
  })).content as any[])[0].text)
  expect(r1.session_id).not.toBe(r2.session_id)
  await c2.close()
})

test('register(client_kind, client_session_id) claims an active peer without bumping generation', async () => {
  const peerResp = await postJson(REGISTER_URL, {
    alias: 'claim-codex-peer',
    client_kind: 'codex',
    client_session_id: 'claim-codex-session',
    cwd: '/workspace/codex',
  })
  expect(peerResp.status).toBe(200)
  const peer = await peerResp.json()
  expect(peer.generation).toBe(1)

  const claimant = await makeClient('claim-codex-mcp')
  const claimed = JSON.parse(((await claimant.callTool({
    name: 'register',
    arguments: {
      client_kind: 'codex',
      client_session_id: 'claim-codex-session',
    },
  })).content as any[])[0].text)
  expect(claimed).toMatchObject({
    session_id: peer.session_id,
    alias: 'claim-codex-peer',
    anonymous: false,
  })

  const readResp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'claim-codex-session',
    generation: peer.generation,
  })
  expect(readResp.status).toBe(200)

  await claimant.close()
})

test('claimed peer sends with peer alias and receives through the claimed MCP transport', async () => {
  await postJson(REGISTER_URL, {
    alias: 'claimed-recipient-peer',
    client_kind: 'codex',
    client_session_id: 'claimed-recipient-session',
    cwd: '/workspace/codex',
  })

  const claimedRecipient = await makeClient('claimed-recipient-mcp')
  await claimedRecipient.callTool({
    name: 'register',
    arguments: {
      client_kind: 'codex',
      client_session_id: 'claimed-recipient-session',
    },
  })
  const sender = await makeClient('claimed-sender-mcp')
  await sender.callTool({ name: 'register', arguments: { role: 'claimed-sender' } })

  const sendToClaimed = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'claimed-recipient-peer', message: 'hello claimed peer' },
  })).content as any[])[0].text)
  expect(sendToClaimed.delivered_notification).toBe(true)

  const readClaimed = JSON.parse(((await claimedRecipient.callTool({
    name: 'read_messages',
    arguments: {},
  })).content as any[])[0].text)
  expect(readClaimed.messages).toHaveLength(1)
  expect(readClaimed.messages[0].content).toBe('hello claimed peer')
  expect(readClaimed.messages[0].sender_alias).toBe('claimed-sender')

  const claimedSend = await claimedRecipient.callTool({
    name: 'send',
    arguments: { to: 'claimed-sender', message: 'from peer alias' },
  })
  expect(JSON.parse((claimedSend.content as any[])[0].text).delivered_notification).toBe(true)
  const senderRead = JSON.parse(((await sender.callTool({
    name: 'read_messages',
    arguments: {},
  })).content as any[])[0].text)
  expect(senderRead.messages[0].sender_alias).toBe('claimed-recipient-peer')

  await sender.close()
  await claimedRecipient.close()
})

test('closing or unregistering a claimed peer MCP transport keeps the plugin-owned peer row active', async () => {
  const peer = await (await postJson(REGISTER_URL, {
    alias: 'claim-lifecycle-peer',
    client_kind: 'external',
    client_session_id: 'claim-lifecycle-session',
    cwd: '/workspace/codex',
  })).json()

  const closer = await makeClient('claim-lifecycle-close')
  await closer.callTool({
    name: 'register',
    arguments: {
      client_kind: 'external',
      client_session_id: 'claim-lifecycle-session',
    },
  })
  await closer.close()
  await new Promise((r) => setTimeout(r, 50))

  const stillReadable = await postJson(MESSAGE_READ_URL, {
    client_kind: 'external',
    client_session_id: 'claim-lifecycle-session',
    generation: peer.generation,
  })
  expect(stillReadable.status).toBe(200)

  const unregistering = await makeClient('claim-lifecycle-unregister')
  await unregistering.callTool({
    name: 'register',
    arguments: {
      client_kind: 'external',
      client_session_id: 'claim-lifecycle-session',
    },
  })
  const unregistered = JSON.parse(((await unregistering.callTool({
    name: 'unregister',
    arguments: {},
  })).content as any[])[0].text)
  expect(unregistered).toEqual({ status: 'unbound', released_alias: null })

  const releaseResp = await postJson(UNREGISTER_URL, {
    client_kind: 'external',
    client_session_id: 'claim-lifecycle-session',
    generation: peer.generation,
  })
  expect(releaseResp.status).toBe(200)
  expect(await releaseResp.json()).toEqual({ status: 'released' })
  await unregistering.close()
})

test('register(client_kind, client_session_id, role) rejects mismatched peer alias', async () => {
  await postJson(REGISTER_URL, {
    alias: 'claim-conflict-peer',
    client_kind: 'codex',
    client_session_id: 'claim-conflict-session',
    cwd: '/workspace/codex',
  })

  const claimant = await makeClient('claim-conflict-mcp')
  await expect(claimant.callTool({
    name: 'register',
    arguments: {
      role: 'different-alias',
      client_kind: 'codex',
      client_session_id: 'claim-conflict-session',
    },
  })).rejects.toThrow()
  await claimant.close()
})

// --- /poll long-polling endpoint ---

const POLL_URL = `http://127.0.0.1:${TEST_PORT}/poll`

test('/poll returns no-session when cc_session_id is unknown', async () => {
  const resp = await fetch(`${POLL_URL}?cc_session_id=cc-never-registered&timeout_s=1`)
  expect(resp.status).toBe(200)
  const body = await resp.json()
  expect(body.status).toBe('no-session')
})

test('/poll resolves client identity by client_kind namespace', async () => {
  await postJson(REGISTER_URL, {
    alias: 'poll-codex-shared',
    client_kind: 'codex',
    client_session_id: 'poll-shared-id',
    cwd: '/workspace/codex',
  })
  const claude = await makeClient('poll-claude-shared')
  await claude.callTool({
    name: 'register',
    arguments: { role: 'poll-claude-shared', cc_session_id: 'poll-shared-id' },
  })

  const codexPoll = fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=poll-shared-id&timeout_s=5`,
  )
  await new Promise((r) => setTimeout(r, 80))

  const sender = await makeClient('poll-kind-sender')
  await sender.callTool({ name: 'register', arguments: { role: 'poll-kind-sender' } })
  await sender.callTool({
    name: 'send',
    arguments: { to: 'poll-codex-shared', message: 'codex only' },
  })

  const body = await (await codexPoll).json()
  expect(body.status).toBe('unread')
  expect(body.alias).toBe('poll-codex-shared')

  await sender.close()
  await claude.close()
})

test('/poll validates canonical client identity parameters', async () => {
  const missingKind = await fetch(`${POLL_URL}?client_session_id=some-id&timeout_s=1`)
  expect(missingKind.status).toBe(400)
  expect(await missingKind.text()).toContain('client_kind')

  const invalidKind = await fetch(
    `${POLL_URL}?client_kind=other&client_session_id=some-id&timeout_s=1`,
  )
  expect(invalidKind.status).toBe(400)

  const ambiguous = await fetch(
    `${POLL_URL}?cc_session_id=some-id&client_kind=codex&client_session_id=some-id&timeout_s=1`,
  )
  expect(ambiguous.status).toBe(400)

  const missingGeneration = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=some-id&owner_token=owner&timeout_s=1`,
  )
  expect(missingGeneration.status).toBe(400)
  expect(await missingGeneration.json()).toEqual({
    error: 'owner_token and generation must be provided together',
  })
})

test('/poll returns unread immediately when messages are already waiting', async () => {
  const sender = await makeClient('poll-sender-imm')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'poll-snd-imm', cc_session_id: 'cc-poll-snd-imm' },
  })
  const recipient = await makeClient('poll-recip-imm')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'poll-rcp-imm', cc_session_id: 'cc-poll-rcp-imm' },
  })
  await sender.callTool({
    name: 'send',
    arguments: { to: 'poll-rcp-imm', message: 'already here' },
  })

  const resp = await fetch(`${POLL_URL}?cc_session_id=cc-poll-rcp-imm&timeout_s=5`)
  const body = await resp.json()
  expect(body.status).toBe('unread')
  expect(body.count).toBe(1)
  expect(body.alias).toBe('poll-rcp-imm')
  expect(body.message).toContain('SWITCHBOARD INBOX')
  expect(body.message).toContain('poll-rcp-imm')

  await sender.close()
  await recipient.close()
})

test('/poll long-poll resolves when a send arrives mid-wait', async () => {
  const recipient = await makeClient('poll-recip-late')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'poll-rcp-late', cc_session_id: 'cc-poll-rcp-late' },
  })

  const pollPromise = fetch(`${POLL_URL}?cc_session_id=cc-poll-rcp-late&timeout_s=5`)
  await new Promise((r) => setTimeout(r, 80))

  const sender = await makeClient('poll-sender-late')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'poll-snd-late', cc_session_id: 'cc-poll-snd-late' },
  })
  await sender.callTool({
    name: 'send',
    arguments: { to: 'poll-rcp-late', message: 'wake up' },
  })

  const resp = await pollPromise
  const body = await resp.json()
  expect(body.status).toBe('unread')
  expect(body.count).toBeGreaterThanOrEqual(1)

  await sender.close()
  await recipient.close()
})

test('/poll returns timeout when no message arrives within the window', async () => {
  const recipient = await makeClient('poll-recip-idle')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'poll-rcp-idle', cc_session_id: 'cc-poll-rcp-idle' },
  })
  const resp = await fetch(`${POLL_URL}?cc_session_id=cc-poll-rcp-idle&timeout_s=1`)
  const body = await resp.json()
  expect(body.status).toBe('timeout')
  await recipient.close()
})

test('send to a recipient currently long-polling reports delivered_notification: true', async () => {
  const recipient = await makeClient('poll-recip-dn')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'poll-rcp-dn', cc_session_id: 'cc-poll-rcp-dn' },
  })
  const pollPromise = fetch(`${POLL_URL}?cc_session_id=cc-poll-rcp-dn&timeout_s=3`)
  await new Promise((r) => setTimeout(r, 80))

  const sender = await makeClient('poll-sender-dn')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'poll-snd-dn', cc_session_id: 'cc-poll-snd-dn' },
  })
  const sendResult = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'poll-rcp-dn', message: 'live poll' },
  })).content as any[])[0].text)
  expect(sendResult.delivered_notification).toBe(true)

  await pollPromise
  await sender.close()
  await recipient.close()
})

test('/poll renews a lease used by list_sessions and delivered_notification', async () => {
  await postJson(REGISTER_URL, {
    alias: 'leased-codex',
    client_kind: 'codex',
    client_session_id: 'leased-codex-id',
    cwd: '/workspace',
  })

  const observer = await makeClient('lease-observer')
  await observer.callTool({ name: 'register', arguments: { role: 'lease-observer' } })
  const before = JSON.parse(((await observer.callTool({
    name: 'list_sessions',
    arguments: {},
  })).content as any[])[0].text)
  // Not online now means absent from the listing, not present-and-flagged.
  expect(before.some((s: any) => s.alias === 'leased-codex')).toBe(false)

  const poll = fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=leased-codex-id&timeout_s=1`,
  )
  await new Promise((r) => setTimeout(r, 80))
  const during = JSON.parse(((await observer.callTool({
    name: 'list_sessions',
    arguments: {},
  })).content as any[])[0].text)
  expect(during.find((s: any) => s.alias === 'leased-codex')?.online).toBe(true)
  await poll

  const send = JSON.parse(((await observer.callTool({
    name: 'send',
    arguments: { to: 'leased-codex', message: 'lease wake' },
  })).content as any[])[0].text)
  expect(send.delivered_notification).toBe(true)

  const broadcast = JSON.parse(((await observer.callTool({
    name: 'broadcast',
    arguments: { message: 'lease broadcast' },
  })).content as any[])[0].text)
  expect(broadcast.recipient_count).toBe(1)
  expect(broadcast.notified_count).toBe(1)

  await observer.close()
})

test('delivered_notification is false when only a legacy state file exists (no live /poll)', async () => {
  // Regression: canAutoWake used to trust poller.ts's state file, so a stale
  // file whose pid had been reused by another process could report delivery.
  // The shared online predicate intentionally ignores state files.
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-statefile-'))
  const originalStateDir = process.env.SWITCHBOARD_POLLER_STATE_DIR
  try {
    // Stash a state file pointing at our own (live) pid — the old code path
    // would accept this as "alive".
    const ccSessionId = 'cc-legacy-statefile-only'
    const stateFile = path.join(tmpDir, `switchboard-poller-${ccSessionId}.state`)
    fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, cc_session_id: ccSessionId, started_at: new Date().toISOString() }))

    process.env.SWITCHBOARD_POLLER_STATE_DIR = tmpDir
    await postJson(REGISTER_URL, {
      alias: 'legacy-rcp',
      client_kind: 'claude_code',
      client_session_id: ccSessionId,
      cwd: '/workspace',
    })

    const sender = await makeClient('legacy-statefile-sender')
    await sender.callTool({ name: 'register', arguments: { role: 'legacy-snd' } })
    const sendResult = JSON.parse(((await sender.callTool({
      name: 'send',
      arguments: { to: 'legacy-rcp', message: 'legacy mode' },
    })).content as any[])[0].text)
    expect(sendResult.delivered_notification).toBe(false)

    await sender.close()
  } finally {
    if (originalStateDir === undefined) {
      delete process.env.SWITCHBOARD_POLLER_STATE_DIR
    } else {
      process.env.SWITCHBOARD_POLLER_STATE_DIR = originalStateDir
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('alias is released on disconnect, new client can reclaim the name', async () => {
  const c1 = await makeClient('reclaim-c1')
  const first = JSON.parse(((await c1.callTool({
    name: 'register',
    arguments: { role: 'reclaimable', cc_session_id: 'cc-first' },
  })).content as any[])[0].text)
  expect(first.alias).toBe('reclaimable')

  // Disconnect c1 — this should release the alias
  await c1.close()

  // Give server a tick to process the transport onclose
  await new Promise((r) => setTimeout(r, 50))

  // c2 should be able to take the same alias without collision
  const c2 = await makeClient('reclaim-c2')
  const second = JSON.parse(((await c2.callTool({
    name: 'register',
    arguments: { role: 'reclaimable', cc_session_id: 'cc-second' },
  })).content as any[])[0].text)
  expect(second.alias).toBe('reclaimable')
  expect(second.session_id).not.toBe(first.session_id)
  await c2.close()
})

test('explicit unregister from an older MCP transport does not release a newer generation', async () => {
  const oldClient = await makeClient('stale-unreg-old')
  const oldRegistration = JSON.parse(((await oldClient.callTool({
    name: 'register',
    arguments: { role: 'stale-unreg-old', cc_session_id: 'stale-unreg-shared' },
  })).content as any[])[0].text)

  const newClient = await makeClient('stale-unreg-new')
  const newRegistration = JSON.parse(((await newClient.callTool({
    name: 'register',
    arguments: { role: 'stale-unreg-current', cc_session_id: 'stale-unreg-shared' },
  })).content as any[])[0].text)
  expect(newRegistration.session_id).toBe(oldRegistration.session_id)

  // The stale transport actively unregisters — the guard must ignore it.
  const staleResult = JSON.parse(((await oldClient.callTool({
    name: 'unregister',
    arguments: {},
  })).content as any[])[0].text)
  expect(staleResult.status).toBe('stale_ignored')
  expect(staleResult.released_alias).toBeNull()

  const sessions = JSON.parse(((await newClient.callTool({
    name: 'list_sessions',
    arguments: {},
  })).content as any[])[0].text)
  const current = sessions.find((s: any) => s.session_id === newRegistration.session_id)
  expect(current?.alias).toBe('stale-unreg-current')
  expect(current?.online).toBe(true)

  // The current generation's own unregister still releases normally.
  const currentResult = JSON.parse(((await newClient.callTool({
    name: 'unregister',
    arguments: {},
  })).content as any[])[0].text)
  expect(currentResult.status).toBe('released')
  expect(currentResult.released_alias).toBe('stale-unreg-current')

  await oldClient.close()
  await newClient.close()
})

test('closing an older MCP transport does not release a newer generation', async () => {
  const oldClient = await makeClient('generation-old')
  const oldRegistration = JSON.parse(((await oldClient.callTool({
    name: 'register',
    arguments: { role: 'generation-old', cc_session_id: 'generation-shared' },
  })).content as any[])[0].text)

  const newClient = await makeClient('generation-new')
  const newRegistration = JSON.parse(((await newClient.callTool({
    name: 'register',
    arguments: { role: 'generation-current', cc_session_id: 'generation-shared' },
  })).content as any[])[0].text)
  expect(newRegistration.session_id).toBe(oldRegistration.session_id)

  await oldClient.close()
  await new Promise((r) => setTimeout(r, 50))

  const sessions = JSON.parse(((await newClient.callTool({
    name: 'list_sessions',
    arguments: {},
  })).content as any[])[0].text)
  const current = sessions.find((s: any) => s.session_id === newRegistration.session_id)
  expect(current?.alias).toBe('generation-current')
  expect(current?.online).toBe(true)

  await newClient.close()
})

test('released session row stays queryable by id (messages FK preserved)', async () => {
  const sender = await makeClient('fk-sender')
  const senderResp = JSON.parse(((await sender.callTool({
    name: 'register',
    arguments: { role: 'fk-sender-role', cc_session_id: 'cc-fk-s' },
  })).content as any[])[0].text)
  const senderId = senderResp.session_id

  const recipient = await makeClient('fk-recipient')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'fk-recipient-role', cc_session_id: 'cc-fk-r' },
  })

  await sender.callTool({
    name: 'send',
    arguments: { to: 'fk-recipient-role', message: 'test msg' },
  })

  // Disconnect sender — its row gets released but should still exist in DB
  await sender.close()
  await new Promise((r) => setTimeout(r, 50))

  // Recipient reads messages — sender_alias in the returned message should still resolve
  const readResult = await recipient.callTool({ name: 'read_messages', arguments: {} })
  const readParsed = JSON.parse((readResult.content as any[])[0].text)
  expect(readParsed.messages).toHaveLength(1)
  expect(readParsed.messages[0].sender_id).toBe(senderId)
  await recipient.close()
})

// --- /monitor chunked-stream endpoint ---

const MONITOR_URL = `http://127.0.0.1:${TEST_PORT}/monitor`

/**
 * Read lines from a chunked text stream until either `predicate` returns a
 * value or `timeoutMs` elapses. Returns the collected lines so assertions
 * can inspect them. Aborts the request on timeout / match so the server
 * tears down its waiter.
 */
async function collectLines(
  url: string,
  predicate: (lines: string[]) => boolean,
  timeoutMs = 3_000,
): Promise<{ lines: string[]; timedOut: boolean }> {
  const controller = new AbortController()
  const lines: string[] = []
  let timedOut = false

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const resp = await fetch(url, { signal: controller.signal })
    if (!resp.ok) {
      clearTimeout(timer)
      return { lines: [resp.status + ''], timedOut: false }
    }
    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n')
      buffer = parts.pop()!
      for (const p of parts) if (p) lines.push(p)
      if (predicate(lines)) {
        controller.abort()
        break
      }
    }
  } catch (e) {
    // AbortError is expected when we stop early
  } finally {
    clearTimeout(timer)
  }
  return { lines, timedOut }
}

test('/monitor returns no-session for an unknown cc_session_id', async () => {
  const resp = await fetch(`${MONITOR_URL}?cc_session_id=cc-nope`)
  expect(resp.status).toBe(404)
  const body = await resp.json()
  expect(body.status).toBe('no-session')
})

test('/monitor rejects when cc_session_id is missing', async () => {
  const resp = await fetch(MONITOR_URL)
  expect(resp.status).toBe(400)
})

test('/monitor emits "hello <alias>" on connect when inbox is empty', async () => {
  const recipient = await makeClient('mon-hello')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'mon-hello', cc_session_id: 'cc-mon-hello' },
  })

  const { lines } = await collectLines(
    `${MONITOR_URL}?cc_session_id=cc-mon-hello`,
    (ls) => ls.length >= 1,
  )
  expect(lines[0]).toBe('hello mon-hello')

  await recipient.close()
})

test('/monitor delivers waiting mail as the first line and marks it read', async () => {
  const sender = await makeClient('mon-sender-imm')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'mon-snd-imm', cc_session_id: 'cc-mon-snd-imm' },
  })
  const recipient = await makeClient('mon-rcp-imm')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'mon-rcp-imm', cc_session_id: 'cc-mon-rcp-imm' },
  })
  await sender.callTool({
    name: 'send',
    arguments: { to: 'mon-rcp-imm', message: 'pre-queued' },
  })

  const { lines } = await collectLines(
    `${MONITOR_URL}?cc_session_id=cc-mon-rcp-imm`,
    (ls) => ls.length >= 1,
  )
  const delivery = parseInboxDeliveryLine(lines[0])
  expect(delivery?.alias).toBe('mon-rcp-imm')
  expect(delivery?.messages.map((m) => [m.sender_alias, m.sender_kind, m.content, m.is_broadcast]))
    .toEqual([['mon-snd-imm', 'claude_code', 'pre-queued', false]])

  const leftover = JSON.parse(
    ((await recipient.callTool({ name: 'read_messages', arguments: {} })).content as any[])[0].text,
  )
  expect(leftover.messages).toEqual([])

  await sender.close()
  await recipient.close()
})

test('/monitor emits a new "inbox" line when a send arrives mid-stream', async () => {
  const recipient = await makeClient('mon-rcp-late')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'mon-rcp-late', cc_session_id: 'cc-mon-rcp-late' },
  })

  const linesPromise = collectLines(
    `${MONITOR_URL}?cc_session_id=cc-mon-rcp-late`,
    (ls) => ls.some((l) => l.startsWith('inbox ')),
    4_000,
  )

  // Give the stream a moment to emit the initial "hello" before we send.
  await new Promise((r) => setTimeout(r, 100))

  const sender = await makeClient('mon-snd-late')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'mon-snd-late', cc_session_id: 'cc-mon-snd-late' },
  })
  await sender.callTool({
    name: 'send',
    arguments: { to: 'mon-rcp-late', message: 'hi there' },
  })

  const { lines } = await linesPromise
  expect(lines[0]).toBe('hello mon-rcp-late')
  const inboxLine = lines.find((l) => l.startsWith('inbox '))
  expect(parseInboxDeliveryLine(inboxLine!)?.messages.map((m) => m.content)).toEqual(['hi there'])

  await sender.close()
  await recipient.close()
})

test('/monitor fires on broadcast as well as direct send', async () => {
  const recipient = await makeClient('mon-rcp-bcast')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'mon-rcp-bcast', cc_session_id: 'cc-mon-rcp-bcast' },
  })

  const linesPromise = collectLines(
    `${MONITOR_URL}?cc_session_id=cc-mon-rcp-bcast`,
    (ls) => ls.some((l) => l.startsWith('inbox ')),
    4_000,
  )

  await new Promise((r) => setTimeout(r, 100))

  const sender = await makeClient('mon-snd-bcast')
  await sender.callTool({
    name: 'register',
    arguments: { role: 'mon-snd-bcast', cc_session_id: 'cc-mon-snd-bcast' },
  })
  await sender.callTool({
    name: 'broadcast',
    arguments: { message: 'hi everyone' },
  })

  const { lines } = await linesPromise
  const delivery = parseInboxDeliveryLine(lines.find((l) => l.startsWith('inbox '))!)
  expect(delivery?.alias).toBe('mon-rcp-bcast')
  expect(delivery?.messages.map((m) => [m.content, m.is_broadcast])).toEqual([['hi everyone', true]])

  await sender.close()
  await recipient.close()
})

test('/monitor abort releases the waiter so cancelAll isn\'t stuck on shutdown', async () => {
  // This test primarily guards against a regression where /monitor leaks
  // waiters — if the AbortSignal wasn't wired through, handle.stop() in
  // afterEach would hang. We just exercise open+close.
  const recipient = await makeClient('mon-abort')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'mon-abort', cc_session_id: 'cc-mon-abort' },
  })

  const controller = new AbortController()
  const resp = await fetch(`${MONITOR_URL}?cc_session_id=cc-mon-abort`, {
    signal: controller.signal,
  })
  expect(resp.status).toBe(200)

  // read first line then abort
  const reader = resp.body!.getReader()
  const { value } = await reader.read()
  expect(new TextDecoder().decode(value)).toContain('hello mon-abort')
  controller.abort()

  await recipient.close()
})

// --- local external sender endpoint ---

const EXTERNAL_SEND_URL = `http://127.0.0.1:${TEST_PORT}/external/send`
const REGISTER_URL = `http://127.0.0.1:${TEST_PORT}/register`
const UNREGISTER_URL = `http://127.0.0.1:${TEST_PORT}/unregister`
const MESSAGE_READ_URL = `http://127.0.0.1:${TEST_PORT}/messages/read`

test('/external/send delivers and wakes a registered Claude Code session', async () => {
  const recipient = await makeClient('external-recip')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'external-rcp', cc_session_id: 'cc-external-rcp' },
  })

  const pollPromise = fetch(`${POLL_URL}?cc_session_id=cc-external-rcp&timeout_s=5`)
  await new Promise((r) => setTimeout(r, 80))

  const sendResp = await fetch(EXTERNAL_SEND_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      from: 'codex',
      to: 'external-rcp',
      message: 'Codex job completed. job_id=abc',
    }),
  })
  expect(sendResp.status).toBe(200)
  const sendBody = await sendResp.json()
  expect(typeof sendBody.message_id).toBe('string')
  expect(sendBody.delivered_notification).toBe(true)

  const pollResp = await pollPromise
  const pollBody = await pollResp.json()
  expect(pollBody.status).toBe('unread')

  const readResult = await recipient.callTool({ name: 'read_messages', arguments: {} })
  const readParsed = JSON.parse((readResult.content as any[])[0].text)
  expect(readParsed.messages).toHaveLength(1)
  expect(readParsed.messages[0].content).toContain('job_id=abc')
  expect(readParsed.messages[0].sender_alias).toBe('codex')

  await recipient.close()
})

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('/external/send turns away mail that names no sender', async () => {
  const recipient = await makeClient('unsigned-rcp')
  await recipient.callTool({ name: 'register', arguments: { role: 'unsigned-rcp', cc_session_id: 'cc-unsigned-rcp' } })

  for (const from of [undefined, '', '   ', 7]) {
    const resp = await postJson(EXTERNAL_SEND_URL, { from, to: 'unsigned-rcp', message: 'who is this' })
    expect(resp.status).toBe(400)
    expect(await resp.json()).toEqual({ error: 'from is required' })
  }
  for (const notAnObject of [null, 'unsigned-rcp', ['unsigned-rcp']]) {
    const resp = await postJson(EXTERNAL_SEND_URL, notAnObject)
    expect(resp.status).toBe(400)
    expect(await resp.json()).toEqual({ error: 'request body must be a JSON object' })
  }
  expect(toolJson(await recipient.callTool({ name: 'read_messages', arguments: {} })).messages).toEqual([])

  await recipient.close()
})

test('mail posted to /external/send under a registered name says so; other names and the session itself do not', async () => {
  const named = await makeClient('notice-named')
  await named.callTool({ name: 'register', arguments: { role: 'notice-named', cc_session_id: 'cc-notice-named' } })
  const recipient = await makeClient('notice-rcp')
  await recipient.callTool({ name: 'register', arguments: { role: 'notice-rcp', cc_session_id: 'cc-notice-rcp' } })
  const read = async () => toolJson(await recipient.callTool({ name: 'read_messages', arguments: {} })).messages

  await postJson(EXTERNAL_SEND_URL, { from: 'notice-named', to: 'notice-rcp', message: 'typed the name of a registered session' })
  await postJson(EXTERNAL_SEND_URL, { from: 'notice-clock', to: 'notice-rcp', message: 'a name nobody holds' })
  await postJson(EXTERNAL_SEND_URL, { from: 'notice-clock', to: 'notice-rcp', message: 'the same outside name again' })
  await postJson(EXTERNAL_SEND_URL, { from: 'office:notice-peer', to: 'notice-rcp', message: 'relayed from another machine' })
  expect((await read()).map((m: any) => [m.sender_alias, m.sender_kind, m.sender_notice, m.via])).toEqual([
    ['notice-named', 'claude_code', UNVERIFIED_SENDER_NOTICE, undefined],
    ['notice-clock', 'external', undefined, undefined],
    ['notice-clock', 'external', undefined, undefined],
    ['office:notice-peer', 'external', undefined, undefined],
  ])

  await named.callTool({ name: 'send', arguments: { to: 'notice-rcp', message: 'sent by the session itself' } })
  const own = await read()
  expect(own.map((m: any) => m.sender_alias)).toEqual(['notice-named'])
  expect(own[0]).not.toHaveProperty('sender_notice')

  const registered = await postJson(REGISTER_URL, { alias: 'notice-ext', client_kind: 'external', client_session_id: 'notice-ext', cwd: '/workspace/notice' })
  expect(registered.status).toBe(200)
  const externalPeerId = (await registered.json()).session_id
  await postJson(EXTERNAL_SEND_URL, { from: 'notice-ext', to: 'notice-rcp', message: 'a registered external peer' })
  expect((await read()).map((m: any) => [m.sender_id, m.sender_kind, m.sender_notice])).toEqual([
    [externalPeerId, 'external', undefined],
  ])

  await postJson(EXTERNAL_SEND_URL, { from: 'notice-named', to: 'notice-rcp', message: 'still unread when the session leaves' })
  await named.close()
  await new Promise((r) => setTimeout(r, 80))
  await postJson(EXTERNAL_SEND_URL, { from: 'notice-named', to: 'notice-rcp', message: 'its name once nobody holds it' })
  expect((await read()).map((m: any) => [m.sender_alias, m.sender_kind, m.sender_notice])).toEqual([
    [null, 'claude_code', UNVERIFIED_SENDER_NOTICE],
    ['notice-named', 'external', undefined],
  ])

  await recipient.close()
})

test('a wake carries the unverified-sender notice with the mail', async () => {
  const named = await makeClient('notice-mon-snd')
  await named.callTool({ name: 'register', arguments: { role: 'notice-mon-snd', cc_session_id: 'cc-notice-mon-snd' } })
  const recipient = await makeClient('notice-mon-rcp')
  await recipient.callTool({ name: 'register', arguments: { role: 'notice-mon-rcp', cc_session_id: 'cc-notice-mon-rcp' } })
  await postJson(EXTERNAL_SEND_URL, { from: 'notice-mon-snd', to: 'notice-mon-rcp', message: 'knock' })

  const { lines } = await collectLines(`${MONITOR_URL}?cc_session_id=cc-notice-mon-rcp`, (ls) => ls.length >= 1)
  const delivery = parseInboxDeliveryLine(lines[0])!
  expect(delivery.messages.map((m) => [m.sender_alias, m.sender_notice])).toEqual([['notice-mon-snd', UNVERIFIED_SENDER_NOTICE]])
  expect(inboxDeliveryText(delivery)).toContain(` notice="${UNVERIFIED_SENDER_NOTICE}">\nknock\n</switchboard>`)

  await named.close()
  await recipient.close()
})

test('peer-relayed /external/send mail carries valid from_kind + via="peer" across all delivery paths, falls back on bad values, and never co-occurs with sender_notice', async () => {
  const recipient = await makeClient('peer-kind-rcp')
  await recipient.callTool({ name: 'register', arguments: { role: 'peer-kind-rcp', cc_session_id: 'cc-peer-kind-rcp' } })
  const read = async () => toolJson(await recipient.callTool({ name: 'read_messages', arguments: {} })).messages

  // 1. All 5 valid client kinds on <peer>:<alias> external rows display from_kind + via: 'peer'
  for (const kind of ['claude_code', 'codex', 'opencode', 'antigravity', 'external']) {
    const resp = await postJson(EXTERNAL_SEND_URL, {
      from: `office:peer-${kind}`,
      to: 'peer-kind-rcp',
      message: `hello from ${kind}`,
      from_kind: kind,
    })
    expect(resp.status).toBe(200)
  }
  const validMsgs = await read()
  expect(validMsgs.map((m: any) => [m.sender_alias, m.sender_kind, m.via, m.sender_notice])).toEqual([
    ['office:peer-claude_code', 'claude_code', 'peer', undefined],
    ['office:peer-codex', 'codex', 'peer', undefined],
    ['office:peer-opencode', 'opencode', 'peer', undefined],
    ['office:peer-antigravity', 'antigravity', 'peer', undefined],
    ['office:peer-external', 'external', 'peer', undefined],
  ])

  // 2. Invalid, unknown, non-string, or non-<peer>:<alias> from_kind values are ignored without error -> external, no via
  for (const bad of ['bogus_kind', '', 42, null, 'claude_code" notice="x']) {
    const resp = await postJson(EXTERNAL_SEND_URL, {
      from: 'office:peer-bad',
      to: 'peer-kind-rcp',
      message: 'fallback to external',
      from_kind: bad,
    })
    expect(resp.status).toBe(200)
  }
  const nonPeerResp = await postJson(EXTERNAL_SEND_URL, {
    from: 'local-cron-job',
    to: 'peer-kind-rcp',
    message: 'not a peer:alias name',
    from_kind: 'claude_code',
  })
  expect(nonPeerResp.status).toBe(200)

  const fallbackMsgs = await read()
  expect(fallbackMsgs).toHaveLength(6)
  for (const m of fallbackMsgs) {
    expect(m.sender_kind).toBe('external')
    expect(m).not.toHaveProperty('via')
    expect(m).not.toHaveProperty('sender_notice')
  }

  // 3. Mutual exclusion: if `from` collides with a locally registered non-external session
  // (even one whose alias has a `peer:alias` shape!), `sender_notice` wins and `via` is never added.
  const localPeerShaped = await makeClient('office:local-registered')
  await localPeerShaped.callTool({
    name: 'register',
    arguments: { role: 'office:local-registered', cc_session_id: 'cc-local-peer-shaped' },
  })
  await postJson(EXTERNAL_SEND_URL, {
    from: 'office:local-registered',
    to: 'peer-kind-rcp',
    message: 'impersonating a local session while passing from_kind',
    from_kind: 'codex',
  })
  const spoofed = await read()
  expect(spoofed).toHaveLength(1)
  expect(spoofed[0].sender_kind).toBe('claude_code')
  expect(spoofed[0].sender_notice).toBe(UNVERIFIED_SENDER_NOTICE)
  expect(spoofed[0]).not.toHaveProperty('via')
  await localPeerShaped.close()

  // 4. HTTP POST /messages/read carries sender_kind + via: 'peer'
  const httpReg = await postJson(REGISTER_URL, {
    alias: 'http-peer-rcp',
    client_kind: 'codex',
    client_session_id: 'codex-peer-rcp',
    cwd: '/workspace/peer',
  })
  const { generation } = await httpReg.json()
  await postJson(EXTERNAL_SEND_URL, {
    from: 'office:peer-for-http',
    to: 'http-peer-rcp',
    message: 'read over HTTP',
    from_kind: 'claude_code',
  })
  const httpReadResp = await postJson(`http://127.0.0.1:${TEST_PORT}/messages/read`, {
    client_kind: 'codex',
    client_session_id: 'codex-peer-rcp',
    generation,
  })
  expect(httpReadResp.status).toBe(200)
  const httpReadMsgs = (await httpReadResp.json()).messages
  expect(httpReadMsgs).toHaveLength(1)
  expect(httpReadMsgs[0]).toMatchObject({
    sender_alias: 'office:peer-for-http',
    sender_kind: 'claude_code',
    via: 'peer',
  })
  expect(httpReadMsgs[0]).not.toHaveProperty('sender_notice')

  // 5. /monitor stream carries via: 'peer' in JSON and via="peer" on <switchboard> tag
  await postJson(EXTERNAL_SEND_URL, {
    from: 'office:peer-for-mon',
    to: 'peer-kind-rcp',
    message: 'streamed over monitor',
    from_kind: 'antigravity',
  })
  const { lines } = await collectLines(`${MONITOR_URL}?cc_session_id=cc-peer-kind-rcp`, (ls) => ls.length >= 1)
  const monDelivery = parseInboxDeliveryLine(lines[0])!
  expect(monDelivery.messages[0]).toMatchObject({
    sender_alias: 'office:peer-for-mon',
    sender_kind: 'antigravity',
    via: 'peer',
  })
  expect(inboxDeliveryText(monDelivery)).toContain('kind="antigravity"')
  expect(inboxDeliveryText(monDelivery)).toContain('via="peer">\nstreamed over monitor\n</switchboard>')

  // 6. Antigravity /poll?deliver=1 carries via: 'peer' in delivery JSON and <switchboard> tag
  const agyClient = await makeClient('antigravity-client')
  await agyClient.callTool({
    name: 'register',
    arguments: { role: 'agy-peer-rcp' },
    _meta: {
      'antigravity.google/conversation_id': 'conv-peer-kind',
      'antigravity.google/root_conversation_id': 'conv-peer-kind',
    },
  })
  await postJson(EXTERNAL_SEND_URL, {
    from: 'office:peer-for-agy',
    to: 'agy-peer-rcp',
    message: 'peeked via deliver=1',
    from_kind: 'claude_code',
  })
  const peekResp = await fetch(
    `http://127.0.0.1:${TEST_PORT}/poll?client_kind=antigravity&client_session_id=conv-peer-kind&deliver=1`,
  )
  expect(peekResp.status).toBe(200)
  const peekJson = await peekResp.json()
  expect(peekJson.delivery.messages[0]).toMatchObject({
    sender_alias: 'office:peer-for-agy',
    sender_kind: 'claude_code',
    via: 'peer',
  })
  expect(inboxDeliveryText(peekJson.delivery)).toContain('kind="claude_code"')
  expect(inboxDeliveryText(peekJson.delivery)).toContain('via="peer">\npeeked via deliver=1\n</switchboard>')

  await agyClient.close()
  await recipient.close()
})

test('HTTP register upserts active and released peer sessions with increasing generation', async () => {
  const firstResp = await postJson(REGISTER_URL, {
    alias: 'http-codex-one',
    client_kind: 'codex',
    client_session_id: 'codex-thread-1',
    cwd: '/workspace/one',
  })
  expect(firstResp.status).toBe(200)
  const first = await firstResp.json()
  expect(first).toEqual({
    session_id: expect.any(String),
    alias: 'http-codex-one',
    generation: 1,
  })

  const secondResp = await postJson(REGISTER_URL, {
    alias: 'http-codex-two',
    client_kind: 'codex',
    client_session_id: 'codex-thread-1',
    cwd: '/workspace/two',
  })
  expect(secondResp.status).toBe(200)
  const second = await secondResp.json()
  expect(second).toEqual({
    session_id: first.session_id,
    alias: 'http-codex-two',
    generation: 2,
  })

  const releaseResp = await postJson(UNREGISTER_URL, {
    client_kind: 'codex',
    client_session_id: 'codex-thread-1',
    generation: second.generation,
  })
  expect(releaseResp.status).toBe(200)
  expect(await releaseResp.json()).toEqual({ status: 'released' })

  const thirdResp = await postJson(REGISTER_URL, {
    alias: 'http-codex-three',
    client_kind: 'codex',
    client_session_id: 'codex-thread-1',
    cwd: '/workspace/three',
  })
  expect(thirdResp.status).toBe(200)
  const third = await thirdResp.json()
  expect(third).toEqual({
    session_id: first.session_id,
    alias: 'http-codex-three',
    generation: 3,
  })
})

test('HTTP register and poll do not serve the opencode kind', async () => {
  const register = await postJson(REGISTER_URL, {
    alias: 'oc-peer',
    client_kind: 'opencode',
    client_session_id: 'oc-session-1',
    cwd: '/workspace/oc',
  })
  expect(register.status).toBe(400)
  expect((await register.json()).error).toBe('client_kind must be one of: claude_code, codex, external')

  const poll = await fetch(`${POLL_URL}?client_kind=opencode&client_session_id=oc-session-1&timeout_s=1`)
  expect(poll.status).toBe(400)
  expect(await poll.text()).toBe('Invalid client_kind; expected one of: claude_code, codex, antigravity, external')
})

test('HTTP register owner CAS acquires, renews, and takes over an expired lease', async () => {
  const acquired = await (await postJson(REGISTER_URL, {
    alias: 'owned-codex',
    client_kind: 'codex',
    client_session_id: 'owned-codex-session',
    cwd: '/workspace',
    owner_token: 'tui-owner-a',
  })).json()
  expect(acquired.generation).toBe(1)

  const renewed = await (await postJson(REGISTER_URL, {
    alias: 'owned-codex-renamed',
    client_kind: 'codex',
    client_session_id: 'owned-codex-session',
    cwd: '/workspace/renamed',
    owner_token: 'tui-owner-a',
  })).json()
  expect(renewed).toEqual({
    session_id: acquired.session_id,
    alias: 'owned-codex-renamed',
    generation: acquired.generation,
  })

  await Bun.sleep(70)
  const takenOver = await (await postJson(REGISTER_URL, {
    alias: 'owned-codex-taken-over',
    client_kind: 'codex',
    client_session_id: 'owned-codex-session',
    cwd: '/workspace/new-owner',
    owner_token: 'tui-owner-b',
  })).json()
  expect(takenOver).toEqual({
    session_id: acquired.session_id,
    alias: 'owned-codex-taken-over',
    generation: acquired.generation + 1,
  })
})

test('HTTP register owner CAS rejects a second owner while the lease is active', async () => {
  const current = await (await postJson(REGISTER_URL, {
    alias: 'owner-conflict-peer',
    client_kind: 'codex',
    client_session_id: 'owner-conflict-session',
    cwd: '/workspace',
    owner_token: 'active-owner',
  })).json()

  const conflict = await postJson(REGISTER_URL, {
    alias: 'owner-conflict-peer',
    client_kind: 'codex',
    client_session_id: 'owner-conflict-session',
    cwd: '/workspace',
    owner_token: 'contending-owner',
  })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toEqual({
    code: 'owner_conflict',
    error: 'session ownership is held by an active client',
    current_generation: current.generation,
  })
})

test('respect_owner lets a legacy fallback stand by without taking an active owner', async () => {
  const current = await (await postJson(REGISTER_URL, {
    alias: 'foreground-owner',
    client_kind: 'codex',
    client_session_id: 'foreground-owner-session',
    cwd: '/workspace',
    owner_token: 'foreground-token',
  })).json()

  const fallback = await postJson(REGISTER_URL, {
    alias: 'foreground-owner',
    client_kind: 'codex',
    client_session_id: 'foreground-owner-session',
    cwd: '/workspace',
    respect_owner: true,
  })
  expect(fallback.status).toBe(409)
  expect(await fallback.json()).toEqual({
    code: 'owner_conflict',
    error: 'session ownership is held by an active client',
    current_generation: current.generation,
  })

  // Omitting the opt-in flag preserves the legacy last-register-wins path.
  const legacy = await postJson(REGISTER_URL, {
    alias: 'foreground-owner',
    client_kind: 'codex',
    client_session_id: 'foreground-owner-session',
    cwd: '/workspace',
  })
  expect(legacy.status).toBe(200)
  expect((await legacy.json()).generation).toBe(current.generation + 1)
})

test('respect_owner fallback can take over after the owner lease expires', async () => {
  const current = await (await postJson(REGISTER_URL, {
    alias: 'expiring-foreground',
    client_kind: 'codex',
    client_session_id: 'expiring-foreground-session',
    cwd: '/workspace',
    owner_token: 'expiring-foreground-token',
  })).json()
  const blocked = await postJson(REGISTER_URL, {
    alias: 'expiring-foreground',
    client_kind: 'codex',
    client_session_id: 'expiring-foreground-session',
    cwd: '/workspace',
    respect_owner: true,
  })
  expect(blocked.status).toBe(409)

  await Bun.sleep(70)
  const takeover = await postJson(REGISTER_URL, {
    alias: 'expiring-foreground',
    client_kind: 'codex',
    client_session_id: 'expiring-foreground-session',
    cwd: '/workspace',
    respect_owner: true,
  })
  expect(takeover.status).toBe(200)
  expect((await takeover.json()).generation).toBe(current.generation + 1)
})

test('legacy fallback polling does not make an owner-controlled identity online', async () => {
  await postJson(REGISTER_URL, {
    alias: 'foreground-not-polled',
    client_kind: 'codex',
    client_session_id: 'foreground-not-polled-session',
    cwd: '/workspace',
    owner_token: 'foreground-not-polled-token',
  })
  const fallbackPoll = fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=foreground-not-polled-session&timeout_s=1`,
  )
  await Bun.sleep(30)

  const sender = await makeClient('fallback-liveness-sender')
  await sender.callTool({ name: 'register', arguments: { role: 'fallback-liveness-sender' } })
  const sent = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'foreground-not-polled', message: 'owner is not polling' },
  })).content as any[])[0].text)
  expect(sent.delivered_notification).toBe(false)
  expect((await (await fallbackPoll).json()).status).toBe('unread')
  await sender.close()
})

test('owner registration alone is not reported online before an owned poll starts', async () => {
  await postJson(REGISTER_URL, {
    alias: 'owner-not-polling',
    client_kind: 'codex',
    client_session_id: 'owner-not-polling-session',
    cwd: '/workspace',
    owner_token: 'owner-not-polling-token',
  })
  const observer = await makeClient('owner-not-polling-observer')
  await observer.callTool({ name: 'register', arguments: { role: 'owner-not-polling-observer' } })
  const sessions = JSON.parse(((await observer.callTool({
    name: 'list_sessions',
    arguments: {},
  })).content as any[])[0].text)
  // Not online now means absent from the listing, not present-and-flagged.
  expect(sessions.some((session: any) => session.alias === 'owner-not-polling')).toBe(false)
  await observer.close()
})

test('legacy polling does not renew a token owner lease', async () => {
  await postJson(REGISTER_URL, {
    alias: 'owner-with-legacy-poll',
    client_kind: 'codex',
    client_session_id: 'owner-with-legacy-poll-session',
    cwd: '/workspace',
    owner_token: 'expiring-owner',
  })
  await Bun.sleep(30)
  const legacyPoll = fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=owner-with-legacy-poll-session&timeout_s=1`,
  )
  await Bun.sleep(30)

  const takeover = await postJson(REGISTER_URL, {
    alias: 'owner-after-legacy-poll',
    client_kind: 'codex',
    client_session_id: 'owner-with-legacy-poll-session',
    cwd: '/workspace',
    owner_token: 'new-owner',
  })
  expect(takeover.status).toBe(200)
  await legacyPoll
})

test('a stale owned long-poll does not make the takeover generation look online', async () => {
  const oldOwner = await (await postJson(REGISTER_URL, {
    alias: 'owner-long-poll',
    client_kind: 'codex',
    client_session_id: 'owner-long-poll-session',
    cwd: '/workspace',
    owner_token: 'old-long-poll-owner',
  })).json()
  const oldPoll = fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=owner-long-poll-session` +
      `&generation=${oldOwner.generation}&owner_token=old-long-poll-owner&timeout_s=2`,
  )
  await Bun.sleep(70)
  const newOwner = await (await postJson(REGISTER_URL, {
    alias: 'owner-long-poll',
    client_kind: 'codex',
    client_session_id: 'owner-long-poll-session',
    cwd: '/workspace',
    owner_token: 'new-long-poll-owner',
  })).json()

  const sender = await makeClient('owner-long-poll-sender')
  await sender.callTool({ name: 'register', arguments: { role: 'owner-long-poll-sender' } })
  const sent = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'owner-long-poll', message: 'wake only current owner' },
  })).content as any[])[0].text)
  expect(sent.delivered_notification).toBe(false)

  const stale = await oldPoll
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({
    code: 'stale_generation',
    error: `generation mismatch: current generation is ${newOwner.generation}`,
    current_generation: newOwner.generation,
  })
  await sender.close()
})

test('an owned poll lease does not make a legacy takeover generation look online', async () => {
  const oldOwner = await (await postJson(REGISTER_URL, {
    alias: 'owner-to-legacy',
    client_kind: 'codex',
    client_session_id: 'owner-to-legacy-session',
    cwd: '/workspace',
    owner_token: 'owner-before-legacy',
  })).json()
  const oldPoll = fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=owner-to-legacy-session` +
      `&generation=${oldOwner.generation}&owner_token=owner-before-legacy&timeout_s=2`,
  )
  await Bun.sleep(30)
  const legacy = await (await postJson(REGISTER_URL, {
    alias: 'owner-to-legacy',
    client_kind: 'codex',
    client_session_id: 'owner-to-legacy-session',
    cwd: '/workspace',
  })).json()

  const sender = await makeClient('owner-to-legacy-sender')
  await sender.callTool({ name: 'register', arguments: { role: 'owner-to-legacy-sender' } })
  const sent = JSON.parse(((await sender.callTool({
    name: 'send',
    arguments: { to: 'owner-to-legacy', message: 'legacy owner has not polled' },
  })).content as any[])[0].text)
  expect(sent.delivered_notification).toBe(false)

  const stale = await oldPoll
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({
    code: 'stale_generation',
    error: `generation mismatch: current generation is ${legacy.generation}`,
    current_generation: legacy.generation,
  })
  await sender.close()
})

test('HTTP ownership is optional and legacy clients retain their existing behavior', async () => {
  const first = await (await postJson(REGISTER_URL, {
    alias: 'legacy-ownerless-one',
    client_kind: 'codex',
    client_session_id: 'legacy-ownerless-session',
    cwd: '/workspace/one',
  })).json()
  const second = await (await postJson(REGISTER_URL, {
    alias: 'legacy-ownerless-two',
    client_kind: 'codex',
    client_session_id: 'legacy-ownerless-session',
    cwd: '/workspace/two',
  })).json()
  expect(second.generation).toBe(first.generation + 1)

  const poll = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=legacy-ownerless-session&timeout_s=1`,
  )
  expect(poll.status).toBe(200)
  expect(await poll.json()).toEqual({ status: 'timeout' })

  const read = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'legacy-ownerless-session',
    generation: second.generation,
  })
  expect(read.status).toBe(200)
  expect(await read.json()).toEqual({ messages: [] })

  const unregister = await postJson(UNREGISTER_URL, {
    client_kind: 'codex',
    client_session_id: 'legacy-ownerless-session',
    generation: second.generation,
  })
  expect(unregister.status).toBe(200)
  expect(await unregister.json()).toEqual({ status: 'released' })
})

test('HTTP unregister rejects stale generation without killing the current instance', async () => {
  const first = await (await postJson(REGISTER_URL, {
    alias: 'stale-token-one',
    client_kind: 'external',
    client_session_id: 'external-thread-1',
    cwd: '/workspace',
  })).json()
  const current = await (await postJson(REGISTER_URL, {
    alias: 'stale-token-current',
    client_kind: 'external',
    client_session_id: 'external-thread-1',
    cwd: '/workspace',
  })).json()

  const staleResp = await postJson(UNREGISTER_URL, {
    client_kind: 'external',
    client_session_id: 'external-thread-1',
    generation: first.generation,
  })
  expect(staleResp.status).toBe(409)
  expect(await staleResp.json()).toEqual({
    error: 'generation mismatch: current generation is 2',
  })

  const currentResp = await postJson(UNREGISTER_URL, {
    client_kind: 'external',
    client_session_id: 'external-thread-1',
    generation: current.generation,
  })
  expect(currentResp.status).toBe(200)
  expect(await currentResp.json()).toEqual({ status: 'released' })
})

test('HTTP ownership guards poll, message read, and unregister', async () => {
  await postJson(REGISTER_URL, {
    alias: 'guarded-owner-peer',
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    cwd: '/workspace',
  })
  const current = await (await postJson(REGISTER_URL, {
    alias: 'guarded-owner-peer',
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    cwd: '/workspace',
    owner_token: 'guarded-owner',
  })).json()

  const poll = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=guarded-owner-session` +
      `&generation=${current.generation}&owner_token=wrong-owner&timeout_s=1`,
  )
  expect(poll.status).toBe(409)
  expect(await poll.json()).toEqual({
    code: 'owner_mismatch',
    error: 'owner token mismatch',
    current_generation: current.generation,
  })

  const stalePoll = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=guarded-owner-session` +
      `&generation=${current.generation - 1}&owner_token=guarded-owner&timeout_s=1`,
  )
  expect(stalePoll.status).toBe(409)
  expect(await stalePoll.json()).toEqual({
    code: 'stale_generation',
    error: `generation mismatch: current generation is ${current.generation}`,
    current_generation: current.generation,
  })

  const read = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    generation: current.generation,
    owner_token: 'wrong-owner',
  })
  expect(read.status).toBe(409)
  expect(await read.json()).toEqual({
    code: 'owner_mismatch',
    error: 'owner token mismatch',
    current_generation: current.generation,
  })

  const staleRead = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    generation: current.generation - 1,
    owner_token: 'guarded-owner',
  })
  expect(staleRead.status).toBe(409)
  expect(await staleRead.json()).toEqual({
    code: 'stale_generation',
    error: `generation mismatch: current generation is ${current.generation}`,
    current_generation: current.generation,
  })

  const unregister = await postJson(UNREGISTER_URL, {
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    generation: current.generation,
    owner_token: 'wrong-owner',
  })
  expect(unregister.status).toBe(409)
  expect(await unregister.json()).toEqual({
    code: 'owner_mismatch',
    error: 'owner token mismatch',
    current_generation: current.generation,
  })

  const validPoll = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=guarded-owner-session` +
      `&generation=${current.generation}&owner_token=guarded-owner&timeout_s=1`,
  )
  expect(validPoll.status).toBe(200)
  expect(await validPoll.json()).toEqual({ status: 'timeout' })

  const validUnregister = await postJson(UNREGISTER_URL, {
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    generation: current.generation,
    owner_token: 'guarded-owner',
  })
  expect(validUnregister.status).toBe(200)
  expect(await validUnregister.json()).toEqual({ status: 'released' })

  const repeatedUnregister = await postJson(UNREGISTER_URL, {
    client_kind: 'codex',
    client_session_id: 'guarded-owner-session',
    generation: current.generation,
    owner_token: 'guarded-owner',
  })
  expect(repeatedUnregister.status).toBe(200)
  expect(await repeatedUnregister.json()).toEqual({ status: 'already_released' })
})

test('HTTP register reports an active alias conflict', async () => {
  await postJson(REGISTER_URL, {
    alias: 'http-taken-alias',
    client_kind: 'codex',
    client_session_id: 'alias-owner',
    cwd: '/workspace',
  })

  const conflictResp = await postJson(REGISTER_URL, {
    alias: 'http-taken-alias',
    client_kind: 'external',
    client_session_id: 'alias-contender',
    cwd: '/workspace',
  })
  expect(conflictResp.status).toBe(409)
  expect(await conflictResp.json()).toEqual({
    error: 'alias already taken: http-taken-alias',
  })
})

test('HTTP register validates JSON, required fields, and client_kind', async () => {
  const invalidJson = await fetch(REGISTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  })
  expect(invalidJson.status).toBe(400)
  expect(await invalidJson.json()).toEqual({ error: 'invalid JSON body' })

  const invalidCases: Array<{ body: unknown; error: string }> = [
    { body: [], error: 'request body must be a JSON object' },
    {
      body: { client_kind: 'codex', client_session_id: 'thread', cwd: '/workspace' },
      error: 'alias is required and must be a non-empty string',
    },
    {
      body: { alias: 'peer', client_kind: 'other', client_session_id: 'thread', cwd: '/workspace' },
      error: 'client_kind must be one of: claude_code, codex, external',
    },
    {
      body: { alias: 'peer', client_session_id: 'thread', cwd: '/workspace' },
      error: 'client_kind must be one of: claude_code, codex, external',
    },
    {
      body: { alias: 'peer', client_kind: 'codex', client_session_id: '   ', cwd: '/workspace' },
      error: 'client_session_id is required and must be a non-empty string',
    },
    {
      body: { alias: 'peer', client_kind: 'codex', client_session_id: 'thread', cwd: '' },
      error: 'cwd is required and must be a non-empty string',
    },
    {
      body: { alias: 'peer', client_kind: 'codex', client_session_id: 'thread', cwd: '/workspace', owner_token: '' },
      error: 'owner_token must be a non-empty string when provided',
    },
    {
      body: { alias: 'peer', client_kind: 'codex', client_session_id: 'thread', cwd: '/workspace', respect_owner: 'yes' },
      error: 'respect_owner must be a boolean when provided',
    },
  ]

  for (const invalidCase of invalidCases) {
    const resp = await postJson(REGISTER_URL, invalidCase.body)
    expect(resp.status).toBe(400)
    expect(await resp.json()).toEqual({ error: invalidCase.error })
  }
})

test('HTTP unregister validates identity and generation fields', async () => {
  const invalidCases: Array<{ body: unknown; error: string }> = [
    {
      body: { client_kind: 'other', client_session_id: 'thread', generation: 1 },
      error: 'client_kind must be one of: claude_code, codex, opencode, antigravity, external',
    },
    {
      body: { client_kind: 'codex', client_session_id: '', generation: 1 },
      error: 'client_session_id is required and must be a non-empty string',
    },
    {
      body: { client_kind: 'codex', client_session_id: 'thread', generation: 0 },
      error: 'generation is required and must be a positive integer',
    },
    {
      body: { client_kind: 'codex', client_session_id: 'thread' },
      error: 'generation is required and must be a positive integer',
    },
    {
      body: { client_kind: 'codex', client_session_id: 'thread', generation: 1.5 },
      error: 'generation is required and must be a positive integer',
    },
    {
      body: { client_kind: 'codex', client_session_id: 'thread', generation: 1, owner_token: '' },
      error: 'owner_token must be a non-empty string when provided',
    },
  ]

  for (const invalidCase of invalidCases) {
    const resp = await postJson(UNREGISTER_URL, invalidCase.body)
    expect(resp.status).toBe(400)
    expect(await resp.json()).toEqual({ error: invalidCase.error })
  }
})

test('HTTP message read validates identity and generation fields', async () => {
  const invalidCases: Array<{ body: unknown; error: string }> = [
    {
      body: { client_kind: 'other', client_session_id: 'thread', generation: 1 },
      error: 'client_kind must be one of: claude_code, codex, opencode, antigravity, external',
    },
    {
      body: { client_kind: 'codex', client_session_id: '', generation: 1 },
      error: 'client_session_id is required and must be a non-empty string',
    },
    {
      body: { client_kind: 'codex', client_session_id: 'thread', generation: 0 },
      error: 'generation is required and must be a positive integer',
    },
    {
      body: { client_kind: 'codex', client_session_id: 'thread', generation: 1, owner_token: '' },
      error: 'owner_token must be a non-empty string when provided',
    },
  ]

  for (const invalidCase of invalidCases) {
    const resp = await postJson(MESSAGE_READ_URL, invalidCase.body)
    expect(resp.status).toBe(400)
    expect(await resp.json()).toEqual({ error: invalidCase.error })
  }
})

test('HTTP message read returns 404 for an unknown or released identity', async () => {
  const unknownResp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'missing-reader',
    generation: 1,
  })
  expect(unknownResp.status).toBe(404)
  expect(await unknownResp.json()).toEqual({ error: 'session not found' })

  const registered = await (await postJson(REGISTER_URL, {
    alias: 'released-reader',
    client_kind: 'codex',
    client_session_id: 'released-reader',
    cwd: '/workspace',
  })).json()
  await postJson(UNREGISTER_URL, {
    client_kind: 'codex',
    client_session_id: 'released-reader',
    generation: registered.generation,
  })

  const releasedResp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'released-reader',
    generation: registered.generation,
  })
  expect(releasedResp.status).toBe(404)
  expect(await releasedResp.json()).toEqual({ error: 'session not found' })
})

test('HTTP message read rejects a stale generation', async () => {
  const first = await (await postJson(REGISTER_URL, {
    alias: 'http-reader-old',
    client_kind: 'codex',
    client_session_id: 'http-reader-generation',
    cwd: '/workspace',
  })).json()
  const current = await (await postJson(REGISTER_URL, {
    alias: 'http-reader-current',
    client_kind: 'codex',
    client_session_id: 'http-reader-generation',
    cwd: '/workspace',
  })).json()

  const resp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'http-reader-generation',
    generation: first.generation,
  })
  expect(resp.status).toBe(409)
  expect(await resp.json()).toEqual({
    error: `generation mismatch: current generation is ${current.generation}`,
  })
})

test('HTTP message read returns unread messages and clears subsequent poll state', async () => {
  const peer = await (await postJson(REGISTER_URL, {
    alias: 'http-reader',
    client_kind: 'codex',
    client_session_id: 'http-reader-instance',
    cwd: '/workspace',
  })).json()
  const sender = await makeClient('http-read-sender')
  await sender.callTool({ name: 'register', arguments: { role: 'http-read-sender' } })
  const sendResult = await sender.callTool({
    name: 'send',
    arguments: { to: 'http-reader', message: 'read me over HTTP' },
  })
  const sent = JSON.parse((sendResult.content as any[])[0].text)

  const unreadPoll = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=http-reader-instance&timeout_s=1`,
  )
  expect(await unreadPoll.json()).toMatchObject({ status: 'unread', count: 1 })

  const readResp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'codex',
    client_session_id: 'http-reader-instance',
    generation: peer.generation,
  })
  expect(readResp.status).toBe(200)
  expect(await readResp.json()).toEqual({
    messages: [{
      id: sent.message_id,
      sender_id: expect.any(String),
      sender_alias: 'http-read-sender',
      sender_kind: 'claude_code',
      reply_to: null,
      content: 'read me over HTTP',
      created_at: expect.stringMatching(/\+08:00$/),
      is_broadcast: false,
    }],
  })

  const clearedPoll = await fetch(
    `${POLL_URL}?client_kind=codex&client_session_id=http-reader-instance&timeout_s=1`,
  )
  expect(await clearedPoll.json()).toEqual({ status: 'timeout' })
  await sender.close()
})

test('HTTP and MCP message reads share read state without duplicate delivery', async () => {
  await postJson(REGISTER_URL, {
    alias: 'mixed-reader',
    client_kind: 'claude_code',
    client_session_id: 'mixed-reader-session',
    cwd: '/workspace',
  })
  const recipient = await makeClient('mixed-read-recipient')
  await recipient.callTool({
    name: 'register',
    arguments: { role: 'mixed-reader', cc_session_id: 'mixed-reader-session' },
  })
  const current = await (await postJson(REGISTER_URL, {
    alias: 'mixed-reader',
    client_kind: 'claude_code',
    client_session_id: 'mixed-reader-session',
    cwd: '/workspace',
  })).json()
  const sender = await makeClient('mixed-read-sender')
  await sender.callTool({ name: 'register', arguments: { role: 'mixed-read-sender' } })

  await sender.callTool({
    name: 'send',
    arguments: { to: 'mixed-reader', message: 'HTTP gets this one' },
  })
  const httpFirst = await postJson(MESSAGE_READ_URL, {
    client_kind: 'claude_code',
    client_session_id: 'mixed-reader-session',
    generation: current.generation,
  })
  expect((await httpFirst.json()).messages.map((message: any) => message.content))
    .toEqual(['HTTP gets this one'])
  const mcpAfterHttp = JSON.parse(((
    await recipient.callTool({ name: 'read_messages', arguments: {} })
  ).content as any[])[0].text)
  expect(mcpAfterHttp).toEqual({ messages: [] })

  await sender.callTool({
    name: 'send',
    arguments: { to: 'mixed-reader', message: 'MCP gets this one' },
  })
  const mcpFirst = JSON.parse(((
    await recipient.callTool({ name: 'read_messages', arguments: {} })
  ).content as any[])[0].text)
  expect(mcpFirst.messages.map((message: any) => message.content))
    .toEqual(['MCP gets this one'])
  const httpAfterMcp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'claude_code',
    client_session_id: 'mixed-reader-session',
    generation: current.generation,
  })
  expect(await httpAfterMcp.json()).toEqual({ messages: [] })

  await sender.close()
  await recipient.close()
})

test('HTTP message read returns an empty array for an empty mailbox', async () => {
  const peer = await (await postJson(REGISTER_URL, {
    alias: 'empty-http-reader',
    client_kind: 'external',
    client_session_id: 'empty-http-reader',
    cwd: '/workspace',
  })).json()

  const resp = await postJson(MESSAGE_READ_URL, {
    client_kind: 'external',
    client_session_id: 'empty-http-reader',
    generation: peer.generation,
  })
  expect(resp.status).toBe(200)
  expect(await resp.json()).toEqual({ messages: [] })
})

function toolJson(result: Awaited<ReturnType<Client['callTool']>>): any {
  return JSON.parse((result.content as any[])[0].text)
}

async function listSessions(client: Client, args: Record<string, unknown> = {}): Promise<any[]> {
  return toolJson(await client.callTool({ name: 'list_sessions', arguments: args }))
}

test('set_status needs a registered session with an alias', async () => {
  const stranger = await makeClient('status-stranger')
  await expect(stranger.callTool({ name: 'set_status', arguments: { text: 'hi' } }))
    .rejects.toThrow('not registered')

  await stranger.callTool({ name: 'register', arguments: {} })
  await expect(stranger.callTool({ name: 'set_status', arguments: { text: 'hi' } }))
    .rejects.toThrow('anonymous')
  await stranger.close()
})

test('set_status rejects more than 200 characters, counting each CJK character once', async () => {
  const client = await makeClient('status-limit')
  await client.callTool({ name: 'register', arguments: { role: 'status-limit' } })

  const exact = toolJson(await client.callTool({ name: 'set_status', arguments: { text: '字'.repeat(200) } }))
  expect(exact.status).toBe('字'.repeat(200))
  await expect(client.callTool({ name: 'set_status', arguments: { text: '字'.repeat(201) } }))
    .rejects.toThrow('201 characters; the limit is 200')
  await client.close()
})

test('set_status sets, overwrites and clears, and other sessions see it in list_sessions', async () => {
  const a = await makeClient('status-a')
  const b = await makeClient('status-b')
  await a.callTool({ name: 'register', arguments: { role: 'docs-writer' } })
  await b.callTool({ name: 'register', arguments: { role: 'ci-watcher' } })

  const set = toolJson(await a.callTool({ name: 'set_status', arguments: { text: '  rewriting the install guide ' } }))
  expect(set).toEqual({ alias: 'docs-writer', status: 'rewriting the install guide', updated_at: expect.stringMatching(/\+08:00$/) })
  await b.callTool({ name: 'set_status', arguments: { text: 'watching main' } })
  await a.callTool({ name: 'set_status', arguments: { text: 'reviewing PR #42' } })

  const seenByB = new Map((await listSessions(b)).map(s => [s.alias, s]))
  expect(seenByB.get('docs-writer')).toMatchObject({ online: true, status: 'reviewing PR #42' })
  expect(seenByB.get('docs-writer').status_updated_at).toMatch(/\+08:00$/)
  const seenByA = new Map((await listSessions(a)).map(s => [s.alias, s]))
  expect(seenByA.get('ci-watcher')).toMatchObject({ online: true, status: 'watching main' })

  const cleared = toolJson(await a.callTool({ name: 'set_status', arguments: { text: '' } }))
  expect(cleared).toEqual({ alias: 'docs-writer', status: null, updated_at: null })
  const afterClear = (await listSessions(b)).find(s => s.alias === 'docs-writer')
  expect(afterClear).toMatchObject({ status: null, status_updated_at: null })

  await a.close()
  await b.close()
})

test('an offline session\'s status is listed only with include_offline', async () => {
  const leaver = await makeClient('status-leaver')
  const stayer = await makeClient('status-stayer')
  await leaver.callTool({ name: 'register', arguments: { role: 'release-bot' } })
  await stayer.callTool({ name: 'register', arguments: { role: 'stayer' } })
  await leaver.callTool({ name: 'set_status', arguments: { text: 'offline, handover in #42' } })
  await leaver.close()

  expect((await listSessions(stayer)).map(s => s.alias)).toEqual(['stayer'])
  const withOffline = await listSessions(stayer, { include_offline: true })
  expect(withOffline).toContainEqual({
    session_id: null,
    alias: 'release-bot',
    client_kind: null,
    online: false,
    created_at: null,
    last_activity: null,
    status: 'offline, handover in #42',
    status_updated_at: expect.stringMatching(/\+08:00$/),
  })
  expect(withOffline.filter(s => s.alias === 'stayer')).toHaveLength(1)
  await stayer.close()
})

test('a status stays with the alias it was set under: a renamed session starts without one', async () => {
  const renamer = await makeClient('status-renamer')
  await renamer.callTool({ name: 'register', arguments: { role: 'old-name' } })
  await renamer.callTool({ name: 'set_status', arguments: { text: 'set before the rename' } })
  await renamer.callTool({ name: 'set_alias', arguments: { alias: 'new-name' } })

  expect(await listSessions(renamer)).toEqual([expect.objectContaining({ alias: 'new-name', online: true, status: null })])
  expect(await listSessions(renamer, { include_offline: true })).toContainEqual(
    expect.objectContaining({ alias: 'old-name', online: false, status: 'set before the rename' }),
  )
  await renamer.close()
})

test('statuses survive a daemon restart', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'sb-status-restart-')), 'switchboard.db')
  await handle.stop()
  handle = await startServer({ port: TEST_PORT, dbPath, sessionsDir })

  const before = await makeClient('status-before-restart')
  await before.callTool({ name: 'register', arguments: { role: 'night-shift' } })
  await before.callTool({ name: 'set_status', arguments: { text: 'paused until morning' } })
  await before.close()
  await handle.stop()

  handle = await startServer({ port: TEST_PORT, dbPath, sessionsDir })
  const after = await makeClient('status-after-restart')
  const listed = await listSessions(after, { include_offline: true })
  expect(listed).toContainEqual(expect.objectContaining({ alias: 'night-shift', online: false, status: 'paused until morning' }))
  await after.close()
})
