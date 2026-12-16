/**
 * Cross-machine delivery: a `send` whose target reads `<peer>:<alias>` and
 * matches no local session is handed to the line-gateway on this machine,
 * which signs it and carries it over the tunnel to the peer machine's
 * gateway and Switchboard (line-gateway `peers.ts` has the wire format).
 *
 * Switchboard stays loopback-only and holds no secrets: it only needs the
 * local gateway's origin. A target that resolves locally is never relayed,
 * so an alias containing ':' keeps working as before.
 */

export interface PeerTarget {
  peer: string
  alias: string
}

export const DEFAULT_PEER_RELAY_URL = 'http://127.0.0.1:3456'
export const DEFAULT_KNOWN_PEERS_TIMEOUT_MS = 1_500
export const DEFAULT_UI_PEER_SESSIONS_TIMEOUT_MS = 5_000

const PEER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function isValidPeerName(name: unknown): name is string {
  return typeof name === 'string' && PEER_NAME_RE.test(name)
}

export function parsePeerTarget(target: string): PeerTarget | null {
  const colon = target.indexOf(':')
  if (colon <= 0) return null
  const peer = target.slice(0, colon)
  const alias = target.slice(colon + 1).trim()
  if (!PEER_NAME_RE.test(peer) || !alias) return null
  return { peer, alias }
}

export interface RelayResult {
  envelope_id: string
  peer: string
  delivered_notification: boolean
}

export class PeerRelayError extends Error {
  /**
   * True when the message may already have been written to the remote inbox
   * before the failure occurred (for example a timeout, a remote 5xx, or an
   * unreadable upstream response), so automatically re-sending could deliver a
   * duplicate under a new envelope_id.
   */
  readonly uncertain: boolean

  constructor(message: string, opts: { uncertain?: boolean } = {}) {
    super(message)
    this.name = 'PeerRelayError'
    this.uncertain = opts.uncertain ?? false
  }
}

function isTimeoutLikeError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = String((err as { name: unknown }).name)
    if (name === 'TimeoutError' || name === 'AbortError') return true
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /timed?\s*out|abort/i.test(msg)
}

function isUncertainGatewayStatus(status: number, errorMessage: string): boolean {
  // Local gateway validation / config / unknown-peer rejections never left this machine.
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 503) {
    return false
  }
  if (status === 502) {
    // Remote gateway or remote Switchboard explicitly rejected the envelope with 4xx (e.g. 404 unknown alias, 401/403 bad signature).
    if (/refused the envelope \(HTTP 4\d\d\)/.test(errorMessage)) return false
    // Remote gateway could not be connected to (and did not time out waiting after sending).
    if (/\bunreachable:/i.test(errorMessage) && !/timed?\s*out|abort/i.test(errorMessage)) return false
    return true
  }
  return true
}

