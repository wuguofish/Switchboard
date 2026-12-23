/**
 * Which local process is on the other end of a loopback TCP connection.
 *
 * The daemon only ever talks to processes of the same user on the same
 * machine, and both platforms expose enough to identify them. Linux:
 * /proc/net/tcp lists every socket with its addresses and inode, and
 * /proc/<pid>/fd links back to `socket:[inode]`. Windows has no /proc, so
 * `netstat -ano` is asked instead, which names the owning pid directly and
 * skips the inode hop. Either way the answer counts only when it is one of
 * the candidate pids, so a connection from anything else stays unbound.
 *
 * A connection is named by both addresses and both ports. The client port
 * alone is not enough: the system hands the same local port to connections
 * that go to different destinations, so another process can hold a socket
 * with that port number at the same moment. When the tables do not point at
 * exactly one owner, the answer is null and the connection stays unbound.
 */
import { readdirSync, readFileSync, readlinkSync } from 'fs'
import { join } from 'path'

const PROC_NET_TABLES = ['/proc/net/tcp', '/proc/net/tcp6']
const TCP_ESTABLISHED = '01'
const IPV4_MAPPED_PREFIX = '::ffff:'

/** One end of a TCP connection. */
export interface Endpoint {
  address: string
  port: number
}

/** The two ends of a connection, seen from the client. */
export interface Connection {
  client: Endpoint
  server: Endpoint
}

/** Lower case, without brackets or zone, and IPv4-mapped IPv6 as plain IPv4. */
export function normalizeAddress(address: string): string {
  let text = address.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  return text.startsWith(IPV4_MAPPED_PREFIX) && text.includes('.') ? text.slice(IPV4_MAPPED_PREFIX.length) : text
}

/** `/proc/net/tcp` writes each 32-bit word of an address in host byte order. */
function ipv4FromProcWord(word: string): string {
  return [6, 4, 2, 0].map((at) => parseInt(word.slice(at, at + 2), 16)).join('.')
}

/**
 * An endpoint column of /proc/net/tcp or tcp6 (`0100007F:B2A3`). IPv4 and
 * IPv4-mapped addresses come back dotted; any other IPv6 address keeps its
 * hex form, which never equals a normalized address and so never matches.
 */
export function parseProcEndpoint(column: string): Endpoint | null {
  const match = /^([0-9A-Fa-f]{8}|[0-9A-Fa-f]{32}):([0-9A-Fa-f]{4})$/.exec(column)
  if (!match) return null
  const [, hex, portHex] = match
  const port = parseInt(portHex, 16)
  if (hex.length === 8) return { address: ipv4FromProcWord(hex), port }
  // ::ffff:a.b.c.d — the ffff word reads FFFF0000 in host byte order.
  const mapped = /^0{16}FFFF0000([0-9A-F]{8})$/.exec(hex.toUpperCase())
  return { address: mapped ? ipv4FromProcWord(mapped[1]) : hex.toLowerCase(), port }
}

function sameEndpoint(a: Endpoint, b: Endpoint): boolean {
  return a.port === b.port && normalizeAddress(a.address) === normalizeAddress(b.address)
}

/**
 * Inode of the established client socket of `connection`. Null when it is
 * not listed, or when the tables list more than one such socket.
 */
export function socketInodeForConnection(connection: Connection, tables = PROC_NET_TABLES): string | null {
  const inodes = new Set<string>()
  for (const table of tables) {
    let text: string
    try {
      text = readFileSync(table, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 10 || cols[3] !== TCP_ESTABLISHED) continue
      const local = parseProcEndpoint(cols[1])
      const remote = parseProcEndpoint(cols[2])
      if (!local || !remote) continue
      if (!sameEndpoint(local, connection.client) || !sameEndpoint(remote, connection.server)) continue
      // A socket nobody holds any more is listed with inode 0.
      if (/^[1-9]\d*$/.test(cols[9])) inodes.add(cols[9])
    }
  }
  return inodes.size === 1 ? [...inodes][0] : null
}

/** Whether `pid` holds a file descriptor for the socket `target` (`socket:[inode]`). */
function holdsSocket(pid: number, target: string, procRoot: string): boolean {
  const fdDir = `${procRoot}/${pid}/fd`
  let fds: string[]
  try {
    fds = readdirSync(fdDir)
  } catch {
    return false
  }
  return fds.some((fd) => {
    try {
      return readlinkSync(`${fdDir}/${fd}`) === target
    } catch {
      // fd closed between readdir and readlink
      return false
    }
  })
}

/**
 * The candidate pid holding a file descriptor for that socket inode. Null
 * when none does, or when more than one does: a socket shared between
 * candidates does not say which of them is speaking.
 */
export function pidOwningSocket(inode: string, candidatePids: number[], procRoot = '/proc'): number | null {
  const target = `socket:[${inode}]`
  const holders = [...new Set(candidatePids)].filter((pid) => holdsSocket(pid, target, procRoot))
  return holders.length === 1 ? holders[0] : null
}

/** Full path to netstat: a service runs with its own PATH, not the user's. */
function netstatPath(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'netstat.exe')
}

/** An address column of `netstat -ano` (`127.0.0.1:61706`, `[::1]:61800`). */
function parseNetstatEndpoint(column: string): Endpoint | null {
  const colon = column.lastIndexOf(':')
  const port = Number(column.slice(colon + 1))
  if (colon <= 0 || !Number.isInteger(port)) return null
  return { address: column.slice(0, colon), port }
}

/**
 * The pid `netstat -ano` lists for the client end of `connection`. Only the
 * protocol, the two addresses and the pid column are read: the table header
 * and the connection state are localised, the column order is not. A closing
 * connection is listed against pid 0 and owns nothing. Null when no row
 * matches, or when the matching rows name more than one pid.
 */
export function parseNetstatOwner(text: string, connection: Connection): number | null {
  const pids = new Set<number>()
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5 || cols[0] !== 'TCP') continue
    const local = parseNetstatEndpoint(cols[1])
    const remote = parseNetstatEndpoint(cols[2])
    if (!local || !remote) continue
    if (!sameEndpoint(local, connection.client) || !sameEndpoint(remote, connection.server)) continue
    const pid = Number(cols[4])
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return pids.size === 1 ? [...pids][0] : null
}

function windowsPidForConnection(connection: Connection): number | null {
  const proc = Bun.spawnSync([netstatPath(), '-ano'], { stdout: 'pipe', stderr: 'ignore' })
  if (!proc.success) return null
  return parseNetstatOwner(proc.stdout.toString(), connection)
}

/** Owner pid of the client end of `connection`, when it is one of the candidates. */
export function peerPidForConnection(connection: Connection, candidatePids: number[]): number | null {
  if (process.platform === 'win32') {
    const pid = windowsPidForConnection(connection)
    return pid !== null && candidatePids.includes(pid) ? pid : null
  }
  const inode = socketInodeForConnection(connection)
  return inode ? pidOwningSocket(inode, candidatePids) : null
}
