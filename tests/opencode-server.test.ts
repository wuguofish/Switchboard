/**
 * The OpenCode 2.x service client: what it asks of the service, and that
 * every failure becomes an OpencodeServiceError whose message is safe to log.
 */
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { connectOpencodeService, OpencodeServiceError } from '../opencode-server'
import { startFakeOpencodeServer, type FakeOpencodeServer } from './fake-opencode-server'

const FAKE_PORT = 19941
const OTHER_FAKE_PORT = 19942
const NOBODY_PORT = 19943

let fake: FakeOpencodeServer
let serviceFile: string

beforeEach(() => {
  fake = startFakeOpencodeServer(FAKE_PORT)
  serviceFile = join(mkdtempSync(join(tmpdir(), 'sb-opencode-service-')), 'service.json')
  fake.writeServiceFile(serviceFile)
})

afterEach(() => {
  fake.stop()
})

/** The failure `attempt` ends in; it must be safe to log. */
async function failureOf(attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt()
  } catch (err) {
    expect(err).toBeInstanceOf(OpencodeServiceError)
    const message = (err as Error).message
    expect(message).not.toContain(fake.password)
    expect(message).not.toContain(Buffer.from(`opencode:${fake.password}`).toString('base64'))
    return message
  }
  throw new Error('expected a failure')
}

test('a title comes from data.title, asked with the service password', async () => {
  fake.titles.set('ses-named', 'Reviewer')
  const service = connectOpencodeService(serviceFile)

  expect(await service.sessionTitle('ses-named')).toBe('Reviewer')
  expect(fake.lookups).toEqual(['ses-named'])
  expect(fake.unauthorized).toBe(0)
})

test('a session without a title field has no title', async () => {
  fake.titles.set('ses-new', null)

  expect(await connectOpencodeService(serviceFile).sessionTitle('ses-new')).toBeNull()
})

test('a turn is queued with the text and delivery "queue"', async () => {
  fake.titles.set('ses-woken', null)

  await connectOpencodeService(serviceFile).queueTurn('ses-woken', 'hello')

  expect(fake.prompts).toEqual([{ sessionId: 'ses-woken', text: 'hello', delivery: 'queue' }])
})

test('service.json is read on every request, so a new port and password are followed', async () => {
  const service = connectOpencodeService(serviceFile)
  fake.titles.set('ses-moved', null)
  await service.queueTurn('ses-moved', 'before')

  const moved = startFakeOpencodeServer(OTHER_FAKE_PORT)
  try {
    moved.password = 'a-new-password'
    moved.titles.set('ses-moved', null)
    moved.writeServiceFile(serviceFile)
    await service.queueTurn('ses-moved', 'after')

    expect(fake.prompts.map((prompt) => prompt.text)).toEqual(['before'])
    expect(moved.prompts.map((prompt) => prompt.text)).toEqual(['after'])
    expect(moved.unauthorized).toBe(0)
  } finally {
    moved.stop()
  }
})

test('a missing service file', async () => {
  const service = connectOpencodeService(join(tmpdir(), 'sb-no-such-dir', 'service.json'))
  expect(await failureOf(() => service.queueTurn('ses', 'x'))).toMatch(/cannot read .*service\.json \(ENOENT\)/)
})

test('a service file that is not JSON', async () => {
  writeFileSync(serviceFile, `{"password": "${fake.password}", oops`)
  expect(await failureOf(() => connectOpencodeService(serviceFile).sessionTitle('ses'))).toMatch(/is not JSON$/)
})

test('a service file without a password', async () => {
  fake.writeServiceFile(serviceFile, { password: undefined })
  expect(await failureOf(() => connectOpencodeService(serviceFile).sessionTitle('ses'))).toMatch(/lacks url or password$/)
})

test('a service file whose url is not http', async () => {
  fake.writeServiceFile(serviceFile, { url: 'not a url' })
  expect(await failureOf(() => connectOpencodeService(serviceFile).sessionTitle('ses'))).toMatch(/has no valid http url$/)
})

test('credentials in the url are not logged', async () => {
  fake.writeServiceFile(serviceFile, { url: `http://opencode:${fake.password}@127.0.0.1:${NOBODY_PORT}` })
  expect(await failureOf(() => connectOpencodeService(serviceFile).sessionTitle('ses')))
    .toMatch(new RegExp(`^cannot reach http://127\\.0\\.0\\.1:${NOBODY_PORT} \\(\\w+\\)`))
})

test('a service that is not running', async () => {
  fake.writeServiceFile(serviceFile, { url: `http://127.0.0.1:${NOBODY_PORT}` })
  expect(await failureOf(() => connectOpencodeService(serviceFile).queueTurn('ses', 'x')))
    .toMatch(/^cannot reach http:\/\/127\.0\.0\.1:\d+ \(\w+\); is the OpenCode service running\?$/)
})

test('a service that does not answer in time', async () => {
  fake.delayMs = 300
  const service = connectOpencodeService(serviceFile, { titleMs: 50 })
  expect(await failureOf(() => service.sessionTitle('ses'))).toMatch(/did not answer within 50 ms$/)
})

test('a wrong password', async () => {
  fake.writeServiceFile(serviceFile, { password: 'stale-password' })
  const message = await failureOf(() => connectOpencodeService(serviceFile).queueTurn('ses', 'x'))
  expect(message).toMatch(/refused the password in .*service\.json \(401\)$/)
  expect(message).not.toContain('stale-password')
})

test('a session the service does not know', async () => {
  expect(await failureOf(() => connectOpencodeService(serviceFile).queueTurn('ses-gone', 'x')))
    .toBe(`${fake.url} has no session ses-gone (404 SessionNotFoundError)`)
})

test('a turn the service refuses', async () => {
  fake.titles.set('ses-busy', null)
  fake.promptStatus = 500
  expect(await failureOf(() => connectOpencodeService(serviceFile).queueTurn('ses-busy', 'x')))
    .toBe(`${fake.url} answered 500 FakeRefusal`)
})
