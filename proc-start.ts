/**
 * When a process started, in the form Claude Code writes as `procStart` in
 * its sessions directory. A pid alone does not identify a process: after a
 * reboot or a pid wrap, a record left behind by a dead session can point at
 * whatever process holds that pid now. The pid together with its start time
 * does identify it.
 *
 * Linux: field 22 of /proc/<pid>/stat (clock ticks since boot).
 * Windows: the process creation time as a FILETIME, in decimal.
 */
import { readFileSync } from 'fs'

/** States of a process that has exited and only waits to be reaped. */
const EXITED_STATES = new Set(['Z', 'X', 'x'])

/**
 * Field 22 of a /proc/<pid>/stat line; null for a process that has exited.
 * The command name (field 2) may hold spaces and parentheses, so the fields
 * are counted from the last closing parenthesis.
 */
export function parseProcStatStartTime(stat: string): string | null {
  const commandEnd = stat.lastIndexOf(')')
  if (commandEnd === -1) return null
  const afterCommand = stat.slice(commandEnd + 1).trim().split(/\s+/)
  // afterCommand[0] is field 3 (state), so field 22 is at index 19.
  const [state] = afterCommand
  const startTime = afterCommand[19]
  if (EXITED_STATES.has(state) || startTime === undefined || !/^\d+$/.test(startTime)) return null
  return startTime
}

function linuxProcessStart(pid: number, procRoot = '/proc'): string | null {
  try {
    return parseProcStatStartTime(readFileSync(`${procRoot}/${pid}/stat`, 'utf8'))
  } catch {
    return null
  }
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

type Kernel32 = {
  OpenProcess: (access: number, inherit: number, pid: number) => unknown
  GetProcessTimes: (handle: unknown, creation: unknown, exit: unknown, kernel: unknown, user: unknown) => number
  CloseHandle: (handle: unknown) => number
}

let kernel32: Kernel32 | null | undefined

function loadKernel32(): typeof kernel32 {
  if (kernel32 !== undefined) return kernel32
  try {
    const { dlopen } = require('bun:ffi')
    const lib = dlopen('kernel32.dll', {
      OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' },
      GetProcessTimes: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
      CloseHandle: { args: ['ptr'], returns: 'i32' },
    })
    kernel32 = lib.symbols as Kernel32
  } catch (err) {
    process.stderr.write(`switchboard: process start times unavailable: ${err instanceof Error ? err.message : err}\n`)
    kernel32 = null
  }
  return kernel32
}

/** When the last read failure was logged, so a broken lookup does not flood the log. */
let lastFailureLoggedAt = 0
const FAILURE_LOG_INTERVAL_MS = 60_000

function logReadFailure(err: unknown): void {
  if (Date.now() - lastFailureLoggedAt < FAILURE_LOG_INTERVAL_MS) return
  lastFailureLoggedAt = Date.now()
  process.stderr.write(`switchboard: reading a process start time failed: ${err instanceof Error ? err.message : err}\n`)
}

function windowsProcessStart(pid: number): string | null {
  const lib = loadKernel32()
  if (!lib) return null
  try {
    const handle = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle) return null
    try {
      // The four FILETIME outputs. The arrays are passed as they are, so
      // they stay alive for the whole call.
      const creation = new BigUint64Array(1)
      const exit = new BigUint64Array(1)
      const kernel = new BigUint64Array(1)
      const user = new BigUint64Array(1)
      return lib.GetProcessTimes(handle, creation, exit, kernel, user) ? creation[0].toString() : null
    } finally {
      lib.CloseHandle(handle)
    }
  } catch (err) {
    logReadFailure(err)
    return null
  }
}

/** Whether this platform can report process start times at all. */
export function canReadProcessStart(platform = process.platform): boolean {
  return platform === 'linux' || platform === 'win32'
}

/** The start time of a running process; null when it is gone or cannot be read. */
export function processStart(pid: number): string | null {
  if (process.platform === 'linux') return linuxProcessStart(pid)
  if (process.platform === 'win32') return windowsProcessStart(pid)
  return null
}
