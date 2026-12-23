import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { isPlaceholderName, isProcessAlive, isRecordProbablyRunning, isRecordVerifiedRunning, readSessionNames, readSessionRecords, sessionNameFor } from '../session-names'
import { canReadProcessStart, parseProcStatStartTime, processStart } from '../proc-start'

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sb-names-'))
  writeFileSync(join(dir, '1.json'), JSON.stringify({ pid: 1, sessionId: 'aaaaaaaa-1111', name: 'LINE總機-關東煮阿宇' }))
  writeFileSync(join(dir, '2.json'), JSON.stringify({ pid: 2, sessionId: 'bbbbbbbb-2222', name: 'bbbbbbbb' }))
  writeFileSync(join(dir, '3.json'), JSON.stringify({ pid: 3, sessionId: 'cccccccc-3333' }))
  writeFileSync(join(dir, '4.json'), 'not json')
  writeFileSync(join(dir, '5.key'), JSON.stringify({ peerToken: 'x' }))
  return dir
}

describe('isPlaceholderName', () => {
  test('empty, missing and the 8-character id prefix are placeholders', () => {
    expect(isPlaceholderName(undefined, 'abcdefgh-1')).toBe(true)
    expect(isPlaceholderName('', 'abcdefgh-1')).toBe(true)
    expect(isPlaceholderName('abcdefgh', 'abcdefgh-1')).toBe(true)
  })
  test('anything else is a real name', () => {
    expect(isPlaceholderName('RCTX阿宇', 'abcdefgh-1')).toBe(false)
  })
})

describe('readSessionNames', () => {
  test('maps session id to real names only, ignoring placeholders and junk', () => {
    expect([...readSessionNames(fixtureDir()).entries()]).toEqual([['aaaaaaaa-1111', 'LINE總機-關東煮阿宇']])
  })
  test('missing directory yields an empty map', () => {
    expect(readSessionNames('/nonexistent/sessions').size).toBe(0)
  })
})

describe('readSessionRecords', () => {
  test('keeps every process, with null name for placeholders', () => {
    expect(readSessionRecords(fixtureDir()).map((r) => [r.pid, r.name]).sort((x, y) => (x[0] as number) - (y[0] as number))).toEqual([
      [1, 'LINE總機-關東煮阿宇'], [2, null], [3, null],
    ])
  })
})

describe('isProcessAlive', () => {
  test('this process is alive; an absurd pid is not', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(999_999)).toBe(false)
  })
})

describe('readSessionRecords procStart', () => {
  test('carries the recorded start time, null when the record has none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-names-'))
    writeFileSync(join(dir, '7.json'), JSON.stringify({ pid: 7, sessionId: 'dddddddd-7777', procStart: '5828' }))
    writeFileSync(join(dir, '8.json'), JSON.stringify({ pid: 8, sessionId: 'eeeeeeee-8888' }))
    expect(readSessionRecords(dir).map((r) => [r.pid, r.procStart]).sort()).toEqual([[7, '5828'], [8, null]])
  })
})

describe('parseProcStatStartTime', () => {
  test('reads field 22 even when the command name holds spaces and parentheses', () => {
    const stat = '8721 (cl (au) de) S 8700 8721 8700 34816 8721 4194304 1 2 3 4 5 6 7 8 20 0 12 0 5828 1000000 2000 18446744073709551615'
    expect(parseProcStatStartTime(stat)).toBe('5828')
  })
  test('returns null for a line that is too short or has no command name', () => {
    expect(parseProcStatStartTime('1 (x) S 0')).toBeNull()
    expect(parseProcStatStartTime('8721 claude S 8700 8721 8700 34816 8721 4194304 1 2 3 4 5 6 7 8 20 0 12 0 5828 1000000 2000 1')).toBeNull()
  })
  test('returns null for a process that has exited and waits to be reaped', () => {
    const zombie = '8721 (claude) Z 8700 8721 8700 34816 8721 4194304 1 2 3 4 5 6 7 8 20 0 12 0 5828 0 0 1'
    expect(parseProcStatStartTime(zombie)).toBeNull()
  })
})

describe.if(canReadProcessStart())('processStart', () => {
  test('reports a start time for this process and none for an absurd pid', () => {
    expect(processStart(process.pid)).toMatch(/^\d+$/)
    expect(processStart(999_999)).toBeNull()
  })
})

describe('isRecordVerifiedRunning', () => {
  const startOf = (pid: number) => (pid === 8721 ? '5828' : null)

  test('a record whose start time matches the running process is that process', () => {
    expect(isRecordVerifiedRunning({ pid: 8721, procStart: '5828' }, startOf)).toBe(true)
  })
  test('a record left by an earlier process with the same pid is not', () => {
    expect(isRecordVerifiedRunning({ pid: 8721, procStart: '4100' }, startOf)).toBe(false)
  })
  test('a record whose process is gone, or whose start time cannot be read, is not', () => {
    expect(isRecordVerifiedRunning({ pid: 30571, procStart: '74422' }, startOf)).toBe(false)
  })
  test('a record without a start time proves nothing, even for a live pid', () => {
    expect(isRecordVerifiedRunning({ pid: 8721, procStart: null }, startOf)).toBe(false)
    expect(isRecordVerifiedRunning({ pid: process.pid, procStart: null })).toBe(false)
  })
})

describe('isRecordProbablyRunning', () => {
  const startOf = (pid: number) => (pid === 8721 ? '5828' : null)

  test('goes by the start time when the record has one and it can be read', () => {
    expect(isRecordProbablyRunning({ pid: 8721, procStart: '5828' }, startOf, true)).toBe(true)
    expect(isRecordProbablyRunning({ pid: 8721, procStart: '4100' }, startOf, true)).toBe(false)
    expect(isRecordProbablyRunning({ pid: 30571, procStart: '74422' }, startOf, true)).toBe(false)
  })
  test('without a recorded start time, or where none can be read, the pid decides', () => {
    expect(isRecordProbablyRunning({ pid: process.pid, procStart: null }, startOf, true)).toBe(true)
    expect(isRecordProbablyRunning({ pid: process.pid, procStart: '1' }, startOf, false)).toBe(true)
    expect(isRecordProbablyRunning({ pid: 999_999, procStart: null }, startOf, true)).toBe(false)
  })
})

describe('sessionNameFor', () => {
  test('returns the name or null', () => {
    const dir = fixtureDir()
    expect(sessionNameFor('aaaaaaaa-1111', dir)).toBe('LINE總機-關東煮阿宇')
    expect(sessionNameFor('bbbbbbbb-2222', dir)).toBeNull()
    expect(sessionNameFor('nope', dir)).toBeNull()
  })
})
