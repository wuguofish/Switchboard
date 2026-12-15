import { test, expect, beforeEach, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { openDatabase, createClientSession, createSession, insertBroadcast, insertMessage, fetchUnreadForRecipient, markMessagesRead, releaseSession } from '../db'
import { handleRecentMailPage, listRecentMail, renderRecentMailPage } from '../ui-messages'

let db: Database

beforeEach(() => {
  db = openDatabase(':memory:')
})

afterEach(() => {
  db.close()
})

/** Gives each message its own second so the order under test is the order sent. */
function sendAt(second: number, input: Parameters<typeof insertMessage>[1]): string {
  const id = insertMessage(db, input)
  db.query('UPDATE messages SET created_at = ? WHERE id = ?').run(`2026-12-15T09:00:${String(second).padStart(2, '0')}.000Z`, id)
  return id
}

function page(host = '127.0.0.1:9876', method = 'GET'): Response {
  return handleRecentMailPage(new Request('http://127.0.0.1:9876/ui/messages', { method, headers: { host } }), db)
}

test('lists mail newest first with who sent it and who it went to', () => {
  const ayu = createSession(db, { alias: 'ayu' })
  const kui = createClientSession(db, { alias: 'kui', client_kind: 'codex', client_session_id: 'thread-1' })
  sendAt(1, { sender_id: ayu, recipient_id: kui, broadcast_id: null, content: 'first' })
  sendAt(2, { sender_id: kui, recipient_id: ayu, broadcast_id: null, content: 'second', via_external_send: true })

  expect(listRecentMail(db)).toMatchObject([
    { content: 'second', sender_alias: 'kui', sender_kind: 'codex', via_external_send: true, is_broadcast: false, recipients: [{ alias: 'ayu', kind: 'claude_code', read_at: null }] },
    { content: 'first', sender_alias: 'ayu', sender_kind: 'claude_code', via_external_send: false, recipients: [{ alias: 'kui', kind: 'codex' }] },
  ])
})

test('cross-machine mail shows the kind the other machine reported', () => {
  const remote = createClientSession(db, { alias: 'office:desk', client_kind: 'external', client_session_id: null })
  const ayu = createSession(db, { alias: 'ayu' })
  sendAt(1, { sender_id: remote, recipient_id: ayu, broadcast_id: null, content: 'old gateway', via_external_send: true })
  sendAt(2, { sender_id: remote, recipient_id: ayu, broadcast_id: null, content: 'new gateway', via_external_send: true, from_kind: 'claude_code' })

  expect(listRecentMail(db)).toMatchObject([
    { content: 'new gateway', sender_kind: 'claude_code', via_peer: true },
    { content: 'old gateway', sender_kind: 'external', via_peer: false },
  ])
  expect(renderRecentMailPage(listRecentMail(db))).toContain('跨機')
})

test('a broadcast counts as one item and lists every recipient', () => {
  const ayu = createSession(db, { alias: 'ayu' })
  const others = ['b', 'c', 'd'].map((alias) => createSession(db, { alias }))
  sendAt(1, { sender_id: others[0]!, recipient_id: ayu, broadcast_id: null, content: 'before' })
  insertBroadcast(db, { sender_id: ayu, recipient_ids: others, content: 'to everyone' })

  const mails = listRecentMail(db, 1)
  expect(mails).toHaveLength(1)
  expect(mails[0]).toMatchObject({ content: 'to everyone', is_broadcast: true })
  expect(mails[0]!.recipients.map((recipient) => recipient.alias)).toEqual(['b', 'c', 'd'])
})

test('keeps only the newest items up to the limit', () => {
  const ayu = createSession(db, { alias: 'ayu' })
  const kui = createSession(db, { alias: 'kui' })
  for (let second = 0; second < 35; second++) {
    sendAt(second, { sender_id: ayu, recipient_id: kui, broadcast_id: null, content: `mail ${second}` })
  }
  const mails = listRecentMail(db)
  expect(mails).toHaveLength(30)
  expect(mails[0]!.content).toBe('mail 34')
  expect(mails[29]!.content).toBe('mail 5')
})

test('looking at the page leaves unread mail unread', () => {
  const ayu = createSession(db, { alias: 'ayu' })
  const kui = createSession(db, { alias: 'kui' })
  insertMessage(db, { sender_id: ayu, recipient_id: kui, broadcast_id: null, content: 'still unread' })
  expect(page().status).toBe(200)
  expect(fetchUnreadForRecipient(db, kui)).toHaveLength(1)
})

test('shows read state, and a released name as released', async () => {
  const ayu = createSession(db, { alias: 'ayu' })
  const kui = createSession(db, { alias: 'kui' })
  const id = insertMessage(db, { sender_id: ayu, recipient_id: kui, broadcast_id: null, content: 'hello' })
  markMessagesRead(db, [id])
  releaseSession(db, ayu)

  const html = await page().text()
  expect(html).toContain('名字已釋放')
  expect(html).toContain('<b aria-label="已讀">✓</b> ')
  expect(html).not.toContain('未讀')
})

test('mail content and names reach the page as text, never as markup', async () => {
  const evil = createSession(db, { alias: '<img src=x onerror=alert(1)>' })
  const kui = createSession(db, { alias: 'kui' })
  insertMessage(db, { sender_id: evil, recipient_id: kui, broadcast_id: null, content: '</pre><script>alert("x")</script>&amp;' })

  const res = page()
  const html = await res.text()
  expect(html).not.toContain('<script')
  expect(html).not.toContain('<img')
  // Markdown reads `&amp;` as the character it names, so it shows as one ampersand.
  expect(html).toContain('<p>&lt;/pre&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;</p>')
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'")
})

test('answers only a browser that addressed this machine literally, and only GET', () => {
  expect(page('127.0.0.1:9876').status).toBe(200)
  expect(page('localhost:9876').status).toBe(200)
  expect(page('[::1]:9876').status).toBe(200)
  expect(page('evil.example:9876').status).toBe(403)
  expect(page('127.0.0.1.evil.example').status).toBe(403)
  expect(page('127.0.0.1:9876', 'POST').status).toBe(405)
})

test('an empty database says so', () => {
  expect(renderRecentMailPage([])).toContain('資料庫裡目前沒有信')
})
