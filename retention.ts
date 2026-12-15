import type { Database } from 'bun:sqlite'
import {
  deleteExpiredMessages,
  deleteExpiredStatuses,
  deleteStaleSessionRows,
  markHeldStatusesSeen,
  releaseStaleActiveSessions,
} from './db'
import type { ConnectionRegistry } from './connections'
import type { SessionRow } from './types'

const ONE_HOUR_MS = 60 * 60 * 1000
const STALE_SESSION_THRESHOLD_MS = 24 * ONE_HOUR_MS
const SESSION_ROW_RETENTION_DAYS = 30

export interface RetentionHandle {
  stop(): void
}

/**
 * The Codex rows whose thread somebody still has open. A Codex thread shows no
 * activity here between mails, so the app-server's word that the thread is
 * loaded stands in for it, as a Claude Code session's file does for its row.
 * `loadedThreadIds` is null when the app-server could not be asked: then no
 * Codex row is known to be closed, and all of them are kept.
 */
export function codexRowsHeldOpen(rows: SessionRow[], loadedThreadIds: string[] | null): string[] {
  const loaded = loadedThreadIds === null ? null : new Set(loadedThreadIds)
  return rows
    .filter((row) => row.released_at === null && row.client_kind === 'codex')
    .filter((row) => loaded === null || (row.client_session_id !== null && loaded.has(row.client_session_id)))
    .map((row) => row.id)
}

export function startRetentionLoop(
  db: Database,
  registry: ConnectionRegistry,
  opts: {
    /** Ids of rows held open by something this daemon has no connection to; they are not released as stale. */
    heldOpenElsewhere?: () => Promise<string[]>
  } = {},
): RetentionHandle {
  const messagesTick = () => {
    try {
      const deleted = deleteExpiredMessages(db)
      if (deleted > 0) {
        process.stderr.write(`switchboard: retention deleted ${deleted} messages\n`)
      }
    } catch (err) {
      process.stderr.write(`switchboard: messages retention error: ${err}\n`)
    }
  }

  let stopped = false

  const releaseStale = (heldOpenElsewhere: string[]) => {
    if (stopped) return
    try {
      const released = releaseStaleActiveSessions(
        db,
        [...registry.listOnline(), ...heldOpenElsewhere],
        STALE_SESSION_THRESHOLD_MS,
      )
      if (released.length > 0) {
        for (const id of released) registry.unregister(id)
        process.stderr.write(
          `switchboard: retention released ${released.length} stale session(s)\n`,
        )
      }
    } catch (err) {
      process.stderr.write(`switchboard: sessions retention error: ${err}\n`)
    }
  }

  const sessionsTick = () => {
    if (!opts.heldOpenElsewhere) return releaseStale([])
    opts.heldOpenElsewhere().then(releaseStale, (err) => {
      process.stderr.write(`switchboard: sessions retention skipped, could not tell which rows are held open: ${err}\n`)
    })
  }

  const staleRowsTick = () => {
    try {
      const deleted = deleteStaleSessionRows(db, SESSION_ROW_RETENTION_DAYS)
      if (deleted > 0) {
        process.stderr.write(`switchboard: retention deleted ${deleted} session row(s)
`)
      }
    } catch (err) {
      process.stderr.write(`switchboard: session rows retention error: ${err}
`)
    }
  }

  const statusesTick = () => {
    try {
      markHeldStatusesSeen(db)
      const deleted = deleteExpiredStatuses(db)
      if (deleted > 0) {
        process.stderr.write(`switchboard: retention deleted ${deleted} status(es)\n`)
      }
    } catch (err) {
      process.stderr.write(`switchboard: statuses retention error: ${err}\n`)
    }
  }

  // Run once immediately, then schedule periodic ticks.
  messagesTick()
  sessionsTick()
  staleRowsTick()
  statusesTick()
  const messagesTimer = setInterval(messagesTick, ONE_HOUR_MS)
  const staleRowsTimer = setInterval(staleRowsTick, ONE_HOUR_MS)
  const sessionsTimer = setInterval(sessionsTick, 2 * ONE_HOUR_MS)
  const statusesTimer = setInterval(statusesTick, ONE_HOUR_MS)
  return {
    stop() {
      stopped = true
      clearInterval(messagesTimer)
      clearInterval(staleRowsTimer)
      clearInterval(sessionsTimer)
      clearInterval(statusesTimer)
    },
  }
}
