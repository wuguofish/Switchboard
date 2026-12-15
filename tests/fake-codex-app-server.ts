/**
 * Stand-in for the Codex app-server in tests: speaks the handful of JSON-RPC
 * methods the daemon uses and records what it was asked.
 *
 * Message shapes follow codex-bridge's CodexClient and the checks against a
 * real app-server recorded in docs/plans/2026-12-02-codex-adapter.md (task 0).
 */
import type { ServerWebSocket } from 'bun'

export interface FakeCodexRequest {
  method: string
  params: any
}

export interface FakeCodexAppServer {
  url: string
  /** Every request received, in order, without the initialize handshake. */
  requests: FakeCodexRequest[]
  /** Thread ids that thread/resume answers with "no rollout found". */
  missingThreads: Set<string>
  /** Thread id → the name Codex has for it. A thread without an entry has no name. */
  threadNames: Map<string, string>
  /** Thread ids thread/loaded/list reports, two to a page. */
  loadedThreads: string[]
  /** When true, thread/loaded/list answers every page with the same cursor. */
  loadedListNeverEnds: boolean
  /** Names a thread and announces it to every connection, as thread/name/set does. */
  renameThread(threadId: string, name: string): void
  /** When set, the next turn/start is refused with this message. */
  rejectNextTurn: string | null
  /** When false, turns stay open until completeTurn() is called. */
  autoCompleteTurns: boolean
  completeTurn(threadId: string): void
  /** Closes every client connection, as a restarted app-server would. */
  dropConnections(): void
  stop(): void
}

export function startFakeCodexAppServer(port: number): FakeCodexAppServer {
  const sockets = new Set<ServerWebSocket<unknown>>()
  const turnOwners = new Map<string, ServerWebSocket<unknown>>()

  const fake: FakeCodexAppServer = {
    url: `ws://127.0.0.1:${port}`,
    requests: [],
    missingThreads: new Set(),
    threadNames: new Map(),
    loadedThreads: [],
    loadedListNeverEnds: false,
    renameThread(threadId, name) {
      fake.threadNames.set(threadId, name)
      for (const socket of sockets) {
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'thread/name/updated', params: { threadId, threadName: name } }))
      }
    },
    rejectNextTurn: null,
    autoCompleteTurns: true,
    completeTurn(threadId) {
      const socket = turnOwners.get(threadId)
      turnOwners.delete(threadId)
      socket?.send(JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: `turn-${threadId}`, status: 'completed' } },
      }))
    },
    dropConnections() {
      for (const socket of sockets) socket.close()
    },
    stop() {
      server.stop(true)
    },
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch(req, srv) {
      return srv.upgrade(req) ? undefined : new Response('expected a WebSocket', { status: 400 })
    },
    websocket: {
      open(socket) {
        sockets.add(socket)
      },
      close(socket) {
        sockets.delete(socket)
      },
      message(socket, raw) {
        const message = JSON.parse(String(raw))
        if (message.id === undefined) return
        const { id, method, params } = message
        const ok = (result: unknown): void => { socket.send(JSON.stringify({ jsonrpc: '2.0', id, result })) }
        const fail = (code: number, text: string): void => {
          socket.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message: text } }))
        }

        if (method === 'initialize') return ok({})
        fake.requests.push({ method, params })

        if (method === 'thread/start') return ok({ thread: { id: crypto.randomUUID() } })
        if (method === 'thread/resume') {
          return fake.missingThreads.has(params.threadId)
            ? fail(-32600, `no rollout found for thread id ${params.threadId}`)
            : ok({ thread: { id: params.threadId } })
        }
        if (method === 'thread/loaded/list') {
          if (fake.loadedListNeverEnds) return ok({ data: ['thread-1'], nextCursor: 'again' })
          const start = Number(params.cursor ?? 0)
          const next = start + 2
          return ok({ data: fake.loadedThreads.slice(start, next), nextCursor: next < fake.loadedThreads.length ? String(next) : null })
        }
        if (method === 'thread/read') {
          return fake.missingThreads.has(params.threadId)
            ? fail(-32600, `no rollout found for thread id ${params.threadId}`)
            : ok({ thread: { id: params.threadId, name: fake.threadNames.get(params.threadId) ?? null } })
        }
        if (method === 'turn/start') {
          if (fake.rejectNextTurn !== null) {
            const text = fake.rejectNextTurn
            fake.rejectNextTurn = null
            return fail(-32000, text)
          }
          turnOwners.set(params.threadId, socket)
          ok({ turn: { id: `turn-${params.threadId}` } })
          if (fake.autoCompleteTurns) fake.completeTurn(params.threadId)
          return
        }
        if (method === 'thread/unsubscribe') return ok({ status: 'unsubscribed' })
        fail(-32601, `unknown method ${method}`)
      },
    },
  })

  return fake
}

/** Resolves once `check()` holds, or throws after `timeoutMs`. */
export async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await Bun.sleep(10)
  }
}
