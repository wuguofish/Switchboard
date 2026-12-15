/**
 * One-shot background `/poll` doorbell for Google Antigravity (`agy`) (#58).
 *
 * `agy` wakes an idle conversation when a non-daemon background command exits
 * (verified on `cli-1.5.30`), and wraps its `stdout` inside `<SYSTEM_MESSAGE>`.
 *
 * Security & reliability invariants:
 *   - Never prints sender names, session aliases, or message bodies to `stdout`
 *     (only a fixed line with a validated integer unread count).
 *   - Never marks messages read (delivery truth stays in SQLite for `hook.ts`
 *     or MCP `read_messages()`).
 *   - Atomically supersedes older watchers for the same conversation and checks
 *     lock token ownership on exit so cleanup never deletes a newer watcher's lock.
 *   - Respects cross-turn/watcher backoff in `AgySessionState` so an unconsumed
 *     unread batch cannot spin `agy` in a tight wake loop.
 *   - Monitors the ancestor `agy` process and exits cleanly when the TUI closes.
 */
import { spawnSync } from 'child_process'
import {
  acquireWatcherLock,
  computeBackoffMs,
  defaultDaemonUrl,
  defaultIsPidAlive,
  defaultStateDir,
  loadSessionState,
  ownsWatcherLock,
  withSessionLock,
  releaseWatcherLockIfOwned,
  saveSessionState,
} from './state'

export interface WatchRuntimeOptions {
  conversationId?: string
  daemonUrl?: string
  stateDir?: string
  segmentTimeoutS?: number
  fetchImpl?: typeof fetch
  nowMs?: () => number
  sleepMs?: (ms: number) => Promise<void>
  isPidAlive?: (pid: number) => boolean
  isParentAlive?: () => boolean
  onStdout?: (line: string) => void
}

export interface WatchRunResult {
  exitCode: 0
  reason: 'unread' | 'no-session' | 'parent-gone' | 'invalid-context' | 'superseded'
  unreadCount?: number
}

function parseCliArgs(argv: string[]): {
  conversationId?: string
  daemonUrl?: string
  stateDir?: string
  segmentTimeoutS?: number
} {
  const out: {
    conversationId?: string
    daemonUrl?: string
    stateDir?: string
    segmentTimeoutS?: number
  } = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if ((arg === '--session' || arg === '--conversation') && typeof next === 'string') {
      out.conversationId = next
      i++
    } else if (arg === '--daemon-url' && typeof next === 'string') {
      out.daemonUrl = next
      i++
    } else if (arg === '--state-dir' && typeof next === 'string') {
      out.stateDir = next
      i++
    } else if (arg === '--timeout-s' && typeof next === 'string') {
      const n = parseInt(next, 10)
      if (Number.isFinite(n) && n >= 1 && n <= 250) out.segmentTimeoutS = n
      i++
    }
  }
  return out
}

/**
 * Walk up the Windows process ancestry once at startup to locate `agy.exe`,
 * mirroring `poller-shim.ps1`'s `Find-ClaudePid`. On POSIX, watch `process.ppid`.
 * Returns 0 when unknown so liveness falls back to daemon `no-session`.
 */
