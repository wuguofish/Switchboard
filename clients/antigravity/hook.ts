/**
 * Lifecycle hook handler for Google Antigravity (`agy`) (#58).
 *
 * Wired into `.agents/hooks.json` or `~/.gemini/config/hooks.json` for
 * `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop`.
 *
 * Two-phase delivery contract:
 *   1. `PreInvocation` peeks unread mail via zero-wait `GET /poll?...&deliver=1`
 *      (which also renews the 5-minute online lease while busy), generates a
 *      unique `deliveryId`, writes a non-overwritable snapshot file, and injects
 *      `inboxDeliveryTextWithPreamble(delivery)` + `[switchboard-delivery-id: <id>]`
 *      as a `systemMessage`.
 *   2. `PostInvocation` looks up snapshots matching `(conversationId, invocationNum, initialNumSteps)`.
 *      Only when there is an unambiguous single snapshot AND `transcriptPath` at
 *      the exact `expectedStepIndex` contains a `DONE` `SYSTEM_SDK` `SYSTEM_MESSAGE`
 *      carrying that `deliveryId` does it call `POST /messages/ack` with the
 *      snapshot's `generation` and `messageIds`.
 *   3. Unregistered conversations (including one-off `agy -p` runs) and subagents
 *      pass through with `{}` silently.
 */
import { randomUUID } from 'crypto'
import type { InboxDelivery } from '../../inbox-delivery'
import {
  MAX_INJECT_ATTEMPTS,
  computeBackoffMs,
  createDeliveryAttempt,
  defaultDaemonUrl,
  defaultStateDir,
  emptySessionState,
  findMatchingAttempts,
  formatInjectedDelivery,
  isDeliveryAdoptedInTranscript,
  withSessionLock,
  loadSessionState,
  messageBatchSignature,
  pruneStaleDeliveryAttempts,
  removeDeliveryAttempt,
  saveSessionState,
} from './state'

export interface HookRuntimeOptions {
  daemonUrl?: string
  stateDir?: string
  fetchImpl?: typeof fetch
  nowMs?: () => number
  generateDeliveryId?: () => string
  onDiagnostic?: (line: string) => void
}

interface PeekResponse {
  status: 'no-session' | 'empty' | 'unread'
  polling?: boolean
  generation?: number
  delivery?: InboxDelivery | null
}

const WATCHER_REARM_NOTICE =
  'Switchboard background watcher is not running; re-arm clients/antigravity/watch.ts in the background before ending your turn.'

function isTopLevelHookPayload(payload: Record<string, unknown>): payload is Record<string, unknown> & { conversationId: string } {
  const convId = payload.conversationId
  if (typeof convId !== 'string' || convId.trim() === '') return false
  const rootId = payload.rootConversationId
  if (rootId !== undefined && (typeof rootId !== 'string' || rootId.trim() !== convId.trim())) {
    return false
  }
  if (payload.parentConversationId !== undefined) return false
  return true
}

