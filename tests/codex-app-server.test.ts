import { test, expect, beforeEach, afterEach } from 'bun:test'
import { connectCodexAppServer, type CodexAppServer } from '../codex-app-server'
import { startFakeCodexAppServer, waitFor, type FakeCodexAppServer } from './fake-codex-app-server'

const FAKE_PORT = 19911
let fake: FakeCodexAppServer
let codex: CodexAppServer

beforeEach(() => {
  fake = startFakeCodexAppServer(FAKE_PORT)
  codex = connectCodexAppServer(fake.url, { log: () => {} })
})

afterEach(() => {
  codex.stop()
  fake.stop()
})

const methods = () => fake.requests.map((request) => request.method)

test('starts a thread and returns its id', async () => {
  const threadId = await codex.startThread({ cwd: '/workspace', model: 'some-model' })

  expect(typeof threadId).toBe('string')
  expect(fake.requests[0]).toEqual({
    method: 'thread/start',
    params: { approvalPolicy: 'never', cwd: '/workspace', model: 'some-model' },
  })
})

test('resumes a thread and starts a turn carrying the text', async () => {
  fake.autoCompleteTurns = false

  await codex.startTurn('thread-1', 'hello')

  expect(fake.requests).toEqual([
    { method: 'thread/resume', params: { threadId: 'thread-1', approvalPolicy: 'never' } },
    { method: 'turn/start', params: { threadId: 'thread-1', input: [{ type: 'text', text: 'hello' }] } },
  ])
})

test('a thread it just started is not resumed again', async () => {
  fake.autoCompleteTurns = false
  const threadId = await codex.startThread({ cwd: '/workspace' })

  await codex.startTurn(threadId, 'first turn')

  expect(methods()).toEqual(['thread/start', 'turn/start'])
})

test('reports a thread that cannot be resumed with the server message', async () => {
  fake.missingThreads.add('gone')

  await expect(codex.startTurn('gone', 'hello')).rejects.toThrow('no rollout found for thread id gone')
  expect(methods()).toEqual(['thread/resume'])
})

test('reports a refused turn and releases the thread it resumed for it', async () => {
  fake.rejectNextTurn = 'turn refused'

  await expect(codex.startTurn('thread-2', 'hello')).rejects.toThrow('turn refused')
  await waitFor(() => methods().includes('thread/unsubscribe'))
  expect(methods()).toEqual(['thread/resume', 'turn/start', 'thread/unsubscribe'])
})

test('releases the thread when the turn completes', async () => {
  fake.autoCompleteTurns = false
  await codex.startTurn('thread-3', 'hello')
  expect(methods()).not.toContain('thread/unsubscribe')

  fake.completeTurn('thread-3')

  await waitFor(() => methods().includes('thread/unsubscribe'))
  expect(fake.requests.at(-1)).toEqual({ method: 'thread/unsubscribe', params: { threadId: 'thread-3' } })
})

test('releases a thread whose turn never reports completion', async () => {
  fake.autoCompleteTurns = false
  const impatient = connectCodexAppServer(fake.url, { maxTurnMs: 80, log: () => {} })

  await impatient.startTurn('thread-stuck', 'hello')
  expect(methods()).not.toContain('thread/unsubscribe')

  await waitFor(() => methods().includes('thread/unsubscribe'))
  expect(fake.requests.at(-1)).toEqual({ method: 'thread/unsubscribe', params: { threadId: 'thread-stuck' } })
  impatient.stop()
})

test('more input for a thread with a turn in flight goes in without another resume', async () => {
  fake.autoCompleteTurns = false
  await codex.startTurn('thread-4', 'first')

  await codex.startTurn('thread-4', 'second')

  expect(methods()).toEqual(['thread/resume', 'turn/start', 'turn/start'])
})

test('turns on two threads run at the same time', async () => {
  fake.autoCompleteTurns = false

  await Promise.all([codex.startTurn('thread-a', 'a'), codex.startTurn('thread-b', 'b')])
  fake.completeTurn('thread-b')

  await waitFor(() => methods().includes('thread/unsubscribe'))
  expect(fake.requests.at(-1)).toEqual({ method: 'thread/unsubscribe', params: { threadId: 'thread-b' } })
})

test('reconnects after the connection drops', async () => {
  await codex.startTurn('thread-5', 'before')
  fake.dropConnections()
  await Bun.sleep(50)

  await codex.startTurn('thread-5', 'after')

  expect(methods().filter((method) => method === 'turn/start')).toHaveLength(2)
})

test('says so when the app-server is not reachable', async () => {
  const unreachable = connectCodexAppServer('ws://127.0.0.1:19912', { log: () => {} })

  await expect(unreachable.startTurn('thread-6', 'hello')).rejects.toThrow('cannot reach the Codex app-server')
  unreachable.stop()
})

test('opening a ws+unix address leaves the current directory where it was', async () => {
  const { openWebSocket } = await import('../codex-app-server')
  const before = process.cwd()

  const socket = openWebSocket('ws+unix://C:/no/such/switchboard-test.sock')

  expect(process.cwd()).toBe(before)
  socket.onerror = () => {}
  socket.close()
})

test('lists every loaded thread across pages, and null when the server cannot be asked', async () => {
  fake.loadedThreads = ['thread-1', 'thread-2', 'thread-3']

  expect(await codex.loadedThreadIds()).toEqual(['thread-1', 'thread-2', 'thread-3'])
  expect(fake.requests).toEqual([
    { method: 'thread/loaded/list', params: {} },
    { method: 'thread/loaded/list', params: { cursor: '2' } },
  ])

  fake.stop()
  codex.stop()
  expect(await codex.loadedThreadIds()).toBeNull()
})

test('a loaded-thread list that never ends is given up on', async () => {
  fake.loadedListNeverEnds = true

  expect(await codex.loadedThreadIds()).toBeNull()
  expect(fake.requests).toHaveLength(100)
})
