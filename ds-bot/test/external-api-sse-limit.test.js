// Active SSE connection lease tests for the external API gateway: every SSE
// transport (/v1/runs/:id/events, /v1/events/stream, streaming POST message
// endpoints, OpenAI-compatible streaming) shares one lease manager per server,
// over-limit requests fail as clean JSON 429s before SSE headers, and leases
// follow the real connection lifecycle — never the stop-producing cleanup —
// so finished, disconnected, zombie, and shutdown paths all free their slot.
//
// Transport fidelity note: behavior tests run against a REAL node:http server
// so socket close/finish events, keep-alive reuse, and abrupt client TCP
// teardown behave exactly as in production instead of a hand-waved mock.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { createOpenAiHandler } from '../src/host/api/openai.js'
import { createApiRoutes, sendError } from '../src/host/api/routes.js'
import { createSseLeaseManager, DEFAULT_MAX_SSE_CONNECTIONS, MAX_SSE_CONNECTIONS_LIMIT } from '../src/host/api/sse-leases.js'

async function waitUntil(predicate, { timeoutMs = 5_000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return true
}

// A raw SSE connection handle: the request stays open until the test ends it,
// exactly like a long-lived streaming API client.
function connectSse(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      resolve({ req, res, output: () => text })
    })
    req.on('error', () => {})
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function readResponse(res) {
  return new Promise((resolve) => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve(text))
  })
}

// Miniature gateway wiring mirroring api/index.js: auth, then the route
// handler inside the same try/catch that renders errors as JSON through
// sendError — so a thrown lease rejection becomes the real wire envelope.
function sseHarness(t, { maxSseConnections = 2 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-limit-'))
  const rt = {
    home,
    ctx: {},
    state: { bots: { b1: { id: 'b1', name: 'Chief' } }, rooms: {}, revision: 1 },
    botOf: id => ({ id }),
    refresh: async () => {},
  }
  const auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const created = auth.createToken({ name: 'SseLimit', scopes: ['read', 'message'], targetScope: 'all_public' })

  const run = { runId: 'run_live', target: { kind: 'bot', id: 'b1', name: 'Chief' }, status: 'running', output: { text: '' } }
  let listener = null
  let replay = []
  const runs = {
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: (_id, cb, { lastEventId } = {}) => {
      let start = 0
      if (typeof lastEventId === 'string' && lastEventId !== '') {
        const found = replay.findIndex(item => item.id === lastEventId)
        if (found >= 0) start = found + 1
      }
      for (let i = start; i < replay.length; i += 1) cb(replay[i])
      listener = cb
      return () => { listener = null }
    },
  }

  const sseLeases = createSseLeaseManager({ maxSseConnections })
  const sseClients = new Set()
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  const openai = createOpenAiHandler({
    auth,
    runs,
    sseClients,
    sseLeases,
    service: { sendToBot: async () => ({ run }) },
  })

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const check = await auth.authenticate(req)
        if (!check.ok) {
          sendError(res, check)
          return
        }
        if (await routes.handleV1(req, res, url, check.token, {})) return
        if (await openai.handleOpenAi(req, res, url, check.token, {})) return
        sendError(res, { status: 404, code: 'api/not-found', message: 'not found' })
      } catch (error) {
        if (!res.headersSent) sendError(res, error)
        else if (!res.writableEnded) res.end()
      }
    })()
  })

  const started = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    sseClients.clear()
    sseLeases.drain()
    // Open SSE streams would otherwise keep server.close() pending forever.
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  return {
    rt,
    auth,
    run,
    token: created.token,
    created,
    sseLeases,
    sseClients,
    runs,
    emitRun: entry => listener?.(entry),
    setReplay: events => { replay = events },
    port: async () => {
      await started
      return server.address().port
    },
    headers: { authorization: `Bearer ${created.token}`, host: 'localhost' },
  }
}

