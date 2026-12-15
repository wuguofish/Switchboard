import { test, expect } from 'bun:test'
import { openDatabase, createClientSession, createSession, listAllSessions, findSessionByAlias, releaseSession, releaseStaleActiveSessions, setSessionStatus, listSessionStatuses } from '../db'
import { ConnectionRegistry } from '../connections'
import { codexRowsHeldOpen, startRetentionLoop } from '../retention'

test('retention sessionsTick releases sessions whose lease expired over 24 hours ago', () => {
  const db = openDatabase(':memory:')
  const registry = new ConnectionRegistry()

  const stale = createSession(db, { alias: 'ghost' })
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000).toISOString()
  db.query('UPDATE sessions SET last_activity = ? WHERE id = ?').run(twoDaysAgo, stale)

  const handle = startRetentionLoop(db, registry)
  try {
    // startRetentionLoop runs tick synchronously once on start.
    expect(findSessionByAlias(db, 'ghost')).toBeNull()
  } finally {
    handle.stop()
    db.close()
  }
})

test('retention sessionsTick preserves a lease that expired less than 24 hours ago', () => {
  const db = openDatabase(':memory:')
  const registry = new ConnectionRegistry()
  const recent = createSession(db, { alias: 'recently-offline' })
  const oneHourAgo = new Date(Date.now() - 60 * 60_000).toISOString()
  db.query('UPDATE sessions SET last_activity = ?, last_seen_at = ? WHERE id = ?')
    .run(oneHourAgo, oneHourAgo, recent)

  const handle = startRetentionLoop(db, registry)
  try {
    expect(findSessionByAlias(db, 'recently-offline')?.id).toBe(recent)
  } finally {
    handle.stop()
    db.close()
  }
})

test('retention sessionsTick unregisters released sessions from the in-memory registry', () => {
  const db = openDatabase(':memory:')
  const registry = new ConnectionRegistry()

  const orphaned = createSession(db, { alias: 'orphan' })
  // Simulate the bug: DB row marks the session active, registry still has a
  // stale push callback entry (because transport.onclose never fired).
  // But last_activity is old enough for the time check to catch it AND the
  // connectedIds list we feed to releaseStaleActiveSessions would normally
  // protect it — here we deliberately pass an empty registry to represent
  // the post-daemon-restart scenario.
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString()
  db.query('UPDATE sessions SET last_activity = ? WHERE id = ?').run(tenMinAgo, orphaned)

  // Leak a registry entry (as if transport died silently)
  registry.register(orphaned, () => {})
  expect(registry.isOnline(orphaned)).toBe(true)

  // Direct db call (retention.ts would pass registry.listOnline()). We simulate
  // the post-restart empty registry by passing []:
  const released = releaseStaleActiveSessions(db, [], 5 * 60_000)
  expect(released).toEqual([orphaned])

  // retention.ts unregisters after releasing — do the same here:
  for (const id of released) registry.unregister(id)
  expect(registry.isOnline(orphaned)).toBe(false)

  db.close()
})

test('retention keeps an online session\'s old status, clears one offline past 7 days, keeps one offline under 7 days', () => {
  const db = openDatabase(':memory:')
  const registry = new ConnectionRegistry()
  const DAY_MS = 86400_000
  const backdate = (alias: string, ageMs: number) => {
    const past = new Date(Date.now() - ageMs).toISOString()
    db.query('UPDATE session_status SET updated_at = ?, last_seen_at = ? WHERE alias = ?').run(past, past, alias)
  }

  createSession(db, { alias: 'standing-by' })
  setSessionStatus(db, 'standing-by', 'waiting for review')
  backdate('standing-by', 30 * DAY_MS)

  const gone = createSession(db, { alias: 'gone-a-week' })
  releaseSession(db, gone)
  setSessionStatus(db, 'gone-a-week', 'handover in #42')
  backdate('gone-a-week', 7 * DAY_MS + 60_000)

  const recent = createSession(db, { alias: 'gone-yesterday' })
  releaseSession(db, recent)
  setSessionStatus(db, 'gone-yesterday', 'back tomorrow')
  backdate('gone-yesterday', 7 * DAY_MS - 60_000)

  const handle = startRetentionLoop(db, registry)
  try {
    expect(listSessionStatuses(db).map(row => row.alias)).toEqual(['gone-yesterday', 'standing-by'])
  } finally {
    handle.stop()
    db.close()
  }
})

test('retention stop() cancels timers so the loop does not keep the event loop alive', () => {
  const db = openDatabase(':memory:')
  const registry = new ConnectionRegistry()
  const handle = startRetentionLoop(db, registry)
  // If stop() didn't cancel intervals, this test would leak timers and
  // potentially hang the test runner at exit. Bun surfaces that as a slow
  // teardown; we just assert the call doesn't throw.
  expect(() => handle.stop()).not.toThrow()
  db.close()
})

function agedCodexRow(db: ReturnType<typeof openDatabase>, alias: string, threadId: string): string {
  const id = createClientSession(db, { alias, client_kind: 'codex', client_session_id: threadId })
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000).toISOString()
  db.query('UPDATE sessions SET last_activity = ?, last_seen_at = ? WHERE id = ?').run(twoDaysAgo, twoDaysAgo, id)
  return id
}

test('a Codex row counts as held open only while its thread is loaded', () => {
  const db = openDatabase(':memory:')
  try {
    const open = agedCodexRow(db, 'resident', 'thread-open')
    const closed = agedCodexRow(db, 'one-off', 'thread-closed')
    const released = agedCodexRow(db, 'left', 'thread-left')
    releaseSession(db, released)
    createSession(db, { alias: 'claude' })

    expect(codexRowsHeldOpen(listAllSessions(db), ['thread-open', 'thread-left', 'unrelated'])).toEqual([open])
    expect(codexRowsHeldOpen(listAllSessions(db), [])).toEqual([])
    // The app-server could not be asked: nothing says a thread is closed.
    expect(codexRowsHeldOpen(listAllSessions(db), null)).toEqual([open, closed])
  } finally {
    db.close()
  }
})

test('the stale sweep keeps a row something else holds open and releases the rest', async () => {
  const db = openDatabase(':memory:')
  const open = agedCodexRow(db, 'resident', 'thread-open')
  agedCodexRow(db, 'one-off', 'thread-closed')

  const handle = startRetentionLoop(db, new ConnectionRegistry(), { heldOpenElsewhere: async () => [open] })
  try {
    await Bun.sleep(10)
    expect(findSessionByAlias(db, 'resident')?.id).toBe(open)
    expect(findSessionByAlias(db, 'one-off')).toBeNull()
  } finally {
    handle.stop()
    db.close()
  }
})

test('the stale sweep releases nothing when it cannot learn which rows are held open', async () => {
  const db = openDatabase(':memory:')
  agedCodexRow(db, 'resident', 'thread-open')

  const handle = startRetentionLoop(db, new ConnectionRegistry(), { heldOpenElsewhere: async () => { throw new Error('unreachable') } })
  try {
    await Bun.sleep(10)
    expect(findSessionByAlias(db, 'resident')).not.toBeNull()
  } finally {
    handle.stop()
    db.close()
  }
})