/** Asks the local gateway to deliver one message to a peer machine. */
export async function relayToPeer(
  relayUrl: string,
  input: { target: PeerTarget; from_alias: string; from_kind?: string; content: string },
  fetchImpl: typeof fetch = fetch,
): Promise<RelayResult> {
  let res: Response
  try {
    res = await fetchImpl(relayUrl.replace(/\/+$/, '') + '/peer/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to_peer: input.target.peer,
        to_alias: input.target.alias,
        from_alias: input.from_alias,
        ...(input.from_kind ? { from_kind: input.from_kind } : {}),
        content: input.content,
      }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (err) {
    throw new PeerRelayError(
      `peer relay at ${relayUrl} unreachable: ${err instanceof Error ? err.message : String(err)}`,
      { uncertain: isTimeoutLikeError(err) },
    )
  }
  const text = await res.text()
  let body: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {}
  if (!res.ok) {
    const bodyObj = body ?? {}
    let detail = ''
    if (typeof bodyObj.detail === 'object' && bodyObj.detail && 'error' in bodyObj.detail) {
      const outerErr = (bodyObj.detail as { error: unknown; detail?: unknown }).error
      const inner = (bodyObj.detail as { detail?: unknown }).detail
      const innerErr = typeof inner === 'object' && inner && 'error' in inner
        ? `: ${(inner as { error: unknown }).error}`
        : ''
      detail = ` (${outerErr}${innerErr})`
    }
    const known = Array.isArray(bodyObj.known_peers) ? `; known peers: ${bodyObj.known_peers.join(', ') || 'none'}` : ''
    const errorMessage = `${typeof bodyObj.error === 'string' ? bodyObj.error : `peer relay returned HTTP ${res.status}`}${detail}${known}`
    throw new PeerRelayError(errorMessage, { uncertain: isUncertainGatewayStatus(res.status, errorMessage) })
  }
  if (!body || body.ok === false || typeof body.envelope_id !== 'string' || body.envelope_id.trim() === '') {
    throw new PeerRelayError('peer relay returned an incomplete confirmation; delivery outcome is uncertain', {
      uncertain: true,
    })
  }
  const remote = (body.remote && typeof body.remote === 'object' ? body.remote : {}) as { switchboard?: { delivered_notification?: unknown } }
  return {
    envelope_id: body.envelope_id,
    peer: String(body.peer ?? input.target.peer),
    delivered_notification: remote.switchboard?.delivered_notification === true,
  }
}

export interface KnownPeersResult {
  /** True when the local gateway answered GET /peer/peers; false when down or running an older gateway. */
  available: boolean
  self: string | null
  peers: string[]
}

/**
 * Asks the local gateway which peer machine names are configured in peers.json.
 * Never throws: an unreachable or older gateway degrades cleanly to no listed peers.
 */
export async function listKnownPeers(
  relayUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_KNOWN_PEERS_TIMEOUT_MS,
): Promise<KnownPeersResult> {
  let res: Response
  try {
    res = await fetchImpl(relayUrl.replace(/\/+$/, '') + '/peer/peers', {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return { available: false, self: null, peers: [] }
  }
  if (!res.ok) return { available: false, self: null, peers: [] }
  try {
    const body = await res.json() as { self?: unknown; peers?: unknown }
    const self = isValidPeerName(body?.self) ? body.self : null
    const rawPeers = Array.isArray(body?.peers) ? body.peers : []
    const peers = [...new Set(rawPeers.filter(isValidPeerName))].sort()
    return { available: true, self, peers }
  } catch {
    return { available: false, self: null, peers: [] }
  }
}

export interface PeerSessionPublic {
  /** `<peer>:<alias>`, the string `send` accepts. */
  alias: string
  client_kind: string
  online: boolean
  last_activity: string
  /** Null when none is set, or when the peer runs a daemon without statuses. */
  status: string | null
  status_updated_at: string | null
}

/** Asks the local gateway which sessions are online on a peer machine. */
export async function listPeerSessions(
  relayUrl: string,
  peer: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): Promise<{ peer: string; sessions: PeerSessionPublic[] }> {
  if (!isValidPeerName(peer)) {
    throw new PeerRelayError(`invalid peer name: ${peer}`)
  }
  let res: Response
  try {
    res = await fetchImpl(relayUrl.replace(/\/+$/, '') + '/peer/sessions?peer=' + encodeURIComponent(peer), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new PeerRelayError(
      `peer relay at ${relayUrl} unreachable: ${err instanceof Error ? err.message : String(err)}`,
      { uncertain: isTimeoutLikeError(err) },
    )
  }
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try { body = JSON.parse(text) as Record<string, unknown> } catch {}
  if (!res.ok) {
    const known = Array.isArray(body.known_peers) ? `; known peers: ${body.known_peers.join(', ') || 'none'}` : ''
    throw new PeerRelayError(`${typeof body.error === 'string' ? body.error : `peer relay returned HTTP ${res.status}`}${known}`)
  }
  const raw = Array.isArray(body.sessions) ? body.sessions as Array<Record<string, unknown>> : []
  return {
    peer,
    sessions: raw
      .filter(s => typeof s.alias === 'string' && s.alias)
      .map(s => ({
        alias: `${peer}:${s.alias as string}`,
        client_kind: typeof s.client_kind === 'string' ? s.client_kind : 'unknown',
        online: s.online === true,
        last_activity: typeof s.last_activity === 'string' ? s.last_activity : '',
        status: typeof s.status === 'string' ? s.status : null,
        status_updated_at: typeof s.status_updated_at === 'string' ? s.status_updated_at : null,
      })),
  }
}
