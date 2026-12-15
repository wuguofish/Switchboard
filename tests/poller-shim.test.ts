import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

test.skipIf(process.platform !== 'win32')('Claude shims replace a legacy PID, and only the current token can wake Claude', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'shim-transfer-'))
  const waiting: ((response: Response) => void)[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => new Promise<Response>(resolve => waiting.push(resolve)),
  })
  const launch = () => Bun.spawn([
    'powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    // Intercept any attempted termination without endangering the test runner.
    "function Stop-Process { [IO.File]::WriteAllText((Join-Path $env:SWITCHBOARD_POLLER_STATE_DIR 'signal'), 'unexpected') }; & ./poller-shim.ps1; exit $LASTEXITCODE",
  ], {
    cwd: join(import.meta.dir, '..'),
    env: { ...process.env, SWITCHBOARD_URL: server.url.origin, SWITCHBOARD_POLLER_STATE_DIR: stateDir },
    stdin: new Response(JSON.stringify({ session_id: 'transfer' })),
    stdout: 'pipe', stderr: 'pipe',
  })
  const waitForRequests = async (count: number) => {
    const deadline = Date.now() + 7_000
    while (waiting.length < count && Date.now() < deadline) await Bun.sleep(25)
    expect(waiting.length).toBe(count)
  }
  writeFileSync(join(stateDir, 'switchboard-shim-transfer.lock'), String(process.pid))
  const first = launch()
  const children = [first]
  try {
    await waitForRequests(1)
    const second = launch()
    children.push(second)
    await waitForRequests(2)
    expect(existsSync(join(stateDir, 'signal'))).toBe(false)
    waiting[0]!(Response.json({ status: 'unread', message: 'wake' }))
    expect(await first.exited).toBe(0)
    expect(await new Response(first.stdout).text()).toBe('')
    expect(await new Response(first.stderr).text()).toBe('')
    expect(second.exitCode).toBeNull()
    waiting[1]!(Response.json({ status: 'unread', message: 'wake' }))
    expect(await second.exited).toBe(2)
    expect((await new Response(second.stdout).text()).trim()).toBe('wake')
  } finally {
    for (const resolve of waiting) resolve(Response.json({ status: 'no-session' }))
    server.stop(true)
    for (const child of children) if (child.exitCode === null) child.kill()
    await Promise.all(children.map(child => child.exited))
    rmSync(stateDir, { recursive: true, force: true })
  }
}, 20_000)