test('lease manager validates its bound, counts idempotently, evicts, and drains', () => {
  assert.equal(DEFAULT_MAX_SSE_CONNECTIONS, 64)
  assert.equal(createSseLeaseManager().limit, 64)
  assert.equal(createSseLeaseManager({}).limit, 64)
  assert.equal(createSseLeaseManager({ maxSseConnections: undefined }).limit, 64)
  for (const bad of [0, -1, 1.5, '2', Number.NaN, MAX_SSE_CONNECTIONS_LIMIT + 1]) {
    assert.throws(() => createSseLeaseManager({ maxSseConnections: bad }), TypeError, `maxSseConnections=${String(bad)}`)
  }
  const manager = createSseLeaseManager({ maxSseConnections: 2 })
  const first = manager.acquire()
  const second = manager.acquire()
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(manager.activeCount(), 2)
  const denied = manager.acquire()
  assert.equal(denied.ok, false)
  assert.equal(denied.status, 429)
  assert.equal(denied.code, 'api/sse-connection-limit')
  assert.equal(denied.details.limit, 2)
  assert.equal(denied.details.active, 2)
  assert.ok(denied.details.retryAfterMs > 0)

  first.lease.release()
  first.lease.release()
  assert.equal(manager.activeCount(), 1, 'double release must not underflow the count')
  const third = manager.acquire()
  assert.equal(third.ok, true, 'a released slot is immediately reusable')
  manager.evict(second.lease)
  assert.equal(manager.activeCount(), 1)
  manager.drain()
  assert.equal(manager.activeCount(), 0)
  third.lease.release()
  assert.equal(manager.activeCount(), 0, 'post-drain release of a dead lease stays idempotent')
})

test('lease binding follows finish, close, and socket close exactly once', () => {
  const manager = createSseLeaseManager({ maxSseConnections: 1 })
  const finished = manager.acquire().lease
  const resFinish = new EventEmitter()
  resFinish.socket = new EventEmitter()
  finished.bind(resFinish)
  resFinish.emit('finish')
  assert.equal(manager.activeCount(), 0, 'finish releases the lease even without close')

  const closed = manager.acquire().lease
  const resClose = new EventEmitter()
  resClose.socket = new EventEmitter()
  closed.bind(resClose)
  resClose.emit('close')
  assert.equal(manager.activeCount(), 0, 'response close releases the lease')

  const socked = manager.acquire().lease
  const resSocket = new EventEmitter()
  const socket = new EventEmitter()
  resSocket.socket = socket
  socked.bind(resSocket)
  socket.emit('close')
  assert.equal(manager.activeCount(), 0, 'socket close releases the lease')

  const alreadyDead = manager.acquire().lease
  alreadyDead.bind({ writableEnded: true })
  assert.equal(manager.activeCount(), 0, 'binding an already-finished response releases immediately')

  const detached = manager.acquire().lease
  const resLive = new EventEmitter()
  detached.bind(resLive)
  detached.release()
  assert.equal(resLive.listenerCount('finish'), 0, 'manual release detaches lifecycle listeners')
  assert.equal(resLive.listenerCount('close'), 0)
})

