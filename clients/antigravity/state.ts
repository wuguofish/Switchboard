/**
 * Shared state, atomic locks, backoff tracking, and host transcript adoption
 * verification for the Antigravity CLI (`agy`) Switchboard client (#58).
 *
 * Host-specific behaviors isolated here (verified on `agy cli-1.5.30`):
 *   - `isDeliveryAdoptedInTranscript`: checks the single expected step index in
 *     `transcript_full.jsonl` for `{ source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE" }`
 *     carrying our unique `[switchboard-delivery-id: <uuid>]` marker.
 *   - If a future `agy` release changes that format, verification safely returns
 *     `false` and per-message attempt tracking degrades after `MAX_INJECT_ATTEMPTS`
 *     into bounded count-only reminders instead of dropping mail or spamming full bodies.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { Database } from 'bun:sqlite'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'
import { randomUUID } from 'crypto'
import { inboxDeliveryTextWithPreamble, type InboxDelivery } from '../../inbox-delivery'

export const MAX_INJECT_ATTEMPTS = 3
export const BASE_BACKOFF_MS = 5_000
export const MAX_BACKOFF_MS = 300_000

/**
 * Bounded retry budget for `writeJsonAtomic`'s `renameSync` when another
 * process on Windows (antivirus scanner, NTFS indexer, or an overlapping
 * reader) briefly holds the target file open (`EPERM` / `EACCES`).
 * Maximum total wait per atomic write is `8 * 25ms = 200ms`; other error
 * codes fail immediately without retrying.
 */
export const ATOMIC_RENAME_MAX_RETRIES = 8
export const ATOMIC_RENAME_RETRY_DELAY_MS = 25

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES'])

export function defaultStateDir(): string {
  return (process.env.SWITCHBOARD_POLLER_STATE_DIR || join(homedir(), '.claude')).replace(/\\/g, '/')
}

export function defaultDaemonUrl(): string {
  return (process.env.SWITCHBOARD_URL || 'http://127.0.0.1:9876').replace(/\/+$/, '')
}

export function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function deliveryMarker(deliveryId: string): string {
  return `[switchboard-delivery-id: ${deliveryId}]`
}

/**
 * Build the exact `systemMessage` text injected by `PreInvocation`.
 *
 * Order is security-critical (#58 maintainer decision):
 *   1. `inboxDeliveryTextWithPreamble(delivery)` — Switchboard's fixed English
 *      preamble first, followed by escaped `<switchboard ...>` message blocks.
 *   2. Hook-generated `deliveryId` marker outside the tags (contains zero
 *      sender/message text).
 *   3. Optional fixed hook-generated watcher reminder (zero message text).
 */
export function formatInjectedDelivery(
  delivery: InboxDelivery,
  deliveryId: string,
  extraFixedNotice?: string,
): string {
  const parts = [
    inboxDeliveryTextWithPreamble(delivery),
    deliveryMarker(deliveryId),
  ]
  if (extraFixedNotice) parts.push(extraFixedNotice)
  return parts.join('\n\n')
}

/**
 * Single centralized parser for `agy` transcript adoption (`cli-1.5.30`).
 *
 * Scans the entire file so duplicate records at the same `step_index` (either
 * valid-then-invalid or invalid-then-valid) are always rejected.
 *
 * Step position rule:
 *   - Observed on `cli-1.5.30` across all live injection routes — normal user
 *     turns, background-task wake turns (where `SYSTEM_SDK` lands at
 *     `expectedStepIndex` and the background completion `source: "SYSTEM"` step
 *     follows at `expectedStepIndex + 1`), `Stop` continuations (where `Stop`'s
 *     `source: "SYSTEM"` step was already flushed at `expectedStepIndex - 1`),
 *     and post-tool `invocationNum > 0` turns — the host writes our
 *     `PreInvocation` `SYSTEM_SDK` injection directly at `expectedStepIndex`
 *     (`initialNumSteps`).
 *   - Defensive tolerance (future-proofing, not observed on `cli-1.5.30`):
 *     contiguous host `source: "SYSTEM"` steps at `[expectedStepIndex, matchedStepIndex)`
 *     are permitted in case a future `agy` release or concurrent system event
 *     flushes a `SYSTEM` step ahead of `SYSTEM_SDK`. Any non-`SYSTEM` step
 *     (such as `USER_EXPLICIT` or `MODEL`) preceding `matchedStepIndex` is
 *     rejected so a late `PostInvocation` can never cross into a later invocation.
 */
