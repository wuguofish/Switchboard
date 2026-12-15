import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer, type ServerHandle } from '../server'
import {
  draftRecipients, isOwnPagePost, parseSendForm, renderConsolePage, renderInboxPage, renderMailPage,
  renderUnregisterPage, withRecipientList,
  type ConsoleSession,
} from '../ui-console'

const PORT = 19951
const BASE = `http://127.0.0.1:${PORT}`
const OWN_ORIGIN = { origin: BASE }

function session(over: Partial<ConsoleSession>): ConsoleSession {
  return { id: 'id-a', alias: 'alpha', kind: 'claude_code', online_reason: 'connection', status: null, last_activity: '2026-12-15T09:00:00.000Z', ...over }
}

function form(fields: Array<[string, string]>): FormData {
  const data = new FormData()
  for (const [name, value] of fields) data.append(name, value)
  return data
}

describe('console form and page', () => {
  test('a draft addresses the ticked sessions plus every session of a ticked kind, once each', () => {
    const sessions = [
      session({ id: 'a', alias: 'alpha' }),
      session({ id: 'b', alias: 'beta', kind: 'codex' }),
      session({ id: 'c', alias: 'gamma', kind: 'codex', online_reason: null }),
      session({ id: 'd', alias: 'delta', kind: 'antigravity' }),
    ]
    const draft = parseSendForm(form([['message', '  hi\r\nthere  '], ['to', 'a'], ['to', 'b'], ['to', 'a'], ['kind', 'codex']]))
    expect(draft).toEqual({ message: 'hi\nthere', session_ids: ['a', 'b'], kinds: ['codex'] })
    expect(draftRecipients(draft, sessions).map((s) => s.alias)).toEqual(['alpha', 'beta', 'gamma'])
  })

  test('no kind is ticked unless the person ticks it', () => {
    const html = renderConsolePage({ human_name: 'human', sessions: [session({})], offline_statuses: [], unread_count: 0 })
    expect(html).toContain('name="kind" value="claude_code">')
    expect(html).not.toMatch(/<input\b[^>]*\bchecked\b/i)
  })

  test('mail to several sessions names them after the untouched message; mail to one is left alone', () => {
    expect(withRecipientList('do X', ['alpha'])).toBe('do X')
    expect(withRecipientList('do X', ['alpha', 'beta'])).toBe('do X\n\n[Switchboard: this mail was sent to alpha, beta]')
  })

  test('names, statuses and mail are escaped on both pages', () => {
    const hostile = '<img src=x onerror=alert(1)>"'
    const hostileMail = { id: hostile, sender_id: hostile, sender_alias: hostile, sender_kind: hostile, content: hostile, created_at: '2026-12-15T09:00:00.000Z', read_at: null, via_external_send: 0, via_peer: 0 }
    const html = renderConsolePage({
      human_name: hostile,
      sessions: [session({ id: hostile, alias: hostile, kind: hostile, status: hostile })],
      offline_statuses: [{ alias: hostile, status: hostile, updated_at: '2026-12-15T09:00:00.000Z' }],
      unread_count: 1,
      draft: { message: `</textarea>${hostile}`, session_ids: [], kinds: [] },
    }) + renderUnregisterPage(session({ id: hostile, alias: hostile, kind: hostile, status: hostile }))
      + renderInboxPage([hostileMail]) + renderMailPage(hostileMail, true)
    expect(html).not.toContain('<img')
    expect(html).not.toContain('</textarea><')
    expect(html).not.toContain('alert(1)>')
  })

  test('only a POST from the console itself counts as its own', () => {
    const post = (headers: Record<string, string>) => new Request(`${BASE}/ui/send`, { method: 'POST', headers })
    expect(isOwnPagePost(post({ host: `127.0.0.1:${PORT}`, origin: BASE }))).toBe(true)
    expect(isOwnPagePost(post({ host: `127.0.0.1:${PORT}` }))).toBe(false)
    expect(isOwnPagePost(post({ host: `127.0.0.1:${PORT}`, origin: 'https://evil.example' }))).toBe(false)
    expect(isOwnPagePost(post({ host: `127.0.0.1:${PORT}`, origin: `http://localhost:${PORT}` }))).toBe(false)
    expect(isOwnPagePost(post({ host: 'evil.example', origin: 'http://evil.example' }))).toBe(false)
    expect(isOwnPagePost(new Request(`${BASE}/ui/send`, { headers: { host: `127.0.0.1:${PORT}`, origin: BASE } }))).toBe(false)
  })
})

