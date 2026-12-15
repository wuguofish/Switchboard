import { loadSessionState, saveSessionState, withSessionLock } from '../../clients/antigravity/state'
import { existsSync, writeFileSync } from 'fs'
import { join } from 'path'

const [stateDir, conversationId] = process.argv.slice(2) as [string, string]
withSessionLock(stateDir, conversationId, () => {
  const state = loadSessionState(stateDir, conversationId)
  writeFileSync(join(stateDir, 'writer-ready'), '')
  const deadline = Date.now() + 3_000
  while (!existsSync(join(stateDir, 'hook-peeked'))) {
    if (Date.now() > deadline) throw new Error('hook did not reach peek')
    Bun.sleepSync(10)
  }
  // Hold a stale snapshot while the other process enters PreInvocation.
  Bun.sleepSync(300)
  state.stalledCount += 1
  state.backoffUntilMs = 123456
  saveSessionState(stateDir, state)
})
