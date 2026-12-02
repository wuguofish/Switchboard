/**
 * Switchboard identity for OpenCode.
 *
 * Every session of one OpenCode server shares a single MCP connection to
 * Switchboard, and a tool call does not say which session made it. This
 * hook adds that to every Switchboard tool call: client_kind="opencode" and
 * client_session_id=<the calling session>, overwriting whatever the model put
 * there. Switchboard does everything else (registering, names, waking).
 *
 * Loaded by every OpenCode process (headless server, attach, plain TUI) and
 * behaves the same in each.
 */

/** OpenCode names an MCP tool `<server name>_<tool>`; the server name is the key in the OpenCode config. */
const TOOL_PREFIX = `${process.env.SWITCHBOARD_MCP_NAME ?? "switchboard"}_`

export const SwitchboardIdentity = async () => ({
  "tool.execute.before": async (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: any },
  ) => {
    if (!input.tool.startsWith(TOOL_PREFIX)) return
    output.args ??= {}
    output.args.client_kind = "opencode"
    output.args.client_session_id = input.sessionID
  },
})
