/**
 * The two things the daemon asks of OpenCode: a session's title (its
 * Switchboard name) and a turn carrying mail. Same role as
 * codex-app-server.ts for Codex.
 *
 * OpenCode 2.x: connectOpencodeService talks to the background service whose
 * address and password sit in its service.json. OpenCode 1.x:
 * connectOpencodeServer talks to a headless server without a password.
 */
import { readFile } from 'fs/promises'

const TITLE_TIMEOUT_MS = 3_000
const TURN_TIMEOUT_MS = 10_000
/** OpenCode 1.x titles a session it has not named yet `New session - <ISO time>`. */
const DEFAULT_TITLE_PREFIX = 'New session - '
/** The user name of the background service's HTTP Basic authentication. */
const SERVICE_USER = 'opencode'

export interface OpencodeServer {
  /** The session's title; null when it has none. May throw OpencodeServiceError. */
  sessionTitle(sessionId: string): Promise<string | null>
  /** Queues a turn on the session carrying `text`; throws unless OpenCode accepts it. */
  queueTurn(sessionId: string, text: string): Promise<void>
}

/** A failure whose message is safe to log: no password, header or response body in it. */
export class OpencodeServiceError extends Error {}

/** The Switchboard name a session title gives, or null when the title does not count as a name. */
export function opencodeTitleAsName(title: string | null): string | null {
  const name = title?.trim() ?? ''
  if (name === '' || name.startsWith(DEFAULT_TITLE_PREFIX)) return null
  return name
}

interface ServiceAccess {
  origin: string
  authorization: string
}

export interface OpencodeServiceTimeouts {
  titleMs?: number
  turnMs?: number
}

/**
 * The OpenCode 2.x background service. service.json is read on every
 * request, so a service restarted on another port or with another password
 * is followed without restarting the daemon.
 */
export function connectOpencodeService(serviceFile: string, timeouts: OpencodeServiceTimeouts = {}): OpencodeServer {
  const titleTimeoutMs = timeouts.titleMs ?? TITLE_TIMEOUT_MS
  const turnTimeoutMs = timeouts.turnMs ?? TURN_TIMEOUT_MS

  async function readServiceAccess(): Promise<ServiceAccess> {
    let raw: string
    try {
      raw = await readFile(serviceFile, 'utf8')
    } catch (err) {
      throw new OpencodeServiceError(`cannot read ${serviceFile} (${errorCode(err)})`)
    }
    let service: { url?: unknown; password?: unknown }
    try {
      service = JSON.parse(raw)
    } catch {
      throw new OpencodeServiceError(`${serviceFile} is not JSON`)
    }
    if (typeof service?.url !== 'string' || typeof service.password !== 'string' || service.password === '') {
      throw new OpencodeServiceError(`${serviceFile} lacks url or password`)
    }
    const origin = httpOrigin(service.url)
    if (origin === null) throw new OpencodeServiceError(`${serviceFile} has no valid http url`)
    const credentials = Buffer.from(`${SERVICE_USER}:${service.password}`).toString('base64')
    return { origin, authorization: `Basic ${credentials}` }
  }

  async function request(path: string, init: RequestInit, timeoutMs: number): Promise<{ origin: string; response: Response }> {
    const { origin, authorization } = await readServiceAccess()
    let response: Response
    try {
      response = await fetch(origin + path, {
        ...init,
        headers: { ...init.headers, authorization },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new OpencodeServiceError(`${origin} did not answer within ${timeoutMs} ms`)
      }
      throw new OpencodeServiceError(`cannot reach ${origin} (${errorCode(err)}); is the OpenCode service running?`)
    }
    if (response.status === 401) {
      await response.body?.cancel()
      throw new OpencodeServiceError(`${origin} refused the password in ${serviceFile} (401)`)
    }
    return { origin, response }
  }

  async function refusal(origin: string, sessionId: string, response: Response): Promise<OpencodeServiceError> {
    const tag = await errorTag(response)
    if (response.status === 404) {
      return new OpencodeServiceError(`${origin} has no session ${sessionId} (404${tag ? ` ${tag}` : ''})`)
    }
    return new OpencodeServiceError(`${origin} answered ${response.status}${tag ? ` ${tag}` : ''}`)
  }

  const sessionPath = (sessionId: string) => `/api/session/${encodeURIComponent(sessionId)}`

  return {
    async sessionTitle(sessionId) {
      const { origin, response } = await request(sessionPath(sessionId), {}, titleTimeoutMs)
      if (!response.ok) throw await refusal(origin, sessionId, response)
      let body: { data?: { title?: unknown } }
      try {
        body = await response.json()
      } catch {
        throw new OpencodeServiceError(`${origin} answered ${response.status} without JSON`)
      }
      const title = body?.data?.title
      return typeof title === 'string' ? title : null
    },

    async queueTurn(sessionId, text) {
      const { origin, response } = await request(`${sessionPath(sessionId)}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, delivery: 'queue' }),
      }, turnTimeoutMs)
      if (!response.ok) throw await refusal(origin, sessionId, response)
      await response.body?.cancel()
    },
  }
}

/** The OpenCode 1.x headless server: no password, the pre-/api paths. */
export function connectOpencodeServer(baseUrl: string): OpencodeServer {
  const origin = baseUrl.replace(/\/+$/, '')
  const sessionUrl = (sessionId: string) => `${origin}/session/${encodeURIComponent(sessionId)}`

  return {
    async sessionTitle(sessionId) {
      try {
        const response = await fetch(sessionUrl(sessionId), { signal: AbortSignal.timeout(TITLE_TIMEOUT_MS) })
        if (!response.ok) return null
        const session = await response.json() as { title?: unknown }
        return typeof session.title === 'string' ? session.title : null
      } catch {
        return null
      }
    },

    async queueTurn(sessionId, text) {
      const response = await fetch(`${sessionUrl(sessionId)}/prompt_async`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text }] }),
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
      })
      if (!response.ok) {
        throw new Error(`OpenCode answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`)
      }
    },
  }
}

/** `http(s)://host:port` of a URL, without path or credentials; null for anything else. */
function httpOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
  } catch {
    return null
  }
}

/** The system error code (ENOENT, ConnectionRefused, …) of a failure, never its message. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Za-z0-9_]+$/.test(code) ? code : 'error'
}

/** OpenCode's `_tag` for a refusal (e.g. SessionNotFoundError), when the body is JSON that has one. */
async function errorTag(response: Response): Promise<string | null> {
  const body = await response.json().catch(() => null) as { _tag?: unknown } | null
  const tag = body?._tag
  return typeof tag === 'string' && /^[A-Za-z0-9_]+$/.test(tag) ? tag : null
}
