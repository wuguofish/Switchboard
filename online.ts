import type { ConnectionRegistry } from './connections'
import type { SessionRow } from './types'
import type { UnreadWaiterRegistry } from './waiters'

const ONE_MINUTE_MS = 60_000

// A poll may remain open for 250 seconds. Five minutes covers that full wait
// and leaves roughly 50 seconds for a client to reconnect without flickering
// offline.
export const LEASE_TTL_MS = 5 * ONE_MINUTE_MS

export function hasValidLease(
  session: SessionRow,
  nowMs = Date.now(),
): boolean {
  if (!session.last_seen_at) return false
  const lastSeenMs = Date.parse(session.last_seen_at)
  return Number.isFinite(lastSeenMs) && nowMs - lastSeenMs < LEASE_TTL_MS
}

/** What makes a session count as online: an MCP connection, an open /poll or /monitor, or a lease renewed in the last five minutes. */
export type OnlineReason = 'connection' | 'waiting' | 'recent'

export function onlineReason(
  session: SessionRow,
  registry: ConnectionRegistry,
  waiters: UnreadWaiterRegistry,
  nowMs = Date.now(),
): OnlineReason | null {
  if (session.released_at !== null) return null
  if (registry.isOnline(session.id)) return 'connection'
  if (!session.client_session_id) return null
  const waiting = waiters.isPolling(
    session.client_kind,
    session.client_session_id,
    session.owner_token === null ? undefined : {
      generation: session.generation,
      ownerToken: session.owner_token,
    },
  )
  if (waiting) return 'waiting'
  return hasValidLease(session, nowMs) ? 'recent' : null
}

export function isSessionOnline(
  session: SessionRow,
  registry: ConnectionRegistry,
  waiters: UnreadWaiterRegistry,
  nowMs = Date.now(),
): boolean {
  return onlineReason(session, registry, waiters, nowMs) !== null
}
