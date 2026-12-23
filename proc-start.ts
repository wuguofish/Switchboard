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

/** Field 22 of a /proc/<pid>/stat line. The command name (field 2) may hold spaces and parentheses. */
export function parseProcStatStartTime(stat: string): string | null {
  const afterCommand = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)
  // afterCommand[0] is field 3 (state), so field 22 is at index 19.
  const startTime = afterCommand[19]
  return startTime !== undefined && /^\d+$/.test(startTime) ? startTime : null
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

let kernel32: { symbols: Kernel32; ptr: (view: BigUint64Array) => unknown } | null | undefined

function loadKernel32(): typeof kernel32 {
  if (kernel32 !== undefined) return kernel32
  try {
    const { dlopen, ptr } = require('bun:ffi')
    const lib = dlopen('kernel32.dll', {
      OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' },
      GetProcessTimes: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
      CloseHandle: { args: ['ptr'], returns: 'i32' },
    })
    kernel32 = { symbols: lib.symbols as Kernel32, ptr }
  } catch (err) {
    process.stderr.write(`switchboard: process start times unavailable: ${err instanceof Error ? err.message : err}\n`)
    kernel32 = null
  }
  return kernel32
}

function windowsProcessStart(pid: number): string | null {
  const lib = loadKernel32()
  if (!lib) return null
  const handle = lib.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (!handle) return null
  try {
    const creation = new BigUint64Array(1)
    const exit = new BigUint64Array(1)
    const kernel = new BigUint64Array(1)
    const user = new BigUint64Array(1)
    const ok = lib.symbols.GetProcessTimes(handle, lib.ptr(creation), lib.ptr(exit), lib.ptr(kernel), lib.ptr(user))
    return ok ? creation[0].toString() : null
  } finally {
    lib.symbols.CloseHandle(handle)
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
