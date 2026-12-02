/**
 * Stand-in for a headless OpenCode server in tests: answers the two
 * endpoints the daemon uses and records what it was asked. Shapes follow
 * OpenCode 1.19 (docs/specs/2026-12-02-opencode-adapter.zh-TW.md).
 */

export interface FakeOpencodePrompt {
  sessionId: string
  text: string
}

export interface FakeOpencodeServer {
  url: string
  /** Session id → title. `GET /session/{id}` answers 404 for ids not listed. */
  titles: Map<string, string>
  /** Session ids looked up with `GET /session/{id}`, in order. */
  lookups: string[]
  /** Turns queued with `POST /session/{id}/prompt_async`, in order. */
  prompts: FakeOpencodePrompt[]
  /** Status `prompt_async` answers with; 204 as OpenCode does. */
  promptStatus: number
  stop(): void
}

export function startFakeOpencodeServer(port: number): FakeOpencodeServer {
  const fake: FakeOpencodeServer = {
    url: `http://127.0.0.1:${port}`,
    titles: new Map(),
    lookups: [],
    prompts: [],
    promptStatus: 204,
    stop() {
      server.stop(true)
    },
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      const path = new URL(req.url).pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (req.method === 'GET' && path.length === 2 && path[0] === 'session') {
        const sessionId = path[1]
        fake.lookups.push(sessionId)
        const title = fake.titles.get(sessionId)
        return title === undefined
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