test('GET SSE transports fill to the cap, reject the next with a clean JSON 429, and reuse closed slots', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()

  // Both GET SSE transports count into the one shared cap.
  const heldEvents = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const heldRun = await connectSse(port, '/v1/runs/run_live/events', { headers: h.headers })
  assert.equal(heldEvents.res.statusCode, 200)
  assert.equal(heldRun.res.statusCode, 200)
  assert.match(String(heldEvents.res.headers['content-type']), /text\/event-stream/)
  assert.equal(h.sseLeases.activeCount(), 2)

  // One probe per SSE GET transport: both must fail identically, before any
  // SSE headers — the response is the ordinary JSON error envelope.
  for (const path of ['/v1/events/stream', '/v1/runs/run_live/events']) {
    const probe = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, headers: h.headers }, resolve)
      req.on('error', reject)
      req.end()
    })
    assert.equal(probe.statusCode, 429, `${path} must reject over-limit SSE with 429`)
    assert.doesNotMatch(String(probe.headers['content-type']), /text\/event-stream/, 'no SSE content type on rejection')
    assert.equal(probe.headers['retry-after'], '1')
    const body = JSON.parse(await readResponse(probe))
    assert.equal(body.error.code, 'api/sse-connection-limit')
    assert.equal(body.error.details.limit, 2)
    assert.equal(body.error.details.active, 2)
  }
  assert.equal(h.sseLeases.activeCount(), 2, 'rejected probes never consume a lease')

  // An abrupt client disconnect frees exactly one slot, immediately reusable.
  heldEvents.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'client disconnect releases the lease')
  const replacement = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  assert.equal(replacement.res.statusCode, 200, 'a new SSE connection succeeds once a slot frees')
  assert.equal(h.sseLeases.activeCount(), 2)

  replacement.req.destroy()
  heldRun.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('already-finished run replay to a terminal Last-Event-ID closes gracefully and releases its lease', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  h.run.status = 'completed'
  h.setReplay([
    { id: 'rev_1', event: 'delta', data: { text: 'first' } },
    { id: 'rev_2', event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'done' } } },
  ])

  // Fill the other slot so the release is observable against the cap.
  const holder = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  assert.equal(holder.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 1)

  // Cursor AT the terminal frame: nothing can ever follow, so the stream must
  // end gracefully instead of hanging on keepalives — and free its lease.
  const terminal = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/runs/run_live/events',
      headers: { ...h.headers, 'last-event-id': 'rev_2' },
    }, resolve)
    req.on('error', reject)
    req.end()
  })
  assert.equal(terminal.statusCode, 200)
  assert.match(String(terminal.headers['content-type']), /text\/event-stream/)
  const text = await readResponse(terminal)
  assert.equal(text.includes('run.completed'), false, 'no frame follows the terminal cursor')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'terminal replay frees its lease after finish')

  // Cursor BEFORE the terminal frame: the replay includes it and the stream
  // ends right behind the terminal frame, again releasing the lease.
  const beforeTerminal = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/runs/run_live/events',
      headers: { ...h.headers, 'last-event-id': 'rev_1' },
    }, resolve)
    req.on('error', reject)
    req.end()
  })
  assert.equal(beforeTerminal.statusCode, 200)
  const tail = await readResponse(beforeTerminal)
  assert.equal(tail.includes('run.completed'), true, 'the terminal frame is replayed for an earlier cursor')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true)

  // The freed slots are reusable while the first stream is still held.
  const reuse = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  assert.equal(reuse.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)
  holder.req.destroy()
  reuse.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('OpenAI streaming shares the same cap, releases on normal completion and on abrupt disconnect', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  const payload = JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  const postHeaders = { ...h.headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
  const openaiPath = '/compat/openai/v1/chat/completions'

  // 1. One OpenAI stream plus one REST SSE stream already saturate the shared cap.
  const restHeld = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const oaiHeld = await connectSse(port, openaiPath, { method: 'POST', headers: postHeaders, body: payload })
  assert.equal(oaiHeld.res.statusCode, 200)
  assert.match(String(oaiHeld.res.headers['content-type']), /text\/event-stream/)
  assert.equal(h.sseLeases.activeCount(), 2, 'both transports count into one shared cap')

  const probe = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: openaiPath, method: 'POST', headers: postHeaders }, resolve)
    req.on('error', reject)
    req.end(payload)
  })
  assert.equal(probe.statusCode, 429, 'over-limit OpenAI streaming is rejected before SSE headers')
  assert.doesNotMatch(String(probe.headers['content-type']), /text\/event-stream/)
  assert.equal(JSON.parse(await readResponse(probe)).error.code, 'api/sse-connection-limit')

  // 2. Normal completion: run.completed ends the stream and finish releases the lease.
  h.emitRun({ event: 'delta', data: { text: 'partial' } })
  h.emitRun({ event: 'run.completed', data: { runId: 'run_live', status: 'completed', output: { text: 'done' } } })
  assert.equal(await waitUntil(() => oaiHeld.output().includes('[DONE]')), true, 'completion writes the [DONE] frame')
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'normal completion releases the lease')

  // 3. Abrupt client disconnect mid-run releases the replacement lease too.
  const replacement = await connectSse(port, openaiPath, { method: 'POST', headers: postHeaders, body: payload })
  assert.equal(replacement.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)
  replacement.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 1), true, 'abrupt OpenAI disconnect frees its lease')
  restHeld.req.destroy()
  assert.equal(await waitUntil(() => h.sseLeases.activeCount() === 0), true)
})