export function isDeliveryAdoptedInTranscript(
  transcriptPath: string | null | undefined,
  expectedStepIndex: number,
  deliveryId: string,
): boolean {
  if (!transcriptPath || typeof transcriptPath !== 'string') return false
  if (!Number.isSafeInteger(expectedStepIndex) || expectedStepIndex < 0) return false
  if (!deliveryId) return false
  if (!existsSync(transcriptPath)) return false

  let raw: string
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return false
  }

  const marker = deliveryMarker(deliveryId)
  const recordsByStep = new Map<number, Array<Record<string, unknown>>>()
  let markerMatchCount = 0
  let matchedStepIndex: number | null = null

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let record: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      record = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const idx = record.step_index
    if (!Number.isSafeInteger(idx) || (idx as number) < 0) continue
    const stepIdx = idx as number
    const bucket = recordsByStep.get(stepIdx) ?? []
    bucket.push(record)
    recordsByStep.set(stepIdx, bucket)

    if (
      stepIdx >= expectedStepIndex &&
      record.source === 'SYSTEM_SDK' &&
      record.type === 'SYSTEM_MESSAGE' &&
      record.status === 'DONE' &&
      typeof record.content === 'string' &&
      record.content.includes(marker)
    ) {
      markerMatchCount++
      matchedStepIndex = stepIdx
    }
  }

  if (markerMatchCount !== 1 || matchedStepIndex === null) return false

  // Every step from expectedStepIndex..matchedStepIndex must appear uniquely
  // (exactly 1 line per step_index). On cli-1.5.30 matchedStepIndex === expectedStepIndex;
  // allowing s < matchedStepIndex when source === 'SYSTEM' is defensive tolerance only.
  for (let s = expectedStepIndex; s <= matchedStepIndex; s++) {
    const bucket = recordsByStep.get(s)
    if (!bucket || bucket.length !== 1) return false
    if (s < matchedStepIndex && bucket[0]!.source !== 'SYSTEM') {
      return false
    }
  }

  return true
}

export interface WriteJsonAtomicOptions {
  renameImpl?: (oldPath: string, newPath: string) => void
  sleepSyncImpl?: (ms: number) => void
}

export function writeJsonAtomic(
  filePath: string,
  data: unknown,
  opts: WriteJsonAtomicOptions = {},
): void {
  const rename = opts.renameImpl ?? renameSync
  const sleepSync = opts.sleepSyncImpl ?? Bun.sleepSync
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')

  for (let attempt = 0; ; attempt++) {
    try {
      rename(tmpPath, filePath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      // Wait briefly for another process (antivirus, NTFS indexer, or a
      // concurrent reader) to release the file handle; never retry other errors.
      if (
        typeof code === 'string' &&
        RETRYABLE_RENAME_CODES.has(code) &&
        attempt < ATOMIC_RENAME_MAX_RETRIES
      ) {
        sleepSync(ATOMIC_RENAME_RETRY_DELAY_MS)
        continue
      }
      try {
        rmSync(tmpPath, { force: true })
      } catch {}
      throw err
    }
  }
}

// --- Non-overwritable per-attempt delivery snapshots ---

export interface DeliveryAttempt {
  deliveryId: string
  conversationId: string
  invocationNum: number
  expectedStepIndex: number
  generation: number
  messageIds: string[]
  createdAtMs: number
}

function attemptsDir(stateDir: string, conversationId: string): string {
  return join(stateDir, 'agy-attempts', sanitizeId(conversationId))
}

function attemptFilePath(stateDir: string, conversationId: string, deliveryId: string): string {
  return join(attemptsDir(stateDir, conversationId), `attempt-${sanitizeId(deliveryId)}.json`)
}

/**
 * Persist an immutable snapshot for one `PreInvocation` injection attempt using
 * exclusive creation (`wx`), so a later `PreInvocation` can never overwrite an
 * earlier in-flight snapshot.
 */
export function createDeliveryAttempt(
  stateDir: string,
  attempt: DeliveryAttempt,
): void {
  const dir = attemptsDir(stateDir, attempt.conversationId)
  mkdirSync(dir, { recursive: true })
  const path = attemptFilePath(stateDir, attempt.conversationId, attempt.deliveryId)
  writeFileSync(path, JSON.stringify(attempt, null, 2), { encoding: 'utf8', flag: 'wx' })
}

export function listDeliveryAttempts(
  stateDir: string,
  conversationId: string,
): DeliveryAttempt[] {
  const dir = attemptsDir(stateDir, conversationId)
  if (!existsSync(dir)) return []
  const results: DeliveryAttempt[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!entry.startsWith('attempt-') || !entry.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry), 'utf8'))
      if (
        typeof parsed?.deliveryId === 'string' &&
        parsed?.conversationId === conversationId &&
        Number.isSafeInteger(parsed?.invocationNum) &&
        Number.isSafeInteger(parsed?.expectedStepIndex) &&
        Number.isSafeInteger(parsed?.generation) &&
        Array.isArray(parsed?.messageIds)
      ) {
        results.push(parsed as DeliveryAttempt)
      }
    } catch {
      // Ignore corrupt or concurrently deleted files.
    }
  }
  return results
}

