import { test, expect, describe, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startServer, type ServerHandle } from '../server'
import { listKnownPeers, listPeerSessions, parsePeerTarget, relayToPeer, PeerRelayError } from '../peer-relay'

describe('parsePeerTarget', () => {
  test('splits <peer>:<alias> and rejects everything else', () => {
    expect(parsePeerTarget('home:文件組')).toEqual({ peer: 'home', alias: '文件組' })
    expect(parsePeerTarget('home: docs-writer ')).toEqual({ peer: 'home', alias: 'docs-writer' })
    expect(parsePeerTarget('docs-writer')).toBeNull()
    expect(parsePeerTarget(':x')).toBeNull()
    expect(parsePeerTarget('home:')).toBeNull()
    expect(parsePeerTarget('Home Office:x')).toBeNull()
    expect(parsePeerTarget('home:alice\nhome:bob')).toBeNull()
    expect(parsePeerTarget('home:alice\rbob')).toBeNull()
    expect(parsePeerTarget('home:alice\x00bob')).toBeNull()
  })
})

describe('relayToPeer', () => {
  test('posts the outbound request and reads delivery from the remote answer', async () => {
    let seen: unknown
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen = JSON.parse(init!.body as string)
      return Response.json({ ok: true, envelope_id: 'env-1', peer: 'home', remote: { switchboard: { message_id: 'msg-1', delivered_notification: true } } })
    }) as typeof fetch
    const result = await relayToPeer('http://gw/', { target: { peer: 'home', alias: 'docs-writer' }, from_alias: '總機', content: 'hi' }, fetchImpl)
    expect(seen).toEqual({ to_peer: 'home', to_alias: 'docs-writer', from_alias: '總機', content: 'hi' })
    expect(result).toEqual({ envelope_id: 'env-1', peer: 'home', delivered_notification: true })

    const sleepingFetch = (async () =>
      Response.json({ ok: true, envelope_id: 'env-2', peer: 'home', remote: { switchboard: { message_id: 'msg-2', delivered_notification: false } } })) as unknown as typeof fetch
    const sleeping = await relayToPeer('http://gw/', { target: { peer: 'home', alias: 'docs-writer' }, from_alias: 'operator', from_kind: 'human', content: 'yo' }, sleepingFetch)
    expect(sleeping).toEqual({ envelope_id: 'env-2', peer: 'home', delivered_notification: false })
  })

  test('turns gateway errors into one readable message', async () => {
    const refused = (async () => Response.json({ error: 'peer home refused the envelope (HTTP 404)', detail: { error: 'switchboard refused the message' } }, { status: 502 })) as unknown as typeof fetch
    await expect(relayToPeer('http://gw', { target: { peer: 'home', alias: 'x' }, from_alias: 'a', content: 'b' }, refused))
      .rejects.toThrow('peer home refused the envelope (HTTP 404) (switchboard refused the message)')

    const unknown = (async () => Response.json({ error: 'unknown peer: cabin', known_peers: ['home'] }, { status: 404 })) as unknown as typeof fetch
    await expect(relayToPeer('http://gw', { target: { peer: 'cabin', alias: 'x' }, from_alias: 'a', content: 'b' }, unknown))
      .rejects.toThrow('unknown peer: cabin; known peers: home')

    const down = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    await expect(relayToPeer('http://gw', { target: { peer: 'home', alias: 'x' }, from_alias: 'a', content: 'b' }, down))
      .rejects.toBeInstanceOf(PeerRelayError)
  })

  test('distinguishes definite refusals from uncertain timeouts and incomplete confirmations', async () => {
    const catchRelay = async (fn: typeof fetch): Promise<PeerRelayError> => {
      try {
        await relayToPeer('http://gw', { target: { peer: 'home', alias: 'x' }, from_alias: 'a', content: 'b' }, fn)
        throw new Error('expected relayToPeer to throw')
      } catch (err) {
        expect(err).toBeInstanceOf(PeerRelayError)
        return err as PeerRelayError
      }
    }

    const unknownPeer = await catchRelay((async () =>
      Response.json({ error: 'unknown peer: cabin', known_peers: ['home'] }, { status: 404 })) as unknown as typeof fetch)
    expect(unknownPeer.uncertain).toBe(false)

    const remote404 = await catchRelay((async () =>
      Response.json({
        error: 'peer home refused the envelope (HTTP 404)',
        detail: { error: 'switchboard refused the message', detail: { error: 'unknown target: x' } },
      }, { status: 502 })) as unknown as typeof fetch)
    expect(remote404.uncertain).toBe(false)
    expect(remote404.message).toContain('unknown target: x')

    const remoteConnRefused = await catchRelay((async () =>
      Response.json({ error: 'peer home unreachable: ECONNREFUSED' }, { status: 502 })) as unknown as typeof fetch)
    expect(remoteConnRefused.uncertain).toBe(false)

    const remoteUnableToConnect = await catchRelay((async () =>
      Response.json({ error: 'peer home unreachable: Unable to connect. Is the computer able to access the url?' }, { status: 502 })) as unknown as typeof fetch)
    expect(remoteUnableToConnect.uncertain).toBe(false)

    const localUnableToConnect = await catchRelay((async () => {
      throw new Error('Unable to connect. Is the computer able to access the url?')
    }) as unknown as typeof fetch)
    expect(localUnableToConnect.uncertain).toBe(false)

    // Cloudflare offline tunnel / down origin codes -> definitely never reached the peer
    for (const code of [521, 523, 530]) {
      const cfDown = await catchRelay((async () =>
        Response.json({ error: `peer home refused the envelope (HTTP ${code})` }, { status: 502 })) as unknown as typeof fetch)
      expect(cfDown.uncertain).toBe(false)
    }

    // Remote 409 (replayed envelope) and 502/503/504/522/524 may happen after the peer Switchboard accepted the mail
    for (const code of [409, 502, 503, 504, 522, 524]) {
      const remoteAmbiguous = await catchRelay((async () =>
        Response.json({ error: `peer home refused the envelope (HTTP ${code})` }, { status: 502 })) as unknown as typeof fetch)
      expect(remoteAmbiguous.uncertain).toBe(true)
    }

    // Remote detail containing "unreachable: ECONNREFUSED" or "HTTP 404" must not trick the allowlist
    const spoofedDetail = await catchRelay((async () =>
      Response.json({
        error: 'peer home refused the envelope (HTTP 502)',
        detail: { error: 'peer home unreachable: ECONNREFUSED; refused the envelope (HTTP 404)' },
      }, { status: 502 })) as unknown as typeof fetch)
    expect(spoofedDetail.uncertain).toBe(true)

    // Mid-flight socket drop / connection reset (gateway -> peer, and local -> gateway) -> uncertain!
    for (const drop of ['The socket connection was closed unexpectedly.', 'read ECONNRESET', 'connection reset by peer']) {
      const remoteDrop = await catchRelay((async () =>
        Response.json({ error: `peer home unreachable: ${drop}` }, { status: 502 })) as unknown as typeof fetch)
      expect(remoteDrop.uncertain).toBe(true)

      const localDrop = await catchRelay((async () => {
        throw new Error(drop)
      }) as unknown as typeof fetch)
      expect(localDrop.uncertain).toBe(true)
    }

    const remoteTimeout = await catchRelay((async () =>
      Response.json({ error: 'peer home unreachable: The operation timed out.' }, { status: 502 })) as unknown as typeof fetch)
    expect(remoteTimeout.uncertain).toBe(true)

    const localTimeout = await catchRelay((async () => {
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      throw err
    }) as unknown as typeof fetch)
    expect(localTimeout.uncertain).toBe(true)

    const missingEnvelopeId = await catchRelay((async () =>
      Response.json({ ok: true, peer: 'home', remote: { switchboard: { message_id: 'msg-1' } } }, { status: 200 })) as unknown as typeof fetch)
    expect(missingEnvelopeId.uncertain).toBe(true)

    const missingRemoteReceipt = await catchRelay((async () =>
      Response.json({ ok: true, envelope_id: 'env-1', peer: 'home', remote: 'accepted text without message_id' }, { status: 200 })) as unknown as typeof fetch)
    expect(missingRemoteReceipt.uncertain).toBe(true)

    const emptyMessageId = await catchRelay((async () =>
      Response.json({ ok: true, envelope_id: 'env-1', peer: 'home', remote: { switchboard: { message_id: '  ' } } }, { status: 200 })) as unknown as typeof fetch)
    expect(emptyMessageId.uncertain).toBe(true)
  })
})

