/**
 * Client for the Codex app-server (JSON-RPC over WebSocket), brought over
 * from codex-bridge's CodexClient.
 *
 * The daemon needs two things from Codex: open a new thread, and start a turn
 * on an existing thread. A turn is how mail reaches a Codex peer, the
 * counterpart of writing to a Claude Code session's inbox socket.
 *
 * A thread the app-server has loaded keeps a full set of helper processes
 * alive until nobody subscribes to it, so every thread this client touches is
 * unsubscribed again: when its turn completes, or after `maxTurnMs` if that
 * notification never arrives. The daemon runs for weeks; a thread that stayed
 * subscribed would stay in memory for as long.
 */

export class CodexRequestError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message)
    this.name = 'CodexRequestError'
  }
}

export interface CodexAppServer {
  /** Opens a new thread and returns its id. */
  startThread(opts: { cwd: string; model?: string }): Promise<string>
  /**
   * Starts a turn carrying `text`. Resolves once Codex has accepted the turn,
   * not when the turn finishes; rejects with Codex's own message when the
   * thread cannot be resumed or the turn is refused.
   */
  startTurn(threadId: string, text: string): Promise<void>
  /**
   * The name Codex has for the thread; null when it has none, or when the
   * app-server cannot be asked. Reading it does not load the thread.
   */
  threadName(threadId: string): Promise<string | null>
  /**
   * Ids of the threads the app-server holds in memory: those some client (a
   * terminal, the desktop app, a turn in progress) is subscribed to. Null when
   * the app-server cannot be asked.
   */
  loadedThreadIds(): Promise<string[] | null>
  /** Gives up a thread no turn will complete on, e.g. one whose first turn was refused. */
  releaseThread(threadId: string): void
  stop(): void
}

/**
 * Opens the WebSocket. One case needs help: a `ws+unix://C:/…` address on
 * Windows. Bun drops the drive letter from such a path and looks for the rest
 * on the drive of the current directory, so a daemon running from D: cannot
 * reach a socket on C: (seen with Bun 1.4.5; none of eight spellings of the
 * address got through). The path is resolved inside the constructor, so the
 * current directory is moved to that drive's root for the constructor call
 * only. There is no await between the two chdir calls, and the daemon runs
 * on one thread, so nothing else in this process can see the changed
 * directory. Revisit this if the daemon ever starts Workers.
 */
export function openWebSocket(url: string): WebSocket {
  const drive = /^ws\+unix:\/\/([A-Za-z]:)\//.exec(url)?.[1]
  if (process.platform !== 'win32' || !drive) return new WebSocket(url)
  const directory = process.cwd()
  process.chdir(`${drive}/`)
  try {
    return new WebSocket(url)
  } finally {
    process.chdir(directory)
  }
}

/** A list that has not ended after this many pages counts as one the app-server could not give. */
const LOADED_LIST_MAX_PAGES = 100