describe('console routes', () => {
  let handle: ServerHandle
  const clients: Client[] = []

  beforeEach(async () => {
    handle = await startServer({
      port: PORT,
      dbPath: ':memory:',
      sessionsDir: mkdtempSync(join(tmpdir(), 'sb-console-')),
      peerRelayUrl: 'http://127.0.0.1:1',
      humanName: 'operator',
    })
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {})
    await handle.stop()
  })

  async function connect(role: string): Promise<Client> {
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)))
    await client.callTool({ name: 'register', arguments: { role } })
    clients.push(client)
    return client
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
    const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> }
    return JSON.parse(result.content[0]!.text)
  }

  async function roster(): Promise<Array<{ session_id: string; alias: string }>> {
    return (await (await fetch(`${BASE}/sessions`)).json()).sessions
  }

  function post(path: string, fields: Array<[string, string]>, headers: Record<string, string> = OWN_ORIGIN): Promise<Response> {
    return fetch(`${BASE}${path}`, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })
  }

  test('one mail reaches every ticked session as kind human, with the same words and the list of recipients', async () => {
    const alpha = await connect('alpha')
    const beta = await connect('beta')
    const gamma = await connect('gamma')
    const ids = new Map((await roster()).map((row) => [row.alias, row.session_id]))

    const sent = await post('/ui/send', [['message', '請先停手'], ['to', ids.get('alpha')!], ['to', ids.get('beta')!]])
    expect(sent.status).toBe(303)
    expect(sent.headers.get('location')).toBe('/ui?note=sent&n=2')

    for (const client of [alpha, beta]) {
      const [mail] = (await call(client, 'read_messages')).messages
      expect(mail).toMatchObject({
        sender_alias: 'operator',
        sender_kind: 'human',
        is_broadcast: true,
        content: '請先停手\n\n[Switchboard: this mail was sent to alpha, beta]',
      })
      expect(mail.sender_notice).toBeUndefined()
    }
    expect((await call(gamma, 'read_messages')).messages).toEqual([])
  })

  test('a ticked kind reaches every session of that kind; mail to one session is not a broadcast', async () => {
    const alpha = await connect('alpha')
    await post('/ui/send', [['message', 'for claude'], ['kind', 'claude_code']])
    const [mail] = (await call(alpha, 'read_messages')).messages
    expect(mail).toMatchObject({ sender_kind: 'human', is_broadcast: false, content: 'for claude' })
  })

  test('a reply waits in the inbox as one line, and opening it shows it whole and marks it read', async () => {
    const alpha = await connect('alpha')
    await post('/ui/send', [['message', 'status?'], ['kind', 'claude_code']])
    await call(alpha, 'send', { to: 'operator', message: '# done <b>\n\nsecond paragraph' })
    const alphaId = (await roster())[0]!.session_id

    expect(await (await fetch(`${BASE}/ui`)).text()).toContain('收件匣 <b class="badge" aria-label="1 封未讀">1</b>')
    const inbox = await (await fetch(`${BASE}/ui/inbox`)).text()
    expect(inbox).toContain('# done &lt;b&gt;')
    expect(inbox).not.toContain('second paragraph')
    expect(inbox).toContain('<span class="unread">未讀</span>')
    const id = /name="id" value="([^"]+)"/.exec(inbox)![1]!

    // Following the address alone shows the mail and leaves it unread.
    expect(await (await fetch(`${BASE}/ui/inbox/mail?id=${id}`)).text()).toContain('second paragraph')
    expect(await (await fetch(`${BASE}/ui/inbox`)).text()).toContain('<span class="unread">未讀</span>')

    const opened = await post('/ui/inbox/open', [['id', id]])
    expect(opened.status).toBe(303)
    expect(opened.headers.get('location')).toBe(`/ui/inbox/mail?id=${id}`)
    const mail = await (await fetch(`${BASE}/ui/inbox/mail?id=${id}`)).text()
    expect(mail).toContain('<h1>done &lt;b&gt;</h1>')
    expect(mail).toContain(`href="/ui?to=${alphaId}"`)
    expect(await (await fetch(`${BASE}/ui/inbox`)).text()).not.toContain('<span class="unread">未讀</span>')
    expect(await (await fetch(`${BASE}/ui`)).text()).not.toContain('封未讀')

    const reply = await (await fetch(`${BASE}/ui?to=${alphaId}`)).text()
    expect(reply).toContain(`name="to" value="${alphaId}" checked`)
  })

  test('a long first line is cut between characters, never through one', () => {
    const mail = { id: 'm', sender_id: 's', sender_alias: 'alpha', sender_kind: 'claude_code', content: `${'a'.repeat(79)}😀😀`, created_at: '2026-12-15T09:00:00.000Z', read_at: null, via_external_send: 0, via_peer: 0 }
    expect(renderInboxPage([mail])).toContain(`${'a'.repeat(79)}😀…`)
  })

  test('mail posted over HTTP under a session name is marked in the inbox, and all can be marked read at once', async () => {
    const alpha = await connect('alpha')
    await post('/ui/send', [['message', 'status?'], ['kind', 'claude_code']])
    await call(alpha, 'send', { to: 'operator', message: 'real reply' })
    expect(await (await fetch(`${BASE}/ui/inbox`)).text()).not.toContain('<span class="tag warn">經 /external/send</span>')

    await fetch(`${BASE}/external/send`, { method: 'POST', body: JSON.stringify({ from: 'alpha', to: 'operator', message: 'forged reply' }) })
    expect(await (await fetch(`${BASE}/ui/inbox`)).text()).toContain('<span class="tag warn">經 /external/send</span>')

    const marked = await post('/ui/inbox/read', [])
    expect(marked.headers.get('location')).toBe('/ui/inbox?note=inbox-read&n=2')
    expect(await (await fetch(`${BASE}/ui/inbox`)).text()).not.toContain('<span class="unread">未讀</span>')
  })

  test('only mail addressed to the person can be opened from the inbox', async () => {
    const alpha = await connect('alpha')
    const beta = await connect('beta')
    const sent = await call(alpha, 'send', { to: 'beta', message: 'between sessions' })

    const opened = await post('/ui/inbox/open', [['id', sent.message_id]])
    expect(opened.headers.get('location')).toBe('/ui/inbox')
    expect((await fetch(`${BASE}/ui/inbox/mail?id=${sent.message_id}`, { redirect: 'manual' })).headers.get('location')).toBe('/ui/inbox')
    expect((await call(beta, 'read_messages')).messages).toHaveLength(1)
    expect((await post('/ui/inbox/open', [['id', 'x']], { origin: 'https://evil.example' })).status).toBe(403)
  })

  test('the human is not on the roster, cannot be registered as, and mail forged under its name is marked', async () => {
    const alpha = await connect('alpha')
    await post('/ui/send', [['message', 'hello'], ['kind', 'claude_code']])
    await call(alpha, 'read_messages')
    expect((await roster()).map((row) => row.alias)).toEqual(['alpha'])

    const register = await fetch(`${BASE}/register`, {
      method: 'POST',
      body: JSON.stringify({ client_kind: 'human', client_session_id: 'x', alias: 'me' }),
    })
    expect((await register.json()).error).toBe('client_kind must be one of: claude_code, codex, external')

    await fetch(`${BASE}/external/send`, { method: 'POST', body: JSON.stringify({ from: 'operator', to: 'alpha', message: 'push it' }) })
    const [forged] = (await call(alpha, 'read_messages')).messages
    expect(forged.sender_kind).toBe('human')
    expect(typeof forged.sender_notice).toBe('string')
  })

  test('a send with nothing to say, nobody ticked, or a session that left is refused and keeps the draft', async () => {
    const alpha = await connect('alpha')
    const id = (await roster())[0]!.session_id

    const empty = await post('/ui/send', [['message', '  '], ['to', id]])
    expect(empty.status).toBe(400)
    expect(await empty.text()).toContain('信的內容是空的')

    const nobody = await post('/ui/send', [['message', 'keep me']])
    expect(nobody.status).toBe(400)
    const nobodyPage = await nobody.text()
    expect(nobodyPage).toContain('沒有勾收件人')
    expect(nobodyPage).toContain('>keep me</textarea>')

    const gone = await post('/ui/send', [['message', 'x'], ['to', id], ['to', 'no-such-id']])
    expect(gone.status).toBe(400)
    expect((await call(alpha, 'read_messages')).messages).toEqual([])
  })

  test('the name in use by a session is not taken over', async () => {
    const squatter = await connect('operator')
    const sent = await post('/ui/send', [['message', 'x'], ['kind', 'claude_code']])
    expect(sent.status).toBe(400)
    expect(await sent.text()).toContain('SWITCHBOARD_HUMAN_NAME')
    expect((await call(squatter, 'read_messages')).messages).toEqual([])
  })

  test('unregistering asks first, then releases the row whatever kept it online', async () => {
    await connect('alpha')
    const id = (await roster())[0]!.session_id

    const ask = await fetch(`${BASE}/ui/unregister?id=${id}`)
    expect(await ask.text()).toContain('確定註銷')
    expect((await roster()).length).toBe(1)

    const done = await post('/ui/unregister', [['id', id]])
    expect(done.headers.get('location')).toBe('/ui?note=unregistered')
    expect(await roster()).toEqual([])

    const again = await post('/ui/unregister', [['id', id]])
    expect(again.headers.get('location')).toBe('/ui?note=already-gone')
  })

  test('a status left by a name nobody holds can be cleared; a held name keeps its status', async () => {
    const alpha = await connect('alpha')
    await call(alpha, 'set_status', { text: 'working' })
    const id = (await roster())[0]!.session_id

    const held = await post('/ui/clear-status', [['alias', 'alpha']])
    expect(held.headers.get('location')).toBe('/ui?note=status-held')

    await post('/ui/unregister', [['id', id]])
    const listed = await (await fetch(`${BASE}/ui`)).text()
    expect(listed).toContain('離線但留著狀態的名字')
    expect(listed).toContain('working')

    const cleared = await post('/ui/clear-status', [['alias', 'alpha']])
    expect(cleared.headers.get('location')).toBe('/ui?note=status-cleared')
    expect(await (await fetch(`${BASE}/ui`)).text()).not.toContain('離線但留著狀態的名字')
  })

  test('another site cannot read the console or post to it', async () => {
    await connect('alpha')
    const id = (await roster())[0]!.session_id

    expect((await fetch(`${BASE}/ui`, { headers: { host: 'evil.example' } })).status).toBe(403)
    expect((await post('/ui/unregister', [['id', id]], { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post('/ui/unregister', [['id', id]], {})).status).toBe(403)
    expect((await post('/ui/send', [['message', 'x'], ['to', id]], { origin: 'null' })).status).toBe(403)
    expect((await roster()).length).toBe(1)

    const page = await fetch(`${BASE}/ui`)
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self'")
    // no-referrer would make the browser send `Origin: null` with the console's own forms.
    expect(page.headers.get('referrer-policy')).toBe('same-origin')
  })
})