export function findAgyAncestorPid(): number {
  if (process.platform !== 'win32') {
    return process.ppid > 1 ? process.ppid : 0
  }
  try {
    const script = [
      `$cur = ${process.pid}`,
      'for ($i = 0; $i -lt 12 -and $cur -gt 0; $i++) {',
      '  $p = Get-CimInstance Win32_Process -Filter "ProcessId = $cur" -ErrorAction SilentlyContinue',
      '  if (-not $p) { break }',
      '  if ($p.Name -ieq "agy.exe") { Write-Output $p.ProcessId; exit 0 }',
      '  $cur = [int]$p.ParentProcessId',
      '}',
      'Write-Output 0',
    ].join('; ')
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 4_000,
      windowsHide: true,
    })
    const parsed = parseInt((res.stdout || '').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

async function sleepInSlices(
  totalMs: number,
  isParentAlive: () => boolean,
  sleepMs: (ms: number) => Promise<void>,
): Promise<boolean> {
  let remaining = Math.max(0, totalMs)
  while (remaining > 0) {
    if (!isParentAlive()) return false
    const slice = Math.min(remaining, 1_000)
    await sleepMs(slice)
    remaining -= slice
  }
  return isParentAlive()
}

export async function runAntigravityWatch(opts: WatchRuntimeOptions = {}): Promise<WatchRunResult> {
  const envConv = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim()
  const envRoot = process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim()
  const envParent = process.env.ANTIGRAVITY_PARENT_CONVERSATION_ID?.trim()

  // Always refuse subagent environments, even if `--session <rootId>` was passed on the command line.
  if ((envParent && envParent.length > 0) || (envConv && envRoot && envConv !== envRoot)) {
    return { exitCode: 0, reason: 'invalid-context' }
  }

  const conversationId = (opts.conversationId ?? envConv ?? '').trim()
  if (!conversationId) {
    return { exitCode: 0, reason: 'invalid-context' }
  }

  const daemonUrl = (opts.daemonUrl ?? defaultDaemonUrl()).replace(/\/+$/, '')
  const stateDir = opts.stateDir ?? defaultStateDir()
  const segmentTimeoutS = Math.min(Math.max(opts.segmentTimeoutS ?? 240, 1), 240)
  const fetchImpl = opts.fetchImpl ?? fetch
  const nowMs = opts.nowMs ?? Date.now
  const sleepMs = opts.sleepMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive
  const emitStdout = opts.onStdout ?? ((line: string) => process.stdout.write(line + '\n'))

  const isParentAlive = opts.isParentAlive ?? (() => {
    const ancestorPid = findAgyAncestorPid()
    return () => (ancestorPid <= 0 ? true : isPidAlive(ancestorPid))
  })()

  const token = acquireWatcherLock(stateDir, conversationId)
  const ownsLock = () => ownsWatcherLock(stateDir, conversationId, token)
  const superseded = new AbortController()
  const monitor = setInterval(() => {
    if (!ownsLock()) superseded.abort()
  }, 250)
  const stillActive = () => !superseded.signal.aborted && isParentAlive()
  const stopped = (): WatchRunResult => ({
    exitCode: 0, reason: ownsLock() ? 'parent-gone' : 'superseded',
  })

  const retryBaseMs = 3_000
  const maxRetryBackoffMs = 30_000
  let consecutiveErrors = 0

  try {
    while (true) {
      if (!ownsLock() || !stillActive()) {
        return stopped()
      }

      const pollUrl =
        `${daemonUrl}/poll?client_kind=antigravity` +
        `&client_session_id=${encodeURIComponent(conversationId)}` +
        `&timeout_s=${segmentTimeoutS}`

      let body: Record<string, unknown> | null = null
      try {
        const resp = await fetchImpl(pollUrl, {
          signal: AbortSignal.any([superseded.signal, AbortSignal.timeout((segmentTimeoutS + 10) * 1_000)]),
        })
        if (resp.ok) {
          const parsed = await resp.json()
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          }
        }
      } catch {
        body = null
      }

      if (!ownsLock()) return stopped()
      if (!body || typeof body.status !== 'string') {
        consecutiveErrors += 1
        const waitMs = Math.min(retryBaseMs * consecutiveErrors, maxRetryBackoffMs)
        const alive = await sleepInSlices(waitMs, stillActive, sleepMs)
        if (!alive) return stopped()
        continue
      }

      consecutiveErrors = 0

      if (body.status === 'no-session') {
        return { exitCode: 0, reason: 'no-session' }
      }

      if (body.status === 'timeout') {
        continue
      }

      if (body.status === 'unread') {
        const count = Number.isSafeInteger(body.count) && (body.count as number) > 0
          ? (body.count as number)
          : 1

        // Honor shared cross-turn/watcher backoff when an unread batch made no
        // read progress on previous wakes and no new mail arrived on top of it.
        const delay = withSessionLock(stateDir, conversationId, () => {
          if (!ownsLock()) return 0
          const state = loadSessionState(stateDir, conversationId)
          const now = nowMs()
          if (now < state.backoffUntilMs && count <= state.lastStalledUnreadCount) {
            return state.backoffUntilMs - now
          }

          state.stalledCount += 1
          state.lastStalledUnreadCount = count
          state.backoffUntilMs = now + computeBackoffMs(state.stalledCount)
          saveSessionState(stateDir, state)
          emitStdout(`SWITCHBOARD INBOX: ${count} unread message(s) waiting.`)
          return null
        })
        if (delay === null) return { exitCode: 0, reason: 'unread', unreadCount: count }
        if (!delay || !await sleepInSlices(delay, stillActive, sleepMs)) return stopped()
        continue
      }

      // Unexpected status string: back off conservatively rather than dropping offline.
      consecutiveErrors += 1
      const waitMs = Math.min(retryBaseMs * consecutiveErrors, maxRetryBackoffMs)
      const alive = await sleepInSlices(waitMs, stillActive, sleepMs)
      if (!alive) return stopped()
    }
  } finally {
    clearInterval(monitor)
    releaseWatcherLockIfOwned(stateDir, conversationId, token)
  }
}

if (import.meta.main) {
  const cli = parseCliArgs(process.argv.slice(2))
  const result = await runAntigravityWatch({
    conversationId: cli.conversationId,
    daemonUrl: cli.daemonUrl,
    stateDir: cli.stateDir,
    segmentTimeoutS: cli.segmentTimeoutS,
  })
  process.exit(result.exitCode)
}
