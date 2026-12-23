/**
 * A Claude Code session's Switchboard alias is its session name: the name
 * ListAgents shows and the user sets with /rename. Claude Code keeps that
 * name in ~/.claude/sessions/<pid>.json next to the session id, so the daemon
 * reads it from there and follows renames instead of asking Claude to pick a
 * role and keep it in sync by hand.
 *
 * A session that nobody has named yet carries the first eight characters of
 * its id as a placeholder; that is not a name and is never mirrored.
 */
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { defaultSessionsDir } from './inbox-socket'
import { canReadProcessStart, processStart } from './proc-start'

export function isPlaceholderName(name: string | null | undefined, sessionId: string): boolean {
  if (typeof name !== 'string' || name.trim() === '') return true
  return name === sessionId.slice(0, 8)
}

export interface SessionRecord {
  sessionId: string
  pid: number
  /** The session name, or null while the session still carries a placeholder. */
  name: string | null
  /** When the recorded process started, as Claude Code wrote it; null when the record has none. */
  procStart: string | null
}

/** Every Claude Code process registered in the sessions directory. */
export function readSessionRecords(sessionsDir = defaultSessionsDir()): SessionRecord[] {
  const records: SessionRecord[] = []
  let files: string[]
  try {
    files = readdirSync(sessionsDir)
  } catch {
    return records
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    let record: Record<string, unknown>
    try {
      record = JSON.parse(readFileSync(join(sessionsDir, file), 'utf8'))
    } catch {
      continue
    }
    const { sessionId, pid, name, procStart } = record
    if (typeof sessionId !== 'string' || typeof pid !== 'number') continue
    records.push({
      sessionId,
      pid,
      name: typeof name === 'string' && !isPlaceholderName(name, sessionId) ? name : null,
      procStart: typeof procStart === 'string' && procStart !== '' ? procStart : null,
    })
  }
  return records
}

/** Session id → real name, for every registered Claude Code process that has one. */
export function readSessionNames(sessionsDir = defaultSessionsDir()): Map<string, string> {
  const names = new Map<string, string>()
  for (const record of readSessionRecords(sessionsDir)) {
    if (record.name) names.set(record.sessionId, record.name)
  }
  return names
}

/** A registry file can outlive a crashed Claude Code; check the process too. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type ProcessIdentity = Pick<SessionRecord, 'pid' | 'procStart'>

/**
 * Whether the process a record names is proven to be the one running under
 * that pid now: the record carries a start time and the running process has
 * the same one. A record can outlive its process across a reboot, and the
 * pid is then free to belong to anything, so the pid alone proves nothing.
 * This is what lets a connection act as the session without registering.
 */
export function isRecordVerifiedRunning(
  record: ProcessIdentity,
  startOf: (pid: number) => string | null = processStart,
): boolean {
  return record.procStart !== null && startOf(record.pid) === record.procStart
}

/**
 * Whether the session behind a record is probably still running, for keeping
 * its row and its name: verified by start time where that is possible, and by
 * the pid alone for a record without a start time or a platform that cannot
 * report one. Never enough to let a connection act as the session.
 */
export function isRecordProbablyRunning(
  record: ProcessIdentity,
  startOf: (pid: number) => string | null = processStart,
  canReadStart = canReadProcessStart(),
): boolean {
  if (record.procStart === null || !canReadStart) return isProcessAlive(record.pid)
  return startOf(record.pid) === record.procStart
}

export function sessionNameFor(ccSessionId: string, sessionsDir = defaultSessionsDir()): string | null {
  return readSessionNames(sessionsDir).get(ccSessionId) ?? null
}