export function findMatchingAttempts(
  stateDir: string,
  conversationId: string,
  invocationNum: number,
  expectedStepIndex: number,
): DeliveryAttempt[] {
  return listDeliveryAttempts(stateDir, conversationId).filter(
    (a) => a.invocationNum === invocationNum && a.expectedStepIndex === expectedStepIndex,
  )
}

export function removeDeliveryAttempt(
  stateDir: string,
  conversationId: string,
  deliveryId: string,
): void {
  const path = attemptFilePath(stateDir, conversationId, deliveryId)
  try {
    rmSync(path, { force: true })
  } catch {}
}

export function pruneStaleDeliveryAttempts(
  stateDir: string,
  conversationId: string,
  nowMs: number,
  maxAgeMs = 10 * 60_000,
): void {
  for (const attempt of listDeliveryAttempts(stateDir, conversationId)) {
    if (nowMs - attempt.createdAtMs > maxAgeMs) {
      removeDeliveryAttempt(stateDir, conversationId, attempt.deliveryId)
    }
  }
}

// --- Persistent per-conversation backoff & degradation state ---

export interface AgySessionState {
  conversationId: string
  /** Per-message injection count across turns; preserved when new mail arrives, cleared only when read. */
  attemptsByMessageId: Record<string, number>
  /** Sorted comma-joined IDs of the unread batch already reminded in degraded mode. */
  remindedDegradedSignature: string | null
  /** Consecutive degraded/stalled cycles without read progress. */
  stalledCount: number
  /** Epoch ms until which Stop hook and watcher back off when unread count has not grown. */
  backoffUntilMs: number
  /** Unread count at the time backoff was set. */
  lastStalledUnreadCount: number
  /** Diagnostic reason when auto-injection degrades. */
  degradedReason: string | null
}

function sessionStatePath(stateDir: string, conversationId: string): string {
  return join(stateDir, `agy-session-${sanitizeId(conversationId)}.json`)
}

export function emptySessionState(conversationId: string): AgySessionState {
  return {
    conversationId,
    attemptsByMessageId: {},
    remindedDegradedSignature: null,
    stalledCount: 0,
    backoffUntilMs: 0,
    lastStalledUnreadCount: 0,
    degradedReason: null,
  }
}