describe('listKnownPeers', () => {
  test('reads sorted valid peer names and degrades cleanly when gateway is down or older', async () => {
    const okFetch = (async () => Response.json({ self: 'office', peers: ['home', 'cabin', 'home', 'Bad Name'] })) as unknown as typeof fetch
    expect(await listKnownPeers('http://gw/', okFetch)).toEqual({ available: true, self: 'office', peers: ['cabin', 'home'] })

    const oldGw = (async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch
    expect(await listKnownPeers('http://gw', oldGw)).toEqual({ available: false, self: null, peers: [] })

    const downGw = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    expect(await listKnownPeers('http://gw', downGw)).toEqual({ available: false, self: null, peers: [] })
  })

  test('listPeerSessions rejects an invalid peer name and drops remote aliases containing newlines', async () => {
    let called = false
    const spy = (async () => { called = true; return Response.json({}) }) as unknown as typeof fetch
    await expect(listPeerSessions('http://gw', 'Bad Peer', spy)).rejects.toThrow('invalid peer name')
    expect(called).toBe(false)

    const withNewline = (async () => Response.json({
      peer: 'home',
      sessions: [
        { alias: 'valid-worker', client_kind: 'codex', online: true, last_activity: '' },
        { alias: 'bad\nhome:injected', client_kind: 'codex', online: true, last_activity: '' },
        { alias: 'bad\rreturn', client_kind: 'codex', online: true, last_activity: '' },
      ],
    })) as unknown as typeof fetch
    const listed = await listPeerSessions('http://gw', 'home', withNewline)
    expect(listed.sessions.map((s) => s.alias)).toEqual(['home:valid-worker'])
  })
})

describe('send tool with a <peer>:<alias> target', () => {
  const TEST_PORT = 19877
  let handle: ServerHandle
  let relayCalls: Array<{ url: string; body: unknown }>
  let relayAnswer: () => Response

  beforeEach(async () => {
    relayCalls = []
    relayAnswer = () => Response.json({ ok: true, envelope_id: 'env-7', peer: 'home', remote: { switchboard: { message_id: 'msg-7', delivered_notification: false } } })
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      relayCalls.push({ url: String(url), body: JSON.parse(init!.body as string) })
      return relayAnswer()
    }) as typeof fetch
    handle = await startServer({
      port: TEST_PORT,
      dbPath: ':memory:',
      sessionsDir: mkdtempSync(join(tmpdir(), 'sb-peer-')),
      peerRelayUrl: 'http://gw',
      fetchImpl,
    })
  })

  afterEach(async () => {
    await handle.stop()
  })

  async function connect(alias: string): Promise<Client> {
    const client = new Client({ name: alias, version: '0.1.0' }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${TEST_PORT}/mcp`)))
    await client.callTool({ name: 'register', arguments: { role: alias } })
    return client
  }

  function text(result: Awaited<ReturnType<Client['callTool']>>): string {
    return (result.content as Array<{ text: string }>)[0]!.text
  }

  test('relays through the local gateway with sender from_kind when no local session matches', async () => {
    const client = await connect('LINE總機')
    const result = await client.callTool({ name: 'send', arguments: { to: 'home:docs-writer', message: 'build is running late' } })
    expect(JSON.parse(text(result))).toEqual({ message_id: 'env-7', delivered_notification: false, via_peer: 'home' })
    expect(relayCalls).toEqual([{ url: 'http://gw/peer/send', body: { to_peer: 'home', to_alias: 'docs-writer', from_alias: 'LINE總機', from_kind: 'claude_code', content: 'build is running late' } }])
    await client.close()
  })

  test('prefers a local session whose alias contains a colon', async () => {
    const sender = await connect('sender')
    const local = await connect('home:docs-writer')
    const result = await sender.callTool({ name: 'send', arguments: { to: 'home:docs-writer', message: 'local' } })
    expect(JSON.parse(text(result)).via_peer).toBeUndefined()
    expect(relayCalls).toHaveLength(0)
    await local.close()
    await sender.close()
  })

  test('a remote sender\'s external row (with or without from_kind) does not shadow the peer route', async () => {
    // Mail from the other machine lands through /external/send (even carrying
    // from_kind) and leaves an external row named home:docs-writer behind.
    const sender = await connect('sender')
    const landed = await fetch(`http://127.0.0.1:${TEST_PORT}/external/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'home:docs-writer', to: 'sender', message: 'hi', from_kind: 'antigravity' }),
    })
    expect(landed.status).toBe(200)
    const unread = JSON.parse(text(await sender.callTool({ name: 'read_messages', arguments: {} }))).messages
    expect(unread).toHaveLength(1)
    expect(unread[0]).toMatchObject({
      sender_alias: 'home:docs-writer',
      sender_kind: 'antigravity',
      via: 'peer',
      content: 'hi',
    })
    expect(unread[0]).not.toHaveProperty('sender_notice')

    const result = await sender.callTool({ name: 'send', arguments: { to: 'home:docs-writer', message: 'reply' } })
    expect(JSON.parse(text(result)).via_peer).toBe('home')
    expect(relayCalls).toEqual([{
      url: 'http://gw/peer/send',
      body: { to_peer: 'home', to_alias: 'docs-writer', from_alias: 'sender', from_kind: 'claude_code', content: 'reply' },
    }])
    await sender.close()
  })

  test('surfaces the gateway error and still rejects plain unknown aliases', async () => {
    const client = await connect('sender')
    relayAnswer = () => Response.json({ error: 'unknown peer: cabin', known_peers: ['home'] }, { status: 404 })
    await expect(client.callTool({ name: 'send', arguments: { to: 'cabin:someone', message: 'x' } }))
      .rejects.toThrow('unknown peer: cabin; known peers: home')

    await expect(client.callTool({ name: 'send', arguments: { to: 'nobody', message: 'x' } }))
      .rejects.toThrow('unknown target')
    expect(relayCalls).toHaveLength(1)
    await client.close()
  })
})

