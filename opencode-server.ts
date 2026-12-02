/**
 * The two things the daemon asks of a headless OpenCode server: a session's
 * title (its Switchboard name) and a new turn carrying mail. Same role as
 * codex-app-server.ts for Codex.
 */

const TITLE_TIMEOUT_MS = 3_000
const PROMPT_TIMEOUT_MS = 10_000
/** OpenCode titles a session it has not named yet `New session - <ISO time>`. */
const DEFAULT_TITLE_PREFIX = 'New session - '

export interface OpencodeServer {
  /** The session's title; null when the server is unreachable or does not know the session. */
  sessionTitle(sessionId: string): Promise<string | null>
  /** Queues a turn on the session carrying `text`; throws unless the server accepts it. */
  promptAsync(sessionId: string, text: string): Promise<void>
}

/** The Switchboard name a session title gives, or null when the title does not count as a name. */
export function opencodeTitleAsName(title: string | null): string | null {
  const name = title?.trim() ?? ''
  if (name === '' || name.startsWith(DEFAULT_TITLE_PREFIX)) return null
  return name
}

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

    async promptAsync(sessionId, text) {
      const response = await fetch(`${sessionUrl(sessionId)}/prompt_async`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text }] }),
        signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      })
      if (!response.ok) {
        throw new Error(`OpenCode answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`)
      }
    },
  }
}
