import { test, expect } from 'bun:test'
import { buildHookOutput, resolveDelivery } from '../hook-session-start'

test('buildHookOutput embeds cc_session_id into additionalContext', () => {
  const input = JSON.stringify({ session_id: 'cc-xyz-789', source: 'startup' })
  const out = buildHookOutput(input, 'socket', 'accept')
  expect(out).not.toBeNull()
  expect(out!.hookSpecificOutput.hookEventName).toBe('SessionStart')
  expect(out!.hookSpecificOutput.additionalContext).toContain('cc-xyz-789')
  expect(out!.hookSpecificOutput.additionalContext).toContain('mcp__switchboard__register')
  expect(out!.hookSpecificOutput.additionalContext).toContain("cc_session_id='cc-xyz-789'")
})

test('buildHookOutput lists sessions on another machine as a reason to register', () => {
  const input = JSON.stringify({ session_id: 'cc-peer-reason' })
  const ctx = buildHookOutput(input, 'socket', 'accept')!.hookSpecificOutput.additionalContext
  expect(ctx).toContain('sessions on another machine, addressed as <peer>:<alias>')
})

test('buildHookOutput returns null when stdin JSON has no session_id', () => {
  expect(buildHookOutput('{}')).toBeNull()
  expect(buildHookOutput('{"other":"field"}')).toBeNull()
})

test('buildHookOutput returns null on malformed JSON', () => {
  expect(buildHookOutput('not json')).toBeNull()
  expect(buildHookOutput('')).toBeNull()
})

test('buildHookOutput mentions anonymous fallback', () => {
  const input = JSON.stringify({ session_id: 'cc-any' })
  const out = buildHookOutput(input)
  expect(out!.hookSpecificOutput.additionalContext).toMatch(/anonymously|anonymous/i)
})

test('buildHookOutput teaches the Monitor-tool subscription path in monitor delivery', () => {
  const input = JSON.stringify({ session_id: 'cc-monitor-teach' })
  const out = buildHookOutput(input, 'monitor')
  const ctx = out!.hookSpecificOutput.additionalContext
  // The instructions must reference the Monitor tool, the /monitor endpoint,
  // the cc_session_id (so Claude can't be tempted to subscribe to someone
  // else's stream), and the three event verbs a subscriber must understand.
  expect(ctx).toContain('Monitor')
  expect(ctx).toContain('/monitor?cc_session_id=cc-monitor-teach')
  expect(ctx).toContain('hello')
  expect(ctx).toContain('inbox')
  expect(ctx).toContain('heartbeat')
  expect(ctx).toContain('read_messages')
})

test('channel delivery teaches the channel flag instead of Monitor', () => {
  const input = JSON.stringify({ session_id: 'cc-channel-teach' })
  const ctx = buildHookOutput(input, 'channel')!.hookSpecificOutput.additionalContext
  expect(ctx).toContain('--dangerously-load-development-channels server:switchboard')
  expect(ctx).toContain('<channel source="switchboard"')
  expect(ctx).not.toContain('/monitor?cc_session_id=')
  expect(ctx).toContain('inbox')
  expect(ctx).toContain('heartbeat')
  expect(ctx).toContain('read_messages')
})

test('a named session is told its alias is its session name and not to pass a role', () => {
  const input = JSON.stringify({ session_id: 'cc-named-hook' })
  const ctx = buildHookOutput(input, 'socket', 'accept', 'RCTX阿宇')!.hookSpecificOutput.additionalContext
  expect(ctx).toContain("mcp__switchboard__register(cc_session_id='cc-named-hook')")
  expect(ctx).toContain('named "RCTX阿宇"')
  expect(ctx).not.toContain("role='<your-role-name>'")
  expect(ctx).not.toContain('no name yet')
})

test('an unnamed session is told to register a placeholder and that /rename takes over', () => {
  const input = JSON.stringify({ session_id: 'cc-unnamed-hook' })
  const ctx = buildHookOutput(input, 'socket', 'accept', null)!.hookSpecificOutput.additionalContext
  expect(ctx).toContain('no name yet')
  expect(ctx).toContain("role='<placeholder>'")
  expect(ctx).toContain('/rename')
})

test('resolveDelivery defaults to socket; channel and monitor are explicit opt-in', () => {
  expect(resolveDelivery(undefined)).toBe('socket')
  expect(resolveDelivery('socket')).toBe('socket')
  expect(resolveDelivery('monitor')).toBe('monitor')
  expect(resolveDelivery('channel')).toBe('channel')
  expect(resolveDelivery('typo')).toBe('socket')
})

for (const mode of ['socket', 'monitor', 'channel'] as const) {
  test(`${mode} delivery says what the unverified-sender notice means and what it does not allow`, () => {
    const ctx = buildHookOutput(JSON.stringify({ session_id: `cc-notice-${mode}` }), mode, 'accept')!.hookSpecificOutput.additionalContext
    expect(ctx).toContain('notice="..."')
    expect(ctx).toContain('sender_notice')
    expect(ctx).toContain('may not have sent it')
    expect(ctx).toContain('over its own MCP connection\nis never marked')
    expect(ctx).toContain('agrees to that specific action in an unmarked reply')
    expect(ctx).toContain('/external/send can reuse a name its session has released')
    expect(ctx).toContain('is not a go-ahead')
    expect(ctx).toContain('via="peer"')
    expect(ctx).toContain('"via": "peer"')
    expect(ctx).toContain('via="peer" and kind are not\nproof of identity on their own')
    expect(ctx).toContain("from another machine's browser console")
  })
}

test('socket delivery needs no watch and reports the inbound preflight', () => {
  const input = JSON.stringify({ session_id: 'cc-socket' })
  const ok = buildHookOutput(input, 'socket', 'accept')!.hookSpecificOutput.additionalContext
  expect(ok).toContain('inbox socket')
  expect(ok).toContain('already marked read')
  expect(ok).not.toContain('Monitor(')
  expect(ok).not.toContain('development-channels')
  expect(ok).toContain('"accept"')
  expect(ok).not.toContain('WARNING')

  const warn = buildHookOutput(input, 'socket', null)!.hookSpecificOutput.additionalContext
  expect(warn).toContain('WARNING')
  expect(warn).toContain('not set')
})
