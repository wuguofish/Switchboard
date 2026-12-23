import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { normalizeAddress, parseNetstatOwner, parseProcEndpoint, peerPidForConnection, pidOwningSocket, socketInodeForConnection, type Connection } from '../peer-pid'

const onLinux = process.platform !== 'win32'

function loopback(clientPort: number, serverPort: number): Connection {
  return { client: { address: '127.0.0.1', port: clientPort }, server: { address: '127.0.0.1', port: serverPort } }
}

async function withLoopbackConnection<T>(fn: (connection: Connection) => T | Promise<T>): Promise<T> {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  return new Promise<T>((resolve, reject) => {
    Bun.connect({
      hostname: '127.0.0.1',
      port: listener.port,
      socket: {
        data() {},
        async open(socket) {
          try {
            resolve(await fn(loopback(socket.localPort, listener.port)))
          } catch (err) {
            reject(err)
          } finally {
            socket.end()
            listener.stop()
          }
        },
        connectError(_socket, err) { reject(err) },
      },
    })
  })
}

describe('peer pid lookup', () => {
  test('resolves this process as the owner of its own loopback connection', async () => {
    await withLoopbackConnection((connection) => {
      expect(peerPidForConnection(connection, [process.pid])).toBe(process.pid)
    })
  })

  test('returns null when the owner is not among the candidates', async () => {
    await withLoopbackConnection((connection) => {
      expect(peerPidForConnection(connection, [999_999])).toBeNull()
    })
  })

  test('returns null when the connection goes to another server port', async () => {
    await withLoopbackConnection(({ client, server }) => {
      const elsewhere = { ...server, port: server.port === 1 ? 2 : 1 }
      expect(peerPidForConnection({ client, server: elsewhere }, [process.pid])).toBeNull()
    })
  })

  test('returns null for a port nobody holds', () => {
    expect(peerPidForConnection(loopback(1, 9876), [process.pid])).toBeNull()
  })
})

describe.if(onLinux)('socket inode lookup (linux)', () => {
  test('finds the inode of a live connection and the pid holding it', async () => {
    await withLoopbackConnection((connection) => {
      const inode = socketInodeForConnection(connection)
      expect(inode).not.toBeNull()
      expect(pidOwningSocket(inode!, [999_999, process.pid])).toBe(process.pid)
    })
  })

  test('returns null for a port nobody holds', () => {
    expect(socketInodeForConnection(loopback(1, 9876))).toBeNull()
  })
})

// A fake /proc: symlinks need no privilege on Linux, where this lookup runs.
describe.if(onLinux)('socket holders in a /proc tree', () => {
  function procTree(fdsByPid: Record<number, string[]>): string {
    const root = mkdtempSync(join(tmpdir(), 'sb-procfs-'))
    for (const [pid, targets] of Object.entries(fdsByPid)) {
      mkdirSync(join(root, pid, 'fd'), { recursive: true })
      targets.forEach((target, fd) => symlinkSync(target, join(root, pid, 'fd', String(fd))))
    }
    return root
  }

  test('one candidate holding the socket through several descriptors is the owner', () => {
    const root = procTree({ 100: ['socket:[7]', 'socket:[7]'], 200: ['socket:[8]'] })
    expect(pidOwningSocket('7', [100, 200], root)).toBe(100)
  })

  test('a socket held by two candidates has no single owner', () => {
    const root = procTree({ 100: ['socket:[7]'], 200: ['socket:[7]'] })
    expect(pidOwningSocket('7', [100, 200], root)).toBeNull()
  })
})

