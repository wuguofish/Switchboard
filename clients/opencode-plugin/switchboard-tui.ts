/**
 * Switchboard doorbell for an interactive OpenCode TUI.
 *
 * A turn that another OpenCode process starts on this session does not show
 * on this screen until it is reopened, so mail for the session on screen is
 * delivered from here instead: wait for it with /poll, read it, show a toast
 * (and a desktop notification when the terminal is not focused), then start
 * the turn with promptAsync in this process. While this plugin polls for the
 * session, and for a short while after, Switchboard leaves it alone.
 *
 * It does not register the session or name it: the session does that itself
 * with the Switchboard MCP tools. Until it has, /poll answers no-session and
 * this plugin looks again every few seconds.
 */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"

const SWITCHBOARD_URL = (process.env.SWITCHBOARD_URL ?? "http://127.0.0.1:9876").replace(/\/$/, "")
const ROUTE_CHECK_MS = 750
const RETRY_MS = 5_000
const REQUEST_TIMEOUT_MS = 15_000
const POLL_TIMEOUT_S = 240
const WEEKDAYS_ZH = "日一二三四五六"

type Doorbell = {
  sessionId: string
  abort: AbortController
}

type MailMessage = {
  sender_alias: string | null
  created_at: string
  content: string
  is_broadcast: boolean
}

/** Mail already marked read by /messages/read, kept until promptAsync accepts it. */
type Batch = {
  alias: string
  messages: MailMessage[]
  notified: boolean
  delivering: Promise<boolean> | null
}

type ReadResult =
  | { status: "messages"; messages: MailMessage[] }
  | { status: "stale" }
  | { status: "unavailable" }

async function responseJson(response: Response): Promise<any> {
  return response.json().catch(() => null)
}

function attr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
}

/** `2026-07-04T14:02:11.123+08:00` → `2026-07-04(六)T14:02:11+08:00`, as Switchboard writes it for a reader. */
function readableTime(taipeiIso: string): string {
  const match = taipeiIso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(\+08:00)$/)
  if (!match) return taipeiIso
  const [, year, month, day, time, offset] = match
  const weekday = WEEKDAYS_ZH[new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDay()]
  return `${year}-${month}-${day}(${weekday})T${time}${offset}`
}

/**
 * The text of the turn, in the shape Switchboard's inboxDeliveryText() gives
 * a woken session. /messages/read does not say what kind of client the
 * sender is, so the `kind` attribute is left out.
 */
function deliveryText(messages: MailMessage[]): string {
  return messages.map((message) => {
    const attrs = [
      `from="${attr(message.sender_alias ?? "unknown")}"`,
      `at="${attr(readableTime(message.created_at))}"`,
    ]
    if (message.is_broadcast) attrs.push('broadcast="true"')
    return `<switchboard ${attrs.join(" ")}>\n${message.content}\n</switchboard>`
  }).join("\n\n")
}

function requestSignal(abort: AbortSignal): AbortSignal {
  return AbortSignal.any([abort, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
}

async function pause(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, RETRY_MS)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

const tui: TuiPlugin = async (api) => {
  let disposed = false
  let doorbell: Doorbell | null = null
  const batches = new Map<string, Batch>()

  function shownSessionId(): string | null {
    const route = api.route.current
    if (route.name !== "session") return null
    const sessionID = route.params?.sessionID
    return typeof sessionID === "string" && sessionID ? sessionID : null
  }

  async function readMessages(bell: Doorbell, generation: number): Promise<ReadResult> {
    try {
      const response = await fetch(`${SWITCHBOARD_URL}/messages/read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_kind: "opencode",
          client_session_id: bell.sessionId,
          generation,
        }),
        signal: requestSignal(bell.abort.signal),
      })
      if (response.status === 409) return { status: "stale" }
      const data = await responseJson(response)
      if (!response.ok || !Array.isArray(data?.messages)) return { status: "unavailable" }
      return { status: "messages", messages: data.messages }
    } catch {
      return { status: "unavailable" }
    }
  }

  async function notify(batch: Batch): Promise<void> {
    if (batch.notified) return
    batch.notified = true
    try {
      api.ui.toast({
        title: "Switchboard",
        message: `${batch.alias} 收到 ${batch.messages.length} 封新訊息`,
        variant: "info",
        duration: 5_000,
      })
    } catch {}
    await api.attention.notify({
      title: "Switchboard",
      message: `收到 ${batch.messages.length} 封新訊息`,
      notification: { when: "blurred" },
      sound: false,
    }).catch(() => {})
  }

  /** Starts the turn for the session's read batch; true once OpenCode accepted it. */
  function deliver(sessionId: string): Promise<boolean> {
    const batch = batches.get(sessionId)
    if (!batch) return Promise.resolve(true)
    batch.delivering ??= (async () => {
      await notify(batch)
      try {
        const prompted = await api.client.session.promptAsync({
          sessionID: sessionId,
          parts: [{ type: "text", text: deliveryText(batch.messages) }],
        })
        if (prompted.error) return false
        batches.delete(sessionId)
        return true
      } catch {
        return false
      }
    })().finally(() => {
      batch.delivering = null
    })
    return batch.delivering
  }

  async function ring(bell: Doorbell): Promise<void> {
    const signal = bell.abort.signal
    while (!disposed && !signal.aborted) {
      try {
        if (batches.has(bell.sessionId)) {
          if (!(await deliver(bell.sessionId))) await pause(signal)
          continue
        }
        const url = new URL(`${SWITCHBOARD_URL}/poll`)
        url.searchParams.set("client_kind", "opencode")
        url.searchParams.set("client_session_id", bell.sessionId)
        url.searchParams.set("timeout_s", String(POLL_TIMEOUT_S))
        const response = await fetch(url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout((POLL_TIMEOUT_S + 15) * 1_000)]),
        })
        if (!response.ok) throw new Error(`poll failed: ${response.status}`)
        const data = await responseJson(response)
        if (data?.status === "no-session") {
          await pause(signal)
          continue
        }
        if (data?.status !== "unread") continue

        const read = await readMessages(bell, data.generation)
        if (read.status !== "messages") {
          // stale: the row was registered again since the poll; the next poll carries the new generation.
          await pause(signal)
          continue
        }
        if (read.messages.length === 0) continue
        batches.set(bell.sessionId, {
          alias: typeof data.alias === "string" ? data.alias : bell.sessionId,
          messages: read.messages,
          notified: false,
          delivering: null,
        })
      } catch {
        if (disposed || signal.aborted) return
        await pause(signal)
      }
    }
  }

  function followRoute(): void {
    if (disposed) return
    const sessionId = shownSessionId()
    if (doorbell?.sessionId === sessionId) return
    doorbell?.abort.abort()
    doorbell = sessionId ? { sessionId, abort: new AbortController() } : null
    if (doorbell) void ring(doorbell)
  }

  const routeTimer = setInterval(followRoute, ROUTE_CHECK_MS)
  ;(routeTimer as any).unref?.()
  followRoute()

  api.lifecycle.onDispose(() => {
    disposed = true
    clearInterval(routeTimer)
    doorbell?.abort.abort()
    doorbell = null
  })
}

const plugin: TuiPluginModule & { id: string } = {
  id: "switchboard.tui-doorbell",
  tui,
}

export default plugin
