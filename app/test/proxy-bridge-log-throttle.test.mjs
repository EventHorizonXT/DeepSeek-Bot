// Proxy bridge 502 log throttling: repeated identical 502 errors (e.g. play.googleapis.com:443
// ENOTFOUND every 5s) are throttled with exponential backoff and suppressed counts while
// preserving every HTTP/CONNECT 502 response and logging distinct targets immediately.
import assert from 'node:assert/strict'
import { createConnection, createServer } from 'node:net'
import { test } from 'node:test'
import { createProxyBridge } from '../src/proxy-bridge.mjs'

async function getClosedPort() {
  const srv = createServer()
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise(resolve => srv.close(resolve))
  return port
}

function connectThroughBridge(bridgePort, authHeader, authority) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: bridgePort })
    let buf = ''
    socket.once('connect', () => {
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\n`
        + `Host: ${authority}\r\n`
        + `Proxy-Authorization: ${authHeader}\r\n`
        + '\r\n',
      )
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const end = buf.indexOf('\r\n\r\n')
      if (end !== -1) {
        const statusLine = buf.slice(0, buf.indexOf('\r\n'))
        socket.destroy()
        resolve(statusLine)
      }
    })
    socket.once('error', reject)
  })
}

test('createProxyBridge throttles identical 502 warnings with exponential backoff and suppressed counts', async () => {
  const portA = await getClosedPort()
  const portB = await getClosedPort()
  const warnings = []
  let nowMs = 1_000_000

  const bridge = await createProxyBridge({
    getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
    allowLoopbackTargets: true,
    timeoutMs: 2_000,
    badGatewayLogWindowMs: 60_000,
    now: () => nowMs,
    log: { warn: msg => warnings.push(String(msg)) },
  })
  const parsed = new URL(bridge.proxyUrl)
  const auth = `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')}`

  try {
    // 10 rapid CONNECT failures to portA within 25s -> all return 502, only 1 warning logged.
    for (let i = 0; i < 10; i += 1) {
      const status = await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`)
      assert.match(status, /^HTTP\/1\.1 502\b/)
      nowMs += 2_500
    }
    assert.equal(warnings.length, 1, `expected 1 warning in first 60s window, got ${JSON.stringify(warnings)}`)
    assert.match(warnings[0], new RegExp(`CONNECT 127\\.0\\.0\\.1:${String(portA)}`))
    assert.doesNotMatch(warnings[0], /suppressed/)

    // A failure on a distinct target portB logs immediately without waiting on portA's cooldown.
    const statusB = await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portB)}`)
    assert.match(statusB, /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 2, 'distinct target must log immediately')
    assert.match(warnings[1], new RegExp(`CONNECT 127\\.0\\.0\\.1:${String(portB)}`))

    // Advance past portA's initial 60s window -> logs with suppressed count (9) and backs off to 120s.
    nowMs = 1_060_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 3)
    assert.match(warnings[2], /\(suppressed 9 similar warnings\)$/)

    // Inside the 120s backoff window (at +90s) -> suppressed.
    nowMs = 1_150_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 3)

    // Past the 120s window (at +120s) -> logs with (suppressed 1 similar warnings) and backs off to 240s.
    nowMs = 1_180_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 4)
    assert.match(warnings[3], /\(suppressed 1 similar warnings\)$/)

    // Inside the 240s backoff (at +180s) -> suppressed; past 240s -> logs and caps backoff at 300s (not 480s).
    nowMs = 1_360_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 4)

    nowMs = 1_420_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 5)
    assert.match(warnings[4], /\(suppressed 1 similar warnings\)$/)

    // Backoff must cap at 300s (not 480s): firing at +300s logs again.
    nowMs = 1_720_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 6)
    assert.doesNotMatch(warnings[5], /suppressed/)

    // After a long quiet period (>= 600s), backoff resets to the initial 60s window.
    nowMs = 2_400_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 7)
    nowMs = 2_460_000
    assert.match(await connectThroughBridge(bridge.port, auth, `127.0.0.1:${String(portA)}`), /^HTTP\/1\.1 502\b/)
    assert.equal(warnings.length, 8, 'long quiet period must reset backoff back to 60s')
  } finally {
    await bridge.close()
  }
})
