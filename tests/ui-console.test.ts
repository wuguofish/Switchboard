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
    expect(draft).toEqual({ message: '  hi\nthere  ', session_ids: ['a', 'b'], kinds: ['codex'] })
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

  test('a peer can report its sender as human with via="peer", while local /external/send under human still carries sender_notice', async () => {
    const alpha = await connect('alpha')
    await post('/ui/send', [['message', 'init'], ['kind', 'claude_code']])
    await alpha.callTool({ name: 'read_messages', arguments: {} })

    await fetch(`${BASE}/external/send`, { method: 'POST', body: JSON.stringify({ from: 'office:remote-operator', to: 'alpha', message: 'from remote console', from_kind: 'human' }) })
    const [remoteHuman] = JSON.parse(text(await alpha.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(remoteHuman).toMatchObject({
      sender_alias: 'office:remote-operator',
      sender_kind: 'human',
      via: 'peer',
      content: 'from remote console',
    })
    expect(remoteHuman.sender_notice).toBeUndefined()

    await fetch(`${BASE}/external/send`, { method: 'POST', body: JSON.stringify({ from: 'operator', to: 'alpha', message: 'local spoof', from_kind: 'human' }) })
    const [localSpoof] = JSON.parse(text(await alpha.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(localSpoof.sender_kind).toBe('human')
    expect(localSpoof.via).toBeUndefined()
    expect(typeof localSpoof.sender_notice).toBe('string')
  })
})

describe('cross-machine console flows', () => {
  const PEER_PORT = 19952
  const PEER_BASE = `http://127.0.0.1:${PEER_PORT}`
  const PEER_ORIGIN = { origin: PEER_BASE }
  let handle: ServerHandle
  const clients: Client[] = []

  let knownPeersAnswer: () => Response
  let peerSessionsAnswer: (peer: string) => Promise<Response> | Response
  let peerSendAnswer: (body: { to_peer: string; to_alias: string; from_alias: string; from_kind?: string; content: string }) => Promise<Response> | Response
  let relaySent: Array<{ to_peer: string; to_alias: string; from_alias: string; from_kind?: string; content: string }>

  beforeEach(async () => {
    relaySent = []
    knownPeersAnswer = () => Response.json({ self: 'office', peers: ['home', 'ingest'] })
    peerSessionsAnswer = (peer: string) => {
      if (peer === 'home') {
        return Response.json({
          peer: 'home',
          sessions: [
            { alias: 'docs writer, v2:sub', client_kind: 'codex', online: true, last_activity: '2026-12-16T12:30:00+08:00', status: '整理文件中' },
            { alias: 'release-bot', client_kind: 'claude_code', online: true, last_activity: '' },
          ],
        })
      }
      return Response.json({ error: `peer ${peer} refused the query (HTTP 404)` }, { status: 502 })
    }
    peerSendAnswer = (body) => Response.json({
      ok: true,
      envelope_id: `env-${relaySent.length}`,
      peer: body.to_peer,
      remote: { switchboard: { message_id: `msg-${relaySent.length}`, delivered_notification: true } },
    })

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input))
      if (u.pathname === '/peer/peers') return knownPeersAnswer()
      if (u.pathname === '/peer/sessions') return await peerSessionsAnswer(u.searchParams.get('peer') ?? '')
      if (u.pathname === '/peer/send') {
        const parsed = JSON.parse(String(init?.body ?? '{}'))
        relaySent.push(parsed)
        return await peerSendAnswer(parsed)
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    handle = await startServer({
      port: PEER_PORT,
      dbPath: ':memory:',
      sessionsDir: mkdtempSync(join(tmpdir(), 'sb-console-peer-')),
      peerRelayUrl: 'http://gw',
      humanName: 'operator',
      fetchImpl,
    })
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {})
    await handle.stop()
  })

  async function connect(role: string): Promise<Client> {
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${PEER_BASE}/mcp`)))
    await client.callTool({ name: 'register', arguments: { role } })
    clients.push(client)
    return client
  }

  const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text
  const post = (path: string, fields: Array<[string, string]>, headers: Record<string, string> = PEER_ORIGIN) =>
    fetch(`${PEER_BASE}${path}`, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })

  test('can send across machines even when zero local sessions are registered', async () => {
    const page = await (await fetch(`${PEER_BASE}/ui`)).text()
    expect(page).toContain('載入 home 名冊')
    expect(page).toContain('載入 ingest 名冊')
    expect(page).toContain('名冊上目前沒有本機 session')

    const sent = await post('/ui/send', [['message', '跨機測試'], ['peer_extra', 'home:docs writer, v2:sub']])
    expect(sent.status).toBe(303)
    expect(sent.headers.get('location')).toBe('/ui?note=sent&n=1')
    expect(relaySent).toEqual([{
      to_peer: 'home',
      to_alias: 'docs writer, v2:sub',
      from_alias: 'operator',
      from_kind: 'human',
      content: '跨機測試',
    }])
  })

  test('POST /ui/peers loads and hides remote rosters while preserving the draft, and enforces same-origin', async () => {
    await connect('local-alpha')
    const localId = (await (await fetch(`${PEER_BASE}/sessions`)).json()).sessions[0].session_id

    expect((await post('/ui/peers', [['load_peer', 'home']], { origin: 'https://evil.example' })).status).toBe(403)

    // Load home while holding an indented draft + local tick
    const indentedMessage = '    const x = 1\r\n  const y = 2'
    const loadedHome = await post('/ui/peers', [
      ['message', indentedMessage],
      ['to', localId],
      ['peer_extra', 'cabin:manual peer'],
      ['load_peer', 'home'],
    ])
    expect(loadedHome.status).toBe(200)
    const homeHtml = await loadedHome.text()
    expect(homeHtml).toContain('>    const x = 1\n  const y = 2</textarea>')
    expect(homeHtml).toContain(`name="to" value="${localId}" checked`)
    expect(homeHtml).toContain('>cabin:manual peer</textarea>')
    expect(homeHtml).toContain('name="peer_to" value="home:docs writer, v2:sub"')
    expect(homeHtml).toContain('整理文件中')

    // Load send-only peer ingest while keeping home ticked: ingest shows a calm inline notice, home stays ticked!
    const loadedBoth = await post('/ui/peers', [
      ['message', '    const x = 1\n  const y = 2'],
      ['to', localId],
      ['loaded_peer', 'home'],
      ['peer_to', 'home:docs writer, v2:sub'],
      ['load_peer', 'ingest'],
    ])
    expect(loadedBoth.status).toBe(200)
    const bothHtml = await loadedBoth.text()
    expect(bothHtml).toContain('name="peer_to" value="home:docs writer, v2:sub" checked')
    expect(bothHtml).toContain('查不到 <strong>ingest</strong> 的線上名冊')

    // Hiding home removes home's roster and visibly moves the ticked recipient into peer_extra so it is never lost
    const hiddenHome = await post('/ui/peers', [
      ['message', '    const x = 1\n  const y = 2'],
      ['loaded_peer', 'home'],
      ['loaded_peer', 'ingest'],
      ['peer_to', 'home:docs writer, v2:sub'],
      ['hide_peer', 'home'],
    ])
    const hiddenHtml = await hiddenHome.text()
    expect(hiddenHtml).not.toContain('name="peer_to" value="home:docs writer, v2:sub"')
    expect(hiddenHtml).toContain('>home:docs writer, v2:sub</textarea>')
    expect(hiddenHtml).toContain('>    const x = 1\n  const y = 2</textarea>')
  })

  test('kind group-pick stays local-only, and cross-machine fields force relay even when a local alias matches', async () => {
    const collidingLocal = await connect('home:release-bot')

    // Ticking kind=claude_code reaches local sessions only, never remote ones
    const localKindSend = await post('/ui/send', [
      ['message', '只給本機'],
      ['kind', 'claude_code'],
      ['loaded_peer', 'home'],
    ])
    expect(localKindSend.status).toBe(303)
    expect(relaySent).toHaveLength(0)
    const [localMail] = JSON.parse(text(await collidingLocal.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(localMail.content).toBe('只給本機')

    // Putting home:release-bot in peer_to + peer_extra deduplicates and forces relayToPeer without touching the local row
    const remoteSend = await post('/ui/send', [
      ['message', '強制送遠端'],
      ['peer_to', 'home:release-bot'],
      ['peer_extra', 'home:release-bot\r\n'],
    ])
    expect(remoteSend.status).toBe(303)
    expect(sentCountFromLocation(remoteSend.headers.get('location'))).toBe(1)
    expect(relaySent).toHaveLength(1)
    expect(relaySent[0]).toMatchObject({ to_peer: 'home', to_alias: 'release-bot', content: '強制送遠端' })
    expect(JSON.parse(text(await collidingLocal.callTool({ name: 'read_messages', arguments: {} }))).messages).toEqual([])
  })

  test('malformed peer_extra aborts pre-flight with zero local or remote deliveries and keeps the draft', async () => {
    const local = await connect('alpha')
    const localId = (await (await fetch(`${PEER_BASE}/sessions`)).json()).sessions[0].session_id

    const res = await post('/ui/send', [
      ['message', '先不要寄'],
      ['to', localId],
      ['peer_extra', 'home:docs writer, v2:sub\nnot-a-peer-address'],
    ])
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain('not-a-peer-address')
    expect(html).toContain('>先不要寄</textarea>')
    expect(relaySent).toHaveLength(0)
    expect(JSON.parse(text(await local.callTool({ name: 'read_messages', arguments: {} }))).messages).toEqual([])
  })

  test('mixed send separates delivered, definitely refused, and uncertain timeouts, keeping only definite failures in the retry draft', async () => {
    const local = await connect('alpha')
    const localId = (await (await fetch(`${PEER_BASE}/sessions`)).json()).sessions[0].session_id

    peerSendAnswer = (body) => {
      if (body.to_alias === 'ok-peer') {
        return Response.json({ ok: true, envelope_id: 'env-ok', peer: 'home', remote: { switchboard: { message_id: 'msg-ok', delivered_notification: true } } })
      }
      if (body.to_alias === 'missing-peer') {
        return Response.json({
          error: 'peer home refused the envelope (HTTP 404)',
          detail: { error: 'switchboard refused the message', detail: { error: 'unknown target: missing-peer' } },
        }, { status: 502 })
      }
      return Response.json({ error: 'peer home unreachable: The operation timed out.' }, { status: 502 })
    }

    const res = await post('/ui/send', [
      ['message', '三態混合測試'],
      ['to', localId],
      ['loaded_peer', 'home'],
      ['peer_to', 'home:ok-peer'],
      ['peer_extra', 'home:missing-peer\nhome:slow-peer'],
    ])
    expect(res.status).toBe(502)
    const html = await res.text()

    // Local recipient got the message with the full intended recipient list
    const [mail] = JSON.parse(text(await local.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(mail.content).toBe('三態混合測試\n\n[Switchboard: this mail was sent to alpha, home:ok-peer, home:missing-peer, home:slow-peer]')

    // Report shows all three buckets
    expect(html).toContain('已送達（2 位）')
    expect(html).toContain('alpha、home:ok-peer')
    expect(html).toContain('確定未送達（1 位')
    expect(html).toContain('home:missing-peer')
    expect(html).toContain('unknown target: missing-peer')
    expect(html).toContain('結果不明（1 位')
    expect(html).toContain('home:slow-peer')

    // Retry draft keeps the clean original message (no recipient trailer) and ONLY home:missing-peer
    expect(html).toContain('>三態混合測試</textarea>')
    expect(html).not.toContain('>[Switchboard:')
    expect(html).not.toMatch(/<input\b[^>]*\bchecked\b/i)
    expect(html).toContain('>home:missing-peer</textarea>')
    expect(html).not.toContain('>home:missing-peer\nhome:slow-peer</textarea>')
  })

  test('inbox enables one-click cross-machine reply only for via_peer===1 and blocks unverified /external/send spoofing', async () => {
    const local = await connect('alpha')
    // Ensure human row exists
    await post('/ui/send', [['message', 'boot'], ['kind', 'claude_code']])
    await local.callTool({ name: 'read_messages', arguments: {} })

    // 1) Authentic cross-machine mail with spaces in alias -> one-click reply pre-ticks loaded card (and falls back to peer_extra when offline)
    const onlineId = (await (await fetch(`${PEER_BASE}/external/send`, {
      method: 'POST',
      body: JSON.stringify({ from: 'home:docs writer, v2:sub', to: 'operator', message: '跨機回報', from_kind: 'codex' }),
    })).json() as { message_id: string }).message_id
    // 2) Cross-machine mail from a session that is currently idle/offline on home
    const sleepingId = (await (await fetch(`${PEER_BASE}/external/send`, {
      method: 'POST',
      body: JSON.stringify({ from: 'home:sleeping codex', to: 'operator', message: '我先睡了', from_kind: 'codex' }),
    })).json() as { message_id: string }).message_id
    // 3) Legacy / send-only notification without from_kind (via_peer === 0)
    const webhookId = (await (await fetch(`${PEER_BASE}/external/send`, {
      method: 'POST',
      body: JSON.stringify({ from: 'ingest:webhook', to: 'operator', message: '單向通知' }),
    })).json() as { message_id: string }).message_id
    // 4) Unverified local /external/send spoofing local session 'alpha'
    const spoofId = (await (await fetch(`${PEER_BASE}/external/send`, {
      method: 'POST',
      body: JSON.stringify({ from: 'alpha', to: 'operator', message: '偽造本機同伴' }),
    })).json() as { message_id: string }).message_id

    const spoofPage = await (await fetch(`${PEER_BASE}/ui/inbox/mail?id=${spoofId}`)).text()
    expect(spoofPage).toContain('署名未經驗證，不提供一鍵回信')
    expect(spoofPage).not.toContain('href="/ui?to=')

    const webhookPage = await (await fetch(`${PEER_BASE}/ui/inbox/mail?id=${webhookId}`)).text()
    expect(webhookPage).toContain('署名未經驗證，不提供一鍵回信')
    expect(webhookPage).not.toContain('跨機回信給')

    const sleepingMailPage = await (await fetch(`${PEER_BASE}/ui/inbox/mail?id=${sleepingId}`)).text()
    expect(sleepingMailPage).toContain('跨機回信給 home:sleeping codex')
    const sleepingHref = /href="(\/ui\?peer=home&amp;peer_to=[^"]+)"/.exec(sleepingMailPage)![1]!.replaceAll('&amp;', '&')
    const sleepingConsole = await (await fetch(`${PEER_BASE}${sleepingHref}`)).text()
    // Not in online cards, so it falls back into peer_extra textarea automatically!
    expect(sleepingConsole).toContain('>home:sleeping codex</textarea>')

    const onlineMailPage = await (await fetch(`${PEER_BASE}/ui/inbox/mail?id=${onlineId}`)).text()
    expect(onlineMailPage).toContain('跨機回信給 home:docs writer, v2:sub')
    const onlineHref = /href="(\/ui\?peer=home&amp;peer_to=[^"]+)"/.exec(onlineMailPage)![1]!.replaceAll('&amp;', '&')
    const onlineConsole = await (await fetch(`${PEER_BASE}${onlineHref}`)).text()
    expect(onlineConsole).toContain('name="peer_to" value="home:docs writer, v2:sub" checked')
  })

  test('escapes hostile HTML from remote peer rosters and gateway errors', async () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>'
    peerSessionsAnswer = () => Response.json({
      peer: 'home',
      sessions: [{ alias: xss, client_kind: xss, online: true, last_activity: 'not-a-date', status: xss }],
    })
    peerSendAnswer = () => Response.json({ error: `refused (HTTP 404): ${xss}` }, { status: 502 })

    const rosterRes = await post('/ui/peers', [['load_peer', 'home']])
    const rosterHtml = await rosterRes.text()
    expect(rosterHtml).not.toContain('<script>')
    expect(rosterHtml).not.toContain('<img')

    const sendRes = await post('/ui/send', [['message', 'hi'], ['peer_extra', `home:${xss}`]])
    const sendHtml = await sendRes.text()
    expect(sendHtml).not.toContain('<script>')
    expect(sendHtml).not.toContain('<img')
  })

  test('newline-bearing addresses cannot split into two recipients via cards, /ui/peers, 400 drafts, or inbox reply links', async () => {
    // 1) Remote roster session with embedded newline is dropped before rendering cards
    peerSessionsAnswer = () => Response.json({
      peer: 'home',
      sessions: [
        { alias: 'clean-worker', client_kind: 'codex', online: true, last_activity: '' },
        { alias: 'alice\nhome:bob', client_kind: 'codex', online: true, last_activity: '' },
      ],
    })
    const loadedHtml = await (await post('/ui/peers', [['load_peer', 'home']])).text()
    expect(loadedHtml).toContain('value="home:clean-worker"')
    expect(loadedHtml).not.toContain('alice')
    expect(loadedHtml).not.toContain('home:bob')

    // 2) Crafted peer_to with newline on POST /ui/peers warns and never populates peer_extra as two lines
    const peersPost = await post('/ui/peers', [
      ['message', 'draft'],
      ['peer_to', 'home:alice\nhome:bob'],
      ['load_peer', 'home'],
    ])
    const peersPostHtml = await peersPost.text()
    expect(peersPostHtml).toContain('跨機收件人格式不對，已略過')
    expect(peersPostHtml).not.toContain('>home:alice\nhome:bob</textarea>')
    expect(peersPostHtml).toContain('placeholder="例如：&#10;home:docs-writer&#10;office:release bot"></textarea>')

    // 3) Crafted peer_to with newline on POST /ui/send returns 400 and never populates peer_extra as two lines
    const sendPost = await post('/ui/send', [
      ['message', 'draft'],
      ['peer_to', 'home:alice\nhome:bob'],
    ])
    expect(sendPost.status).toBe(400)
    const sendPostHtml = await sendPost.text()
    expect(sendPostHtml).toContain('格式不對')
    expect(sendPostHtml).not.toContain('>home:alice\nhome:bob</textarea>')
    expect(sendPostHtml).toContain('placeholder="例如：&#10;home:docs-writer&#10;office:release bot"></textarea>')
    expect(relaySent).toHaveLength(0)

    // 4) Mail in the inbox whose sender_alias contains a newline never renders a reply link
    const local = await connect('alpha')
    await post('/ui/send', [['message', 'boot'], ['kind', 'claude_code']])
    await local.callTool({ name: 'read_messages', arguments: {} })
    const badFromRes = await fetch(`${PEER_BASE}/external/send`, {
      method: 'POST',
      body: JSON.stringify({ from: 'home:alice\nhome:bob', to: 'operator', message: 'hi', from_kind: 'codex' }),
    })
    const badFromId = ((await badFromRes.json()) as { message_id: string }).message_id
    const badMailHtml = await (await fetch(`${PEER_BASE}/ui/inbox/mail?id=${badFromId}`)).text()
    expect(badMailHtml).not.toContain('跨機回信給')
    expect(badMailHtml).not.toContain('href="/ui?peer=')
  })

  test('/external/send still returns HTTP 200 with message_id when post-insert wake throws', async () => {
    const WAKE_PORT = 19953
    const WAKE_BASE = `http://127.0.0.1:${WAKE_PORT}`
    let throwOnWake = false
    const wakeHandle = await startServer({
      port: WAKE_PORT,
      dbPath: ':memory:',
      sessionsDir: mkdtempSync(join(tmpdir(), 'sb-wake-throw-')),
      peerRelayUrl: 'http://127.0.0.1:1',
      codexClient: {
        async startThread() { return 'th-1' },
        async startTurn() {},
        async threadName() {
          if (throwOnWake) throw new Error('boom inside post-insert wake')
          return null
        },
        async loadedThreadIds() { return [] },
        releaseThread() {},
        stop() {},
      },
    })
    const codexPeer = new Client({ name: 'codex-peer', version: '0' })
    try {
      await codexPeer.connect(new StreamableHTTPClientTransport(new URL(`${WAKE_BASE}/mcp`)))
      await codexPeer.callTool({
        name: 'register',
        arguments: { role: 'codex-target', client_kind: 'codex', client_session_id: 'th-target' },
      })
      throwOnWake = true

      const res = await fetch(`${WAKE_BASE}/external/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'home:sender', to: 'codex-target', message: 'stored despite wake throw', from_kind: 'claude_code' }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { message_id: string; delivered_notification: boolean }
      expect(typeof body.message_id).toBe('string')
      expect(body.message_id.length).toBeGreaterThan(0)
      expect(body.delivered_notification).toBe(false)

      const unread = JSON.parse(text(await codexPeer.callTool({ name: 'read_messages', arguments: {} }))).messages
      expect(unread).toHaveLength(1)
      expect(unread[0]).toMatchObject({
        id: body.message_id,
        sender_alias: 'home:sender',
        sender_kind: 'claude_code',
        via: 'peer',
        content: 'stored despite wake throw',
      })
    } finally {
      await codexPeer.close().catch(() => {})
      await wakeHandle.stop()
    }
  })
})

function sentCountFromLocation(location: string | null): number {
  if (!location) return -1
  return Number(new URL(`http://127.0.0.1${location}`).searchParams.get('n'))
}