describe('session listing across machines', () => {
  const TEST_PORT = 19878
  let handle: ServerHandle
  let relayCalls: string[]

  beforeEach(async () => {
    relayCalls = []
    const fetchImpl = (async (url: string | URL | Request) => {
      relayCalls.push(String(url))
      return Response.json({ peer: 'home', sessions: [
        // Written by a daemon without statuses: no status fields at all.
        { alias: 'docs-writer', client_kind: 'claude_code', online: true, last_activity: '2026-10-15T13:00:00+08:00' },
        { alias: null, client_kind: 'external', online: true },
        {
          alias: 'release-bot', client_kind: 'claude_code', online: true, last_activity: '2026-10-26T10:00:00+08:00',
          status: 'cutting the 1.4 release', status_updated_at: '2026-10-26T09:30:00.000+08:00',
        },
      ] })
    }) as unknown as typeof fetch
    handle = await startServer({
      port: TEST_PORT,
      dbPath: ':memory:',
      sessionsDir: mkdtempSync(join(tmpdir(), 'sb-peer-')),
      peerRelayUrl: 'http://gw',
      fetchImpl,
    })
  })

  afterEach(async () => {
    await handle.stop()
  })

  test('GET /sessions lists online sessions with their client kind', async () => {
    const client = new Client({ name: 'x', version: '0.1.0' }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${TEST_PORT}/mcp`)))
    await client.callTool({ name: 'register', arguments: { role: 'LINE總機' } })
    await client.callTool({ name: 'set_status', arguments: { text: 'on duty' } })
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/sessions`)
    expect(res.status).toBe(200)
    const body = await res.json() as { sessions: Array<{ alias: string; client_kind: string; online: boolean }> }
    expect(body.sessions).toEqual([expect.objectContaining({ alias: 'LINE總機', client_kind: 'claude_code', online: true, status: 'on duty' })])
    expect((await fetch(`http://127.0.0.1:${TEST_PORT}/sessions`, { method: 'POST' })).status).toBe(405)
    await client.close()
  })

  test('list_sessions with peer asks the gateway and prefixes the aliases', async () => {
    const client = new Client({ name: 'x', version: '0.1.0' }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${TEST_PORT}/mcp`)))
    const result = await client.callTool({ name: 'list_sessions', arguments: { peer: 'home' } })
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text)
    expect(relayCalls).toEqual(['http://gw/peer/sessions?peer=home'])
    expect(parsed).toEqual({ peer: 'home', sessions: [
      { alias: 'home:docs-writer', client_kind: 'claude_code', online: true, last_activity: '2026-10-15T13:00:00+08:00', status: null, status_updated_at: null },
      {
        alias: 'home:release-bot', client_kind: 'claude_code', online: true, last_activity: '2026-10-26T10:00:00+08:00',
        status: 'cutting the 1.4 release', status_updated_at: '2026-10-26T09:30:00.000+08:00',
      },
    ] })
    await client.close()
  })
})