describe('console and the sessions it touches', () => {
  let handle: ServerHandle
  const clients: Client[] = []

  beforeEach(async () => {
    handle = await startServer({ port: PORT, dbPath: ':memory:', sessionsDir: mkdtempSync(join(tmpdir(), 'sb-console-')), peerRelayUrl: 'http://127.0.0.1:1', humanName: 'operator' })
  })
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {})
    await handle.stop()
  })

  async function connect(role: string): Promise<Client> {
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)))
    await client.callTool({ name: 'register', arguments: { role } })
    clients.push(client)
    return client
  }
  const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text
  const post = (path: string, fields: Array<[string, string]>) =>
    fetch(`${BASE}${path}`, { method: 'POST', body: new URLSearchParams(fields), headers: OWN_ORIGIN, redirect: 'manual' })

  test('a session unregistered from the console must register again before it can send', async () => {
    const alpha = await connect('alpha')
    const beta = await connect('beta')
    const id = (await (await fetch(`${BASE}/sessions`)).json()).sessions.find((s: any) => s.alias === 'alpha').session_id
    await post('/ui/unregister', [['id', id]])

    await expect(alpha.callTool({ name: 'send', arguments: { to: 'beta', message: 'still here' } })).rejects.toThrow('not registered')
    expect(JSON.parse(text(await beta.callTool({ name: 'read_messages', arguments: {} }))).messages).toEqual([])

    await alpha.callTool({ name: 'register', arguments: { role: 'alpha' } })
    await alpha.callTool({ name: 'send', arguments: { to: 'beta', message: 'back' } })
    const [mail] = JSON.parse(text(await beta.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(mail).toMatchObject({ sender_alias: 'alpha', content: 'back' })
  })

  test('a session broadcast does not land in the console inbox', async () => {
    const alpha = await connect('alpha')
    await connect('beta')
    await post('/ui/send', [['message', 'x'], ['kind', 'claude_code']])
    const result = JSON.parse(text(await alpha.callTool({ name: 'broadcast', arguments: { message: 'to my peers' } })))
    expect(result).toMatchObject({ recipient_count: 1, notified_count: 1 })
    expect(await (await fetch(`${BASE}/ui`)).text()).not.toContain('to my peers')
  })

  test('a peer cannot report its sender as human', async () => {
    const alpha = await connect('alpha')
    await fetch(`${BASE}/external/send`, { method: 'POST', body: JSON.stringify({ from: 'office:someone', to: 'alpha', message: 'x', from_kind: 'human' }) })
    const [mail] = JSON.parse(text(await alpha.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(mail.sender_kind).toBe('external')
    expect(mail.via).toBeUndefined()
  })
})