async function peekMailbox(
  daemonUrl: string,
  conversationId: string,
  fetchImpl: typeof fetch,
): Promise<PeekResponse | null> {
  const url = `${daemonUrl}/poll?client_kind=antigravity&client_session_id=${encodeURIComponent(conversationId)}&deliver=1`
  try {
    const resp = await fetchImpl(url, { signal: AbortSignal.timeout(3_000) })
    if (!resp.ok) return null
    const parsed = await resp.json() as PeekResponse
    if (!parsed || typeof parsed.status !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

async function ackMailboxBatch(
  daemonUrl: string,
  conversationId: string,
  generation: number,
  messageIds: string[],
  fetchImpl: typeof fetch,
): Promise<'acked' | 'stale' | 'failed'> {
  try {
    const resp = await fetchImpl(`${daemonUrl}/messages/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_kind: 'antigravity',
        client_session_id: conversationId,
        generation,
        message_ids: messageIds,
      }),
      signal: AbortSignal.timeout(3_000),
    })
    if (resp.status === 200) return 'acked'
    if (resp.status === 409 || resp.status === 404) return 'stale'
    return 'failed'
  } catch {
    return 'failed'
  }
}

export async function runAntigravityHook(
  payload: Record<string, unknown>,
  opts: HookRuntimeOptions = {},
): Promise<Record<string, unknown>> {
  if (!isTopLevelHookPayload(payload)) return {}

  const conversationId = payload.conversationId.trim()
  const event = typeof payload.hookEventName === 'string' ? payload.hookEventName : ''
  const daemonUrl = (opts.daemonUrl ?? defaultDaemonUrl()).replace(/\/+$/, '')
  const stateDir = opts.stateDir ?? defaultStateDir()
  const fetchImpl = opts.fetchImpl ?? fetch
  const nowMs = opts.nowMs ?? Date.now
  const generateDeliveryId = opts.generateDeliveryId ?? randomUUID
  const logDiag = opts.onDiagnostic ?? ((line: string) => {
    try { process.stderr.write(`switchboard-agy-hook: ${line}\n`) } catch {}
  })

  if (event === 'SessionStart') {
    // Keep Switchboard strictly opt-in: unregistered sessions and `agy -p` runs
    // receive no noise. Conversation guidance lives in GEMINI.md / rules.
    return {}
  }

  if (event === 'PostInvocation') {
    const invocationNum = payload.invocationNum
    const initialNumSteps = payload.initialNumSteps
    if (!Number.isSafeInteger(invocationNum) || !Number.isSafeInteger(initialNumSteps)) {
      return {}
    }
    const candidates = findMatchingAttempts(
      stateDir,
      conversationId,
      invocationNum as number,
      initialNumSteps as number,
    )
    if (candidates.length === 0) return {}

    // Ambiguous same-key re-entry: leave mail unread rather than guessing which
    // snapshot this PostInvocation belongs to.
    if (candidates.length > 1) {
      for (const c of candidates) {
        removeDeliveryAttempt(stateDir, conversationId, c.deliveryId)
      }
      logDiag(`ambiguous PostInvocation (${candidates.length} snapshots) for ${conversationId} inv=${invocationNum} step=${initialNumSteps}; leaving unread`)
      return {}
    }

    const attempt = candidates[0]!
    const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath : null
    const adopted = isDeliveryAdoptedInTranscript(
      transcriptPath,
      attempt.expectedStepIndex,
      attempt.deliveryId,
    )
    removeDeliveryAttempt(stateDir, conversationId, attempt.deliveryId)

    if (!adopted) {
      return {}
    }

    const ackStatus = await ackMailboxBatch(
      daemonUrl,
      conversationId,
      attempt.generation,
      attempt.messageIds,
      fetchImpl,
    )
    if (ackStatus === 'acked') {
      withSessionLock(stateDir, conversationId, () => {
        const state = loadSessionState(stateDir, conversationId)
        for (const id of attempt.messageIds) {
          delete state.attemptsByMessageId[id]
        }
        state.remindedDegradedSignature = null
        state.stalledCount = 0
        state.backoffUntilMs = 0
        state.lastStalledUnreadCount = 0
        state.degradedReason = null
        saveSessionState(stateDir, state)
      })
    }
    return {}
  }

  if (event === 'PreInvocation') {
    const invocationNum = Number.isSafeInteger(payload.invocationNum) ? (payload.invocationNum as number) : 0
    const initialNumSteps = Number.isSafeInteger(payload.initialNumSteps) ? (payload.initialNumSteps as number) : -1

    const peek = await peekMailbox(daemonUrl, conversationId, fetchImpl)
    if (!peek || peek.status === 'no-session') {
      return {}
    }

    return withSessionLock(stateDir, conversationId, () => {
      if (peek.status === 'empty' || !peek.delivery || !Array.isArray(peek.delivery.messages) || peek.delivery.messages.length === 0) {
        const state = loadSessionState(stateDir, conversationId)
        if (
          Object.keys(state.attemptsByMessageId).length > 0 ||
          state.stalledCount > 0 ||
          state.remindedDegradedSignature !== null ||
          state.backoffUntilMs > 0 ||
          state.degradedReason !== null
        ) {
          saveSessionState(stateDir, emptySessionState(conversationId))
        }
        return {}
      }

      const delivery = peek.delivery
      const generation = peek.generation
      if (!Number.isSafeInteger(generation) || (generation as number) < 1 || initialNumSteps < 0) {
        return {}
      }
      const unreadIds = delivery.messages
        .map((m) => m?.id)
        .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      if (unreadIds.length === 0) return {}

      const unreadSet = new Set(unreadIds)
      const state = loadSessionState(stateDir, conversationId)
      // Prune only IDs that are no longer unread; never reset attempt counts of
      // older unread messages when new mail arrives behind them.
      for (const trackedId of Object.keys(state.attemptsByMessageId)) {
        if (!unreadSet.has(trackedId)) {
          delete state.attemptsByMessageId[trackedId]
        }
      }

      const now = nowMs()
      const signature = messageBatchSignature(unreadIds)
      const hasExhausted = unreadIds.some((id) => (state.attemptsByMessageId[id] ?? 0) >= MAX_INJECT_ATTEMPTS)

      if (hasExhausted) {
        if (state.remindedDegradedSignature === signature) {
          saveSessionState(stateDir, state)
          return {}
        }
        state.stalledCount += 1
        state.remindedDegradedSignature = signature
        state.lastStalledUnreadCount = unreadIds.length
        state.backoffUntilMs = now + computeBackoffMs(state.stalledCount)
        state.degradedReason = `unacknowledged after ${MAX_INJECT_ATTEMPTS} injection attempts`
        saveSessionState(stateDir, state)
        logDiag(`degraded auto-injection for ${conversationId}: ${state.degradedReason} (${unreadIds.length} unread)`)

        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: `Switchboard notice: ${unreadIds.length} unread message(s) could not be auto-confirmed. Call read_messages() to read them.`,
              },
            },
          ],
          terminationBehavior: '',
        }
      }

      for (const id of unreadIds) {
        state.attemptsByMessageId[id] = (state.attemptsByMessageId[id] ?? 0) + 1
      }
      state.degradedReason = null
      saveSessionState(stateDir, state)

      pruneStaleDeliveryAttempts(stateDir, conversationId, now)
      const deliveryId = generateDeliveryId()
      createDeliveryAttempt(stateDir, {
        deliveryId,
        conversationId,
        invocationNum,
        expectedStepIndex: initialNumSteps,
        generation: generation as number,
        messageIds: unreadIds,
        createdAtMs: now,
      })

      const watcherHealthy = peek.polling === true
      const injectedText = formatInjectedDelivery(
        delivery,
        deliveryId,
        watcherHealthy ? undefined : WATCHER_REARM_NOTICE,
      )

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: injectedText,
            },
          },
        ],
        terminationBehavior: '',
      }
    })
  }

  if (event === 'Stop') {
    if (payload.terminationReason !== 'NO_TOOL_CALL') return {}
    // Both Stop branches honor continuationActive so a single turn cannot loop.
    if (payload.continuationActive === true) return {}

    const peek = await peekMailbox(daemonUrl, conversationId, fetchImpl)
    if (!peek || peek.status === 'no-session') {
      return {}
    }

    return withSessionLock(stateDir, conversationId, () => {
      const state = loadSessionState(stateDir, conversationId)
      const now = nowMs()

      if (peek.status === 'unread' && peek.delivery && Array.isArray(peek.delivery.messages) && peek.delivery.messages.length > 0) {
        const unreadIds = peek.delivery.messages
          .map((m) => m?.id)
          .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        const count = unreadIds.length
        if (count === 0) return {}

        const signature = messageBatchSignature(unreadIds)
        const isDegradedSameBatch = state.remindedDegradedSignature === signature
        const inBackoffWithoutNewMail = now < state.backoffUntilMs && count <= state.lastStalledUnreadCount
        if (isDegradedSameBatch || inBackoffWithoutNewMail) {
          return {}
        }

        state.stalledCount += 1
        state.lastStalledUnreadCount = count
        state.backoffUntilMs = now + computeBackoffMs(state.stalledCount)
        saveSessionState(stateDir, state)

        return {
          decision: 'continue',
          reason: `Switchboard has ${count} unread message(s) waiting before turn end.`,
        }
      }

      // Mailbox is empty: clear any prior unread backoff and ensure a healthy
      // background watcher is armed whenever the session is still registered.
      if (
        Object.keys(state.attemptsByMessageId).length > 0 ||
        state.stalledCount > 0 ||
        state.remindedDegradedSignature !== null ||
        state.backoffUntilMs > 0 ||
        state.degradedReason !== null
      ) {
        saveSessionState(stateDir, emptySessionState(conversationId))
      }

      if (peek.polling !== true) {
        return {
          decision: 'continue',
          reason: `Switchboard background watcher is not running; start clients/antigravity/watch.ts --session ${conversationId} in the background before going idle.`,
        }
      }

      return {}
    })
  }

  return {}
}

if (import.meta.main) {
  let raw = ''
  try {
    raw = await Bun.stdin.text()
  } catch {}

  let payload: Record<string, unknown> = {}
  try {
    const parsed = raw ? JSON.parse(raw) : {}
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    process.stdout.write('{}')
    process.exit(0)
  }

  try {
    const result = await runAntigravityHook(payload)
    process.stdout.write(JSON.stringify(result))
  } catch {
    process.stdout.write('{}')
  }
}