describe('address forms', () => {
  test('normalizeAddress drops brackets and zones and unwraps IPv4-mapped IPv6', () => {
    expect(normalizeAddress('127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeAddress('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeAddress('[::FFFF:127.0.0.1]')).toBe('127.0.0.1')
    expect(normalizeAddress('[fe80::1%12]')).toBe('fe80::1')
  })

  test('parseProcEndpoint reads IPv4 and IPv4-mapped columns as dotted addresses', () => {
    expect(parseProcEndpoint('0100007F:2694')).toEqual({ address: '127.0.0.1', port: 9876 })
    expect(parseProcEndpoint('0000000000000000FFFF00000100007F:B2A3')).toEqual({ address: '127.0.0.1', port: 45731 })
    expect(parseProcEndpoint('not-an-endpoint')).toBeNull()
  })
})

// /proc/net/tcp rows: sl, local, remote, state, queues, timer, retransmit, uid, timeout, inode.
const PROC_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode'
const procRow = (local: string, remote: string, state: string, inode: string) =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1`

function procTable(...rows: string[]): string {
  const table = join(mkdtempSync(join(tmpdir(), 'sb-proc-')), 'tcp')
  writeFileSync(table, [PROC_HEADER, ...rows, ''].join('\n'))
  return table
}

// 127.0.0.1:45731 -> 127.0.0.1:9876, the connection being looked for.
const DAEMON_CONNECTION = loopback(45731, 9876)
const OWN_ROW = procRow('0100007F:B2A3', '0100007F:2694', '01', '222222')

describe('socket inode lookup in a /proc/net/tcp table', () => {
  test('passes a socket with the same local port that goes to another host', () => {
    const table = procTable(procRow('0A00020F:B2A3', '68120A22:01BB', '01', '111111'), OWN_ROW)
    expect(socketInodeForConnection(DAEMON_CONNECTION, [table])).toBe('222222')
  })

  test('passes a socket with the same two ports on other addresses', () => {
    // 192.0.2.1:45731 -> 192.0.2.2:9876
    const table = procTable(procRow('010200C0:B2A3', '020200C0:2694', '01', '111111'), OWN_ROW)
    expect(socketInodeForConnection(DAEMON_CONNECTION, [table])).toBe('222222')
  })

  test('passes a released socket listed with inode 0 ahead of the live one', () => {
    const table = procTable(procRow('0100007F:B2A3', '0100007F:2694', '01', '0'), OWN_ROW)
    expect(socketInodeForConnection(DAEMON_CONNECTION, [table])).toBe('222222')
  })

  test('passes a socket that is not established', () => {
    const table = procTable(procRow('0100007F:B2A3', '0100007F:2694', '06', '111111'), OWN_ROW)
    expect(socketInodeForConnection(DAEMON_CONNECTION, [table])).toBe('222222')
  })

  test('finds a client socket listed in the IPv6 table as IPv4-mapped', () => {
    const mapped = (port: string) => `0000000000000000FFFF00000100007F:${port}`
    const table = procTable(procRow(mapped('B2A3'), mapped('2694'), '01', '333333'))
    expect(socketInodeForConnection(DAEMON_CONNECTION, [table])).toBe('333333')
  })

  test('returns null when two sockets claim the same connection', () => {
    const table = procTable(procRow('0100007F:B2A3', '0100007F:2694', '01', '111111'), OWN_ROW)
    expect(socketInodeForConnection(DAEMON_CONNECTION, [table])).toBeNull()
  })

  test('returns null when no socket with that local port goes to the daemon', () => {
    const table = procTable(OWN_ROW)
    expect(socketInodeForConnection(loopback(45731, 9877), [table])).toBeNull()
  })
})

// Real `netstat -ano` output: the header is localised, the columns are not.
const NETSTAT_SAMPLE = [
  '',
  '使用中連線',
  '',
  '  協定   本機位址               外部位址               狀態            PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1520',
  '  TCP    127.0.0.1:52372        127.0.0.1:3456         TIME_WAIT       0',
  '  TCP    192.168.1.20:61706     104.18.32.47:443       ESTABLISHED     40001',
  '  TCP    192.0.2.1:61706        192.0.2.2:9876         ESTABLISHED     40002',
  '  TCP    127.0.0.1:61706        127.0.0.1:9876         ESTABLISHED     37584',
  '  TCP    [::]:445               [::]:0                 LISTENING       4',
  '  TCP    [::ffff:127.0.0.1]:61800  [::ffff:127.0.0.1]:9876  ESTABLISHED  27052',
  '',
].join('\n')

describe('netstat parsing', () => {
  test('reads the pid of the loopback connection to the daemon', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, loopback(61706, 9876))).toBe(37584)
  })

  test('passes sockets that share the ports on other addresses', () => {
    const elsewhere = { client: { address: '192.0.2.1', port: 61706 }, server: { address: '192.0.2.2', port: 9876 } }
    expect(parseNetstatOwner(NETSTAT_SAMPLE, elsewhere)).toBe(40002)
  })

  test('reads an IPv4-mapped IPv6 row as the same loopback connection', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, loopback(61800, 9876))).toBe(27052)
  })

  test('skips a closing connection, which is listed against pid 0', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, loopback(52372, 3456))).toBeNull()
  })

  test('does not take the daemon end of a connection for the client end', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, loopback(9876, 61706))).toBeNull()
  })

  test('returns null when two pids are listed for the same connection', () => {
    const doubled = NETSTAT_SAMPLE + '  TCP    127.0.0.1:61706        127.0.0.1:9876         ESTABLISHED     50000\n'
    expect(parseNetstatOwner(doubled, loopback(61706, 9876))).toBeNull()
  })

  test('returns null for a port that is not listed', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, loopback(1, 9876))).toBeNull()
  })
})