interface Pending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function connectCodexAppServer(
  wsUrl: string,
  opts: {
    requestTimeoutMs?: number
    maxTurnMs?: number
    log?: (line: string) => void
    /**
     * Called when the app-server announces a thread's new name. It announces
     * renames made through itself, for every thread, to every connection.
     */
    onThreadName?: (threadId: string, name: string) => void
  } = {},
): CodexAppServer {
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000
  const maxTurnMs = opts.maxTurnMs ?? 2 * 60 * 60 * 1000
  const log = opts.log ?? ((line: string) => process.stderr.write(`switchboard: codex ${line}\n`))

  let ws: WebSocket | null = null
  let connecting: Promise<void> | null = null
  let stopped = false
  let nextId = 1
  const pending = new Map<number, Pending>()
  /**
   * Threads this connection is subscribed to (started or resumed, not yet
   * released), each with the timer that releases it if no turn/completed comes.
   */
  const subscribed = new Map<string, ReturnType<typeof setTimeout>>()

  function subscribe(threadId: string): void {
    clearTimeout(subscribed.get(threadId))
    subscribed.set(threadId, setTimeout(() => {
      log(`thread ${threadId} got no turn/completed within ${maxTurnMs} ms; releasing it`)
      release(threadId)
    }, maxTurnMs))
  }

  function dropConnection(reason: string): void {
    ws = null
    connecting = null
    for (const [, timer] of subscribed) clearTimeout(timer)
    subscribed.clear()
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new CodexRequestError(reason))
    }
    pending.clear()
  }

  function request(method: string, params: Record<string, unknown>): Promise<any> {
    const socket = ws
    if (!socket) return Promise.reject(new CodexRequestError('not connected to the Codex app-server'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new CodexRequestError(`${method} got no answer within ${requestTimeoutMs} ms`))
      }, requestTimeoutMs)
      pending.set(id, { resolve, reject, timer })
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  function release(threadId: string): void {
    if (!subscribed.has(threadId)) return
    clearTimeout(subscribed.get(threadId))
    subscribed.delete(threadId)
    request('thread/unsubscribe', { threadId }).catch((error) => {
      log(`could not release thread ${threadId}: ${error.message}`)
    })
  }

  function onMessage(raw: string): void {
    let message: any
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (message.id !== undefined && message.method === undefined) {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) {
        entry.reject(new CodexRequestError(message.error.message ?? JSON.stringify(message.error), message.error.code))
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (message.method === 'turn/completed') {
      const threadId = message.params?.threadId
      if (typeof threadId === 'string') release(threadId)
    }
    if (message.method === 'thread/name/updated') {
      const { threadId, threadName } = message.params ?? {}
      if (typeof threadId === 'string' && typeof threadName === 'string' && threadName.trim() !== '') {
        opts.onThreadName?.(threadId, threadName.trim())
      }
    }
  }

  function ensureConnected(): Promise<void> {
    if (stopped) return Promise.reject(new CodexRequestError('the Codex client is stopped'))
    // Checked first: the socket is open before the initialize handshake is done.
    if (connecting) return connecting
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve()
    connecting = new Promise<void>((resolve, reject) => {
      const socket = openWebSocket(wsUrl)
      let opened = false
      socket.onopen = () => {
        opened = true
        ws = socket
        request('initialize', { clientInfo: { name: 'switchboard', version: '0.1.0' } })
          .then(() => {
            socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }))
            connecting = null
            resolve()
          })
          .catch((error) => {
            socket.close()
            reject(error)
          })
      }
      socket.onmessage = (event) => onMessage(String(event.data))
      socket.onerror = () => {
        if (!opened) {
          connecting = null
          reject(new CodexRequestError(`cannot reach the Codex app-server at ${wsUrl}`))
        }
      }
      socket.onclose = () => {
        if (ws === socket || !opened) dropConnection('the Codex app-server closed the connection')
      }
    })
    return connecting
  }

  return {
    async startThread({ cwd, model }) {
      await ensureConnected()
      const params: Record<string, unknown> = { approvalPolicy: 'never', cwd }
      if (model) params.model = model
      const result = await request('thread/start', params)
      const threadId = result?.thread?.id
      if (typeof threadId !== 'string' || !threadId) {
        throw new CodexRequestError('thread/start returned no thread id')
      }
      subscribe(threadId)
      return threadId
    },

    async startTurn(threadId, text) {
      await ensureConnected()
      const alreadySubscribed = subscribed.has(threadId)
      if (!alreadySubscribed) {
        await request('thread/resume', { threadId, approvalPolicy: 'never' })
      }
      subscribe(threadId)
      try {
        await request('turn/start', { threadId, input: [{ type: 'text', text }] })
      } catch (error) {
        // A thread resumed only for this turn would stay loaded with nobody
        // waiting for a turn/completed to release it.
        if (!alreadySubscribed) release(threadId)
        throw error
      }
    },

    async threadName(threadId) {
      try {
        await ensureConnected()
        const result = await request('thread/read', { threadId })
        const name = result?.thread?.name
        return typeof name === 'string' && name.trim() !== '' ? name.trim() : null
      } catch {
        return null
      }
    },

    async loadedThreadIds() {
      try {
        await ensureConnected()
        const ids: string[] = []
        let cursor: string | null = null
        for (let page = 0; page < LOADED_LIST_MAX_PAGES; page++) {
          const result: any = await request('thread/loaded/list', cursor === null ? {} : { cursor })
          if (!Array.isArray(result?.data)) return null
          ids.push(...result.data.filter((id: unknown): id is string => typeof id === 'string'))
          cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null
          if (cursor === null) return ids
        }
        return null
      } catch {
        return null
      }
    },

    releaseThread(threadId) {
      release(threadId)
    },

    stop() {
      stopped = true
      const socket = ws
      dropConnection('the Codex client is stopped')
      socket?.close()
    },
  }
}
