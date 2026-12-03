/**
 * Stand-in for OpenCode in tests: answers the endpoints the daemon uses and
 * records what it was asked. Two shapes:
 *   - 2.x background service (docs/specs/2026-12-03-opencode-2x.zh-TW.md):
 *     `/api/session/{id}` and `/api/session/{id}/prompt`, HTTP Basic,
 *     answers wrapped in `data`, 404 with `_tag`.
 *   - 1.x headless server: `/session/{id}` and `/session/{id}/prompt_async`.
 */
import { writeFileSync } from 'fs'

export interface FakeOpencodePrompt {
  sessionId: string
  text: string
  /** The 2.x `delivery` field; undefined for 1.x. */
  delivery?: string
}

export interface FakeOpencodeServer {
  url: string
  /** The 2.x service's password. */
  password: string
  /** Session id → title; null is a session that has no title yet. Ids not listed answer 404. */
  titles: Map<string, string | null>
  /** Session ids looked up, in order. */
  lookups: string[]
  /** Turns queued, in order. */
  prompts: FakeOpencodePrompt[]
  /** 2.x requests refused for a wrong or missing password. */
  unauthorized: number
  /** Status a turn is answered with: 2xx accepts it (1.x answers 204 as OpenCode 1.x does). */
  promptStatus: number
  /** Delay before every 2.x answer. */
  delayMs: number
  /** Writes the 2.x service.json the daemon reads: url and password, unless overridden. */
  writeServiceFile(path: string, overrides?: Record<string, unknown>): void
  stop(): void
}

export function startFakeOpencodeServer(port: number): FakeOpencodeServer {
  const fake: FakeOpencodeServer = {
    url: `http://127.0.0.1:${port}`,
    password: `fake-password-${port}`,
    titles: new Map(),
    lookups: [],
    prompts: [],
    unauthorized: 0,
    promptStatus: 204,
    delayMs: 0,
    writeServiceFile(path, overrides = {}) {
      writeFileSync(path, JSON.stringify({
        id: 'fake-service', version: '2.4.3', url: fake.url, pid: process.pid, password: fake.password, ...overrides,
      }))
    },
    stop() {
      server.stop(true)
    },
  }

  const authorized = (req: Request) =>
    req.headers.get('authorization') === `Basic ${Buffer.from(`opencode:${fake.password}`).toString('base64')}`

  async function answerApi(req: Request, path: string[]): Promise<Response> {
    if (fake.delayMs > 0) await Bun.sleep(fake.delayMs)
    if (!authorized(req)) {
      fake.unauthorized++
      return Response.json({ _tag: 'UnauthorizedError', message: 'Unauthorized' }, { status: 401 })
    }
    const sessionId = path[2]
    if (!fake.titles.has(sessionId)) {
      return Response.json({ _tag: 'SessionNotFoundError', sessionID: sessionId, message: `Session not found: ${sessionId}` }, { status: 404 })
    }
    if (req.method === 'GET' && path.length === 3) {
      fake.lookups.push(sessionId)
      const title = fake.titles.get(sessionId)
      return Response.json({ data: title === null ? { id: sessionId } : { id: sessionId, title } })
    }
    if (req.method === 'POST' && path.length === 4 && path[3] === 'prompt') {
      const body = await req.json() as { text: string; delivery?: string }
      fake.prompts.push({ sessionId, text: body.text, delivery: body.delivery })
      return fake.promptStatus >= 200 && fake.promptStatus < 300
        ? Response.json({ data: { id: `msg_fake${fake.prompts.length}`, delivery: body.delivery } })
        : Response.json({ _tag: 'FakeRefusal', message: 'refused' }, { status: fake.promptStatus })
    }
    return new Response('Not Found', { status: 404 })
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      const path = new URL(req.url).pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (path[0] === 'api' && path[1] === 'session' && path.length >= 3) return answerApi(req, path)
      if (req.method === 'GET' && path.length === 2 && path[0] === 'session') {
        const sessionId = path[1]
        fake.lookups.push(sessionId)
        const title = fake.titles.get(sessionId)
        return typeof title !== 'string'
          ? Response.json({ name: 'NotFoundError' }, { status: 404 })
          : Response.json({ id: sessionId, title })
      }
      if (req.method === 'POST' && path.length === 3 && path[0] === 'session' && path[2] === 'prompt_async') {
        const body = await req.json() as { parts: Array<{ type: string; text: string }> }
        fake.prompts.push({ sessionId: path[1], text: body.parts.map((part) => part.text).join('') })
        return new Response(null, { status: fake.promptStatus })
      }
      return new Response('Not Found', { status: 404 })
    },
  })

  return fake
}
