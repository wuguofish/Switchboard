import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseNetstatOwner, peerPidForConnection, pidOwningSocket, socketInodeForConnection } from '../peer-pid'

const onLinux = process.platform !== 'win32'

async function withLoopbackConnection<T>(fn: (localPort: number, serverPort: number) => T | Promise<T>): Promise<T> {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  return new Promise<T>((resolve, reject) => {
    Bun.connect({
      hostname: '127.0.0.1',
      port: listener.port,
      socket: {
        data() {},
        async open(socket) {
          try {
            resolve(await fn(socket.localPort, listener.port))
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
    await withLoopbackConnection((port, serverPort) => {
      expect(peerPidForConnection(port, serverPort, [process.pid])).toBe(process.pid)
    })
  })

  test('returns null when the owner is not among the candidates', async () => {
    await withLoopbackConnection((port, serverPort) => {
      expect(peerPidForConnection(port, serverPort, [999_999])).toBeNull()
    })
  })

  test('returns null when the connection goes to another server port', async () => {
    await withLoopbackConnection((port, serverPort) => {
      expect(peerPidForConnection(port, serverPort === 1 ? 2 : 1, [process.pid])).toBeNull()
    })
  })

  test('returns null for a port nobody holds', () => {
    expect(peerPidForConnection(1, 9876, [process.pid])).toBeNull()
  })
})

describe.if(onLinux)('socket inode lookup (linux)', () => {
  test('finds the inode of a live connection and the pid holding it', async () => {
    await withLoopbackConnection((port, serverPort) => {
      const inode = socketInodeForConnection(port, serverPort)
      expect(inode).not.toBeNull()
      expect(pidOwningSocket(inode!, [999_999, process.pid])).toBe(process.pid)
    })
  })

  test('returns null for a port nobody holds', () => {
    expect(socketInodeForConnection(1, 9876)).toBeNull()
  })
})

// /proc/net/tcp rows: sl, local, remote, state, queues, timer, retransmit, uid, timeout, inode.
// Two sockets share local port 0xB2A3 (45731): one goes out to another host,
// the other is the loopback connection to the daemon on 0x2694 (9876).
const PROC_NET_TCP_SAMPLE = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0A00020F:B2A3 68120A22:01BB 01 00000000:00000000 02:00000A1B 00000000  1000        0 111111 2 0000000000000000 20 4 30 10 -1',
  '   1: 0100007F:B2A3 0100007F:2694 01 00000000:00000000 00:00000000 00000000  1000        0 222222 1 0000000000000000 20 4 30 10 -1',
  '',
].join('\n')

describe('socket inode lookup in a /proc/net/tcp table', () => {
  const table = join(mkdtempSync(join(tmpdir(), 'sb-proc-')), 'tcp')
  writeFileSync(table, PROC_NET_TCP_SAMPLE)

  test('picks the socket that goes to the daemon when another socket shares the local port', () => {
    expect(socketInodeForConnection(45731, 9876, [table])).toBe('222222')
  })

  test('returns null when no socket with that local port goes to the daemon', () => {
    expect(socketInodeForConnection(45731, 9877, [table])).toBeNull()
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
  '  TCP    127.0.0.1:61706        127.0.0.1:9876         ESTABLISHED     37584',
  '  TCP    [::]:445               [::]:0                 LISTENING       4',
  '  TCP    [::1]:61800            [::1]:9876             ESTABLISHED     27052',
  '',
].join('\n')

describe('netstat parsing', () => {
  test('reads the pid of the connection to the daemon, past another socket sharing the local port', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, 61706, 9876)).toBe(37584)
  })

  test('takes the port after the last colon, so IPv6 rows work too', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, 61800, 9876)).toBe(27052)
  })

  test('skips a closing connection, which is listed against pid 0', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, 52372, 3456)).toBeNull()
  })

  test('does not take the daemon end of a connection for the client end', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, 9876, 61706)).toBeNull()
  })

  test('returns null for a port that is not listed', () => {
    expect(parseNetstatOwner(NETSTAT_SAMPLE, 1, 9876)).toBeNull()
  })
})