test('streaming POST /v1/bots/:id/messages rejects over-limit before launching work and releases on failure', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-post-limit-'))
  const rt = { home, ctx: {}, state: { bots: {}, rooms: {}, revision: 1 }, botOf: id => ({ id }) }
  const auth = createApiAuth(rt)
  const sseLeases = createSseLeaseManager({ maxSseConnections: 1 })
  const sseClients = new Set()
  let launches = 0
  const run = { runId: 'run_post', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  const runs = {
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: () => () => {},
  }
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  const principal = { keyId: 'tok', hasScope: () => true, assertBotAccess: () => ({ ok: true }), canAccessBot: () => true }
  routes.service.sendToBot = async () => {
    launches += 1
    return { run }
  }
  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Hold the single slot with a manual lease, as if another stream were live.
  const held = sseLeases.acquire().lease
  const body = JSON.stringify({ text: 'go', stream: true })
  const makeReq = () => {
    const req = new EventEmitter()
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    req[Symbol.asyncIterator] = async function* () { yield Buffer.from(body) }
    return req
  }
  const makeRes = () => Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write() {},
    end() { this.writableEnded = true },
    destroy() { this.destroyed = true },
  })

  for (const path of ['/v1/bots/b1/messages', '/v1/groups/g1/messages']) {
    await assert.rejects(
      routes.handleV1(makeReq(), makeRes(), new URL(`http://localhost${path}`), { ...principal, assertRoomAccess: () => ({ ok: true }), canAccessRoom: () => true }, {}),
      error => error.status === 429 && error.code === 'api/sse-connection-limit',
    )
  }
  assert.equal(launches, 0, 'over-limit streaming POST must never launch a run')

  // A launch failure after the lease was taken releases it exactly once.
  held.release()
  assert.equal(sseLeases.activeCount(), 0)
  routes.service.sendToBot = async () => {
    launches += 1
    throw Object.assign(new Error('kaput'), { status: 502, code: 'bot/turn-failed' })
  }
  await assert.rejects(
    routes.handleV1(makeReq(), makeRes(), new URL('http://localhost/v1/bots/b1/messages'), principal, {}),
    error => error.status === 502,
  )
  assert.equal(launches, 1)
  assert.equal(sseLeases.activeCount(), 0, 'a failed launch must not leak the pre-acquired lease')
})

test('zombie stalled sockets free their lease exactly at the destroy-grace eviction', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-zombie-'))
  const rt = { home, ctx: {}, state: { revision: 1 }, botOf: id => ({ id }) }
  const auth = createApiAuth(rt)
  const created = auth.createToken({ name: 'Zombie', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const sseLeases = createSseLeaseManager({ maxSseConnections: 1 })
  const sseClients = new Set()
  const run = { runId: 'run_z', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  const runs = {
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: () => () => {},
  }
  const routes = createApiRoutes(rt, { auth, runs, sseClients, sseLeases })
  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // The zombie shape: end() is swallowed and the socket NEVER emits finish or
  // close — exactly a frozen half-open client connection.
  const req = new EventEmitter()
  req.method = 'GET'
  req.headers = {}
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write() {},
    end() { this.writableEnded = true },
    destroy() { this.destroyed = true },
  })
  await routes.handleV1(req, res, new URL('http://localhost/v1/events/stream'), checked.token, {})
  assert.equal(sseLeases.activeCount(), 1)
  assert.equal(sseClients.size, 1)

  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  auth.revokeToken(created.meta.keyId)
  assert.equal(res.writableEnded, true, 'revoke end()s the stream synchronously')
  assert.equal(res.destroyed, false, 'the socket still gets its grace window')
  // The lease survives production stop but not socket teardown: still held
  // while the zombie connection itself is technically alive.
  assert.equal(sseLeases.activeCount(), 1, 'stop-producing does not free the connection lease')
  assert.equal(sseClients.size, 0, 'production teardown already removed the client')

  t.mock.timers.tick(1_499)
  assert.equal(res.destroyed, false)
  assert.equal(sseLeases.activeCount(), 1, 'the zombie still occupies its slot during the grace window')
  t.mock.timers.tick(1)
  assert.equal(res.destroyed, true, 'the stalled socket is destroyed after the grace window')
  assert.equal(sseLeases.activeCount(), 0, 'eviction frees the lease even without any close event')

  const reuse = sseLeases.acquire()
  assert.equal(reuse.ok, true, 'the evicted slot is immediately reusable')
  reuse.lease.release()
})

test('server shutdown closes active streams and leaves the lease count at zero', async t => {
  const h = sseHarness(t, { maxSseConnections: 2 })
  const port = await h.port()
  const first = await connectSse(port, '/v1/events/stream', { headers: h.headers })
  const second = await connectSse(port, '/v1/runs/run_live/events', { headers: h.headers })
  assert.equal(first.res.statusCode, 200)
  assert.equal(second.res.statusCode, 200)
  assert.equal(h.sseLeases.activeCount(), 2)

  // Mirror api/index.js stopServerLocked: close every client, then drain the
  // lease generation — sockets die with the server close that follows.
  for (const client of Array.from(h.sseClients)) client.close()
  h.sseClients.clear()
  h.sseLeases.drain()
  assert.equal(h.sseLeases.activeCount(), 0, 'shutdown leaves no active leases')
  assert.equal(await waitUntil(() => first.output().includes('server_shutdown') || first.res.destroyed || first.res.readableEnded), true,
    'clients observe the shutdown frame or the teardown')
  first.req.destroy()
  second.req.destroy()
})