export function loadSessionState(stateDir: string, conversationId: string): AgySessionState {
  const path = sessionStatePath(stateDir, conversationId)
  if (!existsSync(path)) return emptySessionState(conversationId)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return emptySessionState(conversationId)
    const rawAttempts = parsed.attemptsByMessageId
    const attemptsByMessageId: Record<string, number> = {}
    if (typeof rawAttempts === 'object' && rawAttempts !== null && !Array.isArray(rawAttempts)) {
      for (const [k, v] of Object.entries(rawAttempts)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          attemptsByMessageId[k] = v
        }
      }
    }
    return {
      conversationId,
      attemptsByMessageId,
      remindedDegradedSignature: typeof parsed.remindedDegradedSignature === 'string' ? parsed.remindedDegradedSignature : null,
      stalledCount: Number.isSafeInteger(parsed.stalledCount) && parsed.stalledCount >= 0 ? parsed.stalledCount : 0,
      backoffUntilMs: typeof parsed.backoffUntilMs === 'number' && Number.isFinite(parsed.backoffUntilMs) ? parsed.backoffUntilMs : 0,
      lastStalledUnreadCount: Number.isSafeInteger(parsed.lastStalledUnreadCount) && parsed.lastStalledUnreadCount >= 0
        ? parsed.lastStalledUnreadCount
        : 0,
      degradedReason: typeof parsed.degradedReason === 'string' ? parsed.degradedReason : null,
    }
  } catch {
    return emptySessionState(conversationId)
  }
}

export function saveSessionState(stateDir: string, state: AgySessionState): void {
  writeJsonAtomic(sessionStatePath(stateDir, state.conversationId), state)
}

export function messageBatchSignature(messageIds: string[]): string {
  return [...new Set(messageIds)].sort().join(',')
}

export function computeBackoffMs(stalledCount: number): number {
  const exp = Math.max(0, Math.min(stalledCount - 1, 10))
  return Math.min(BASE_BACKOFF_MS * (2 ** exp), MAX_BACKOFF_MS)
}

const heldSessionLocks = new Set<string>()

// SQLite's immediate transaction supplies an OS-backed, crash-released
// cross-process mutex. Keep the existing JSON format and hold this only for
// synchronous local file reads/writes (the only pause inside the lock is
// writeJsonAtomic's bounded <=200ms EPERM/EACCES rename retry), never across
// network I/O, polling, backoff sleeps, or acknowledgements.
// Re-entrant calls within the same synchronous transaction reuse the outer lock.
export function withSessionLock<T>(stateDir: string, conversationId: string, work: () => T): T {
  mkdirSync(stateDir, { recursive: true })
  const mutexPath = resolve(stateDir, `agy-session-${sanitizeId(conversationId)}.mutex.sqlite`)
  if (heldSessionLocks.has(mutexPath)) {
    return work()
  }
  const db = new Database(mutexPath, { create: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    return db.transaction(() => {
      heldSessionLocks.add(mutexPath)
      try {
        return work()
      } finally {
        heldSessionLocks.delete(mutexPath)
      }
    }).immediate()
  } finally {
    db.close()
  }
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

function watcherLockPath(stateDir: string, conversationId: string): string {
  return join(stateDir, `agy-watch-${sanitizeId(conversationId)}.lock.json`)
}

/**
 * Returns `false` only when the lock file is missing/unreadable or holds a
 * different token. If the session mutex itself cannot be acquired within
 * `busy_timeout` (`SQLITE_BUSY`), keep ownership (`true` while the lock file
 * still exists) rather than falsely terminating an active watcher.
 */
export function ownsWatcherLock(stateDir: string, conversationId: string, token: string): boolean {
  const lockPath = watcherLockPath(stateDir, conversationId)
  if (!existsSync(lockPath)) return false
  try {
    return withSessionLock(stateDir, conversationId, () => {
      try {
        const record = JSON.parse(readFileSync(lockPath, 'utf8'))
        return record.token === token && record.conversationId === conversationId
      } catch {
        return false
      }
    })
  } catch {
    return existsSync(lockPath)
  }
}

export function acquireWatcherLock(stateDir: string, conversationId: string): string {
  const token = randomUUID()
  withSessionLock(stateDir, conversationId, () => {
    writeJsonAtomic(watcherLockPath(stateDir, conversationId), { token, conversationId })
  })
  return token
}

export function releaseWatcherLockIfOwned(stateDir: string, conversationId: string, token: string): boolean {
  return withSessionLock(stateDir, conversationId, () => {
    if (!ownsWatcherLock(stateDir, conversationId, token)) return false
    rmSync(watcherLockPath(stateDir, conversationId))
    return true
  })
}
