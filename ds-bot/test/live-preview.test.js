import assert from 'node:assert/strict'
import http from 'node:http'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { install as installSideApp } from '../src/host/side-app.js'
import { LIVE_PREVIEW_ROUTE, parseLivePreviewRoute, rewriteProxiedCss, rewriteProxiedHtml, rewriteProxiedJs, validateLoopbackUrl } from '../src/host/live-preview.js'
import { install as installPlugins } from '../src/host/plugins/index.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

function sideAppHarness({ webServer } = {}) {
  const listeners = new Map()
  const effects = []
  const ctx = {
    on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) },
    effect: (execute, label) => { effects.push({ execute, label }) },
    get: name => (name === 'webServer' ? webServer : undefined),
  }
  const rt = {
    ctx,
    teamTools: [],
    live: new Map(),
    chatOwners: new Map([['s1', 'b1']]),
    pastOwners: new Map(),
    groupOwners: new Map([['g1', { roomId: 'r1' }]]),
    taskOwners: new Map([['t1', { botId: 'b1' }]]),
    roomOf: () => undefined,
    roomHasImOrigin: () => false,
    botOf: id => (id === 'b1' ? { id: 'b1', sessionId: 's1', segments: [] } : undefined),
    chatOf: id => (id === 'b1' ? 's1' : undefined),
    cardShown: () => {},
    warn: () => {},
    load: async () => {},
    save: async () => {},
    inData: async () => false,
    real: async p => p,
    realBeyond: async p => p,
    resolveAgent: async id => ({ id, session: { id, header: { cwd: '/tmp' } } }),
    sessionFolder: () => '/tmp',
  }
  installSideApp(rt)
  for (const { execute } of effects) execute()
  return { rt, effects }
}

async function startFixtureServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

async function invokeRoute(handler, { method = 'GET', url, headers = {}, body } = {}) {
  const listeners = new Map()
  const req = {
    method,
    url,
    headers,
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return this
    },
    destroy() {},
  }
  return await new Promise((resolvePromise, reject) => {
    const chunks = []
    let status
    let resHeaders = {}
    const res = {
      writeHead(code, hdrs) { status = code; resHeaders = hdrs ?? {} },
      write(chunk) { if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        resolvePromise({ status, headers: resHeaders, body: Buffer.concat(chunks) })
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
    setImmediate(() => {
      if (body !== undefined) {
        for (const fn of listeners.get('data') ?? []) fn(Buffer.isBuffer(body) ? body : Buffer.from(body))
      }
      for (const fn of listeners.get('end') ?? []) fn()
    })
  })
}

test('validateLoopbackUrl accepts loopback http(s) URLs and rejects remote, credentialed, or self-host URLs', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:4321/app?x=1').href, 'http://127.0.0.1:4321/app?x=1')
  assert.equal(validateLoopbackUrl('http://localhost:3000').href, 'http://localhost:3000/')
  assert.equal(validateLoopbackUrl('http://[::1]:5173/demo').hostname, '[::1]')

  // Non-loopback, cloud metadata, credentials, non-http schemes, and self-host origin all fail closed.
  for (const bad of [
    '',
    'not a url',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://example.com/',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.10:3000/',
    'http://127.0.0.1.evil.test:3000/',
    'http://user:pass@127.0.0.1:3000/',
  ]) {
    assert.throws(() => validateLoopbackUrl(bad, { hostOrigin: 'http://127.0.0.1:14880' }), /localhost|127\.0\.0\.1|http|credentials|valid/i, bad)
  }
  assert.throws(() => validateLoopbackUrl('http://localhost:14880/settings', { hostOrigin: 'http://127.0.0.1:14880' }), /active DS Bot host port/i)
  assert.throws(() => validateLoopbackUrl('http://127.0.0.1:14880/', { hostOrigin: 'http://localhost:14880' }), /active DS Bot host port/i)
})

test('parseLivePreviewRoute separates outer wrapper and inner doc routes and refuses malformed paths', () => {
  const tk = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/${tk}/`), { layer: 'wrapper', ticketId: tk, assetRest: '' })
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/${tk}/sub/page`), { layer: 'wrapper', ticketId: tk, assetRest: 'sub/page' })
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/doc/${tk}/`), { layer: 'doc', ticketId: tk, assetRest: '' })
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/doc/${tk}/api/items`), { layer: 'doc', ticketId: tk, assetRest: 'api/items' })
  for (const bad of ['/api/bot-live-preview', '/api/bot-live-preview/', `/api/bot-live-preview/${tk}`, `/api/bot-live-preview/doc/${tk}`, '/api/bot-canvas/abc/x']) {
    assert.equal(parseLivePreviewRoute(bad), undefined, bad)
  }
})

test('two-layer live preview proxy isolates cookies per ticket, rewrites root-relative assets, blocks off-target redirects, and preserves open_canvas', async (t) => {
  const seenUpstreamCookies = []
  const baseUrl = await startFixtureServer(t, (req, res) => {
    seenUpstreamCookies.push(req.headers.cookie ?? '')
    if (req.url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'preview_sid=secret_preview_cookie; HttpOnly; Path=/',
      })
      res.end('<!doctype html><html><head><title>Demo App</title><link rel="stylesheet" href="/app.css"></head><body><h1>Live Demo</h1><script src="/app.js"></script></body></html>')
      return
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end("import '/@vite/client'; import { App } from '/src/App.js'; export const load = () => import('/chunks/lazy.js');")
      return
    }
    if (req.url === '/app.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      res.end('@import "/tokens.css"; .hero { background: url("/img/hero.png"); }')
      return
    }
    if (req.url === '/icon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' })
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
      return
    }
    if (req.url === '/huge.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('A'.repeat(9 * 1024 * 1024))
      return
    }
    if (req.url === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }))
      return
    }
    if (req.url === '/redirect-outside') {
      res.writeHead(302, { location: 'https://evil.example/phish' })
      res.end()
      return
    }
    if (req.url === '/redirect-local') {
      res.writeHead(302, { location: '/api/state' })
      res.end()
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })

  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
    getOrigin: () => 'http://127.0.0.1:14880',
  }
  const { rt } = sideAppHarness({ webServer })
  assert.ok(routes.has('/api/bot-canvas'), 'existing canvas route stays intact')
  assert.ok(routes.has('/api/bot-live-preview'), 'live-preview route is registered alongside canvas')
  const liveHandler = routes.get('/api/bot-live-preview')

  // Open via endpoint
  const opened = await rt.sideAppEndpoint('live-preview-open', { url: baseUrl, title: 'Demo', appearance: 'dark', viewport: 'tablet', zoom: 200, sessionId: 's1' })
  assert.equal(opened.title, 'Demo')
  assert.equal(opened.appearance, 'dark')
  assert.equal(opened.viewport, 'tablet')
  assert.equal(opened.zoom, 200)
  assert.ok(opened.frameUrl.startsWith(`http://127.0.0.1:14880${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/`))

  // 1. Outer wrapper has script-src 'none' and frames the inner /doc/<ticket>/ route without allow-same-origin.
  const wrapperRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/` })
  assert.equal(wrapperRes.status, 200)
  assert.match(wrapperRes.headers['content-security-policy'], /script-src 'none'/)
  const wrapperHtml = wrapperRes.body.toString('utf8')
  assert.ok(wrapperHtml.includes(`${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/`))
  assert.ok(wrapperHtml.includes('sandbox="allow-scripts allow-forms"'))
  assert.equal(wrapperHtml.includes('allow-same-origin'), false)

  // 2. Inner document proxies upstream HTML, rewrites root-relative href/src, injects bridge script,
  // pins connect-src to own ticket prefix, and never leaks Set-Cookie to browser or forwards browser Cookie upstream.
  const docRes = await invokeRoute(liveHandler, {
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/`,
    headers: { cookie: 'dsb_host_auth=MUST_NEVER_LEAK' },
  })
  assert.equal(docRes.status, 200)
  assert.equal(docRes.headers['set-cookie'], undefined, 'upstream Set-Cookie must never leak to DS Bot host origin')
  const csp = docRes.headers['content-security-policy']
  assert.match(csp, new RegExp(`connect-src http://127\\.0\\.0\\.1:14880${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/ ws://127\\.0\\.0\\.1:\\d+`))
  assert.equal(csp.includes('127.0.0.1:*'), false, 'CSP must never allow wildcard localhost ports')
  assert.equal(csp.includes('localhost:*'), false, 'CSP must never allow wildcard localhost ports')
  assert.equal(csp.includes('img-src') && csp.includes('https:'), false, 'img-src must stay confined to ticket prefix')
  const docHtml = docRes.body.toString('utf8')
  assert.ok(docHtml.includes(`href="${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.css"`))
  assert.ok(docHtml.includes(`src="${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.js"`))
  assert.ok(docHtml.includes('__dsb_live_preview_bridge.js'))
  assert.ok(docHtml.includes('data-appearance="dark"'))
  assert.equal(seenUpstreamCookies[0].includes('dsb_host_auth'), false, 'browser cookies must never leak to preview target')

  // 2b. Proxied JS & CSS rewrite root-relative imports/urls for Vite/Next apps and carry sandbox CSP; SVG carries sandbox CSP.
  const jsRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.js` })
  assert.equal(jsRes.status, 200)
  assert.match(jsRes.headers['content-security-policy'], /^sandbox;/)
  const jsText = jsRes.body.toString('utf8')
  assert.ok(jsText.includes(`import '${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/@vite/client'`))
  assert.ok(jsText.includes(`from '${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/src/App.js'`))
  assert.ok(jsText.includes(`import('${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/chunks/lazy.js')`))

  const cssRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.css` })
  assert.equal(cssRes.status, 200)
  const cssText = cssRes.body.toString('utf8')
  assert.ok(cssText.includes(`@import "${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/tokens.css"`))
  assert.ok(cssText.includes(`url("${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/img/hero.png")`))

  const svgRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/icon.svg` })
  assert.equal(svgRes.status, 200)
  assert.match(svgRes.headers['content-security-policy'], /^sandbox;/)

  // 2c. Oversized HTML > 8 MiB resolves cleanly with 413 instead of hanging after destroy().
  const hugeRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/huge.html` })
  assert.equal(hugeRes.status, 413)

  // 3. Per-ticket cookie jar replays upstream preview_sid on follow-up requests inside same ticket.
  const apiRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/state` })
  assert.equal(apiRes.status, 200)
  assert.equal(JSON.parse(apiRes.body.toString('utf8')).cookie, 'preview_sid=secret_preview_cookie')

  // 4. Bridge JS script is served directly without hitting upstream.
  const bridgeRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/__dsb_live_preview_bridge.js` })
  assert.equal(bridgeRes.status, 200)
  assert.match(bridgeRes.headers['content-type'], /javascript/)
  assert.ok(bridgeRes.body.toString('utf8').includes('__dsbLivePreviewBridge'))

  // 5. Same-origin redirects rewrite onto ticket prefix; off-target redirects are blocked (403).
  const localRedir = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/redirect-local` })
  assert.equal(localRedir.status, 302)
  assert.equal(localRedir.headers.location, `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/state`)

  const badRedir = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/redirect-outside` })
  assert.equal(badRedir.status, 403)

  // 6. Updating and closing tickets work; closed ticket returns 404.
  const updated = await rt.sideAppEndpoint('live-preview-update', { ticketId: opened.ticketId, appearance: 'light', zoom: 150 })
  assert.equal(updated.appearance, 'light')
  assert.equal(updated.zoom, 150)
  await rt.sideAppEndpoint('live-preview-close', { ticketId: opened.ticketId })
  const afterClose = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/` })
  assert.equal(afterClose.status, 404)
})

test('open_live_preview tool emits a versioned descriptor, registers a pending open, and refuses groups/tasks', async (t) => {
  const baseUrl = await startFixtureServer(t, (_req, res) => { res.writeHead(200); res.end('ok') })
  const { rt } = sideAppHarness({ webServer: { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:14880' } })
  const openTool = rt.teamTools.find(entry => entry.name === 'open_live_preview')
  assert.ok(openTool, 'open_live_preview tool is registered')

  // Bot chat succeeds and queues pending open
  const botResult = await openTool.execute({ url: baseUrl, title: 'Harvest', appearance: 'dark', viewport: 'desktop', zoom: 200 }, { agent: { id: 's1' } })
  const descriptor = JSON.parse(botResult.split('\n')[0])
  assert.equal(descriptor.v, 1)
  assert.equal(descriptor.app, 'live-preview')
  assert.equal(descriptor.displayPath, `${baseUrl}/`)
  assert.equal(descriptor.title, 'Harvest')
  assert.equal(descriptor.ticketId, undefined, 'model-facing descriptor does not expose internal ticketId')
  assert.equal(descriptor.appearance, 'dark')
  assert.equal(descriptor.zoom, 200)
  const pending = rt.sideAppOpensView()
  assert.equal(pending.s1?.app, 'live-preview')
  assert.equal(pending.s1?.displayPath, `${baseUrl}/`)

  // Group chat and background tasks are refused cleanly for both open and inspect tools
  const groupMsg = await openTool.execute({ url: baseUrl }, { agent: { id: 'g1' } })
  assert.match(groupMsg, /own chat/i)
  const taskMsg = await openTool.execute({ url: baseUrl }, { agent: { id: 't1' } })
  assert.match(taskMsg, /Background tasks/i)

  const inspectTool = rt.teamTools.find(entry => entry.name === 'inspect_live_preview')
  assert.ok(inspectTool, 'inspect_live_preview tool is registered')
  assert.match(await inspectTool.execute({ action: 'snapshot', url: baseUrl }, { agent: { id: 'g1' } }), /own chat/i)
  assert.match(await inspectTool.execute({ action: 'snapshot', url: baseUrl }, { agent: { id: 't1' } }), /Background tasks/i)
})

test('pluginHost.deliver routes officially to bots, groups, and sessions without leaking retired deliverToTask', async () => {
  const delivered = []
  const notes = []
  let readOnlyState
  const services = new Map()
  const rt = {
    home: '/tmp/dsb-plugin-deliver-test',
    config: {},
    ctx: {
      provide: (name, svc) => { services.set(name, svc); return () => services.delete(name) },
      get: name => services.get(name),
      on: () => {},
      effect: () => {},
    },
    state: {
      bots: { b1: { id: 'b1', name: 'Agy', sessionId: 's1' } },
      rooms: { r1: { id: 'r1', name: 'Dev Group' } },
      plugins: { entries: {}, slots: {} },
    },
    teamTools: [],
    chatOwners: new Map([['s1', 'b1']]),
    pastOwners: new Map(),
    groupOwners: new Map([['g1', { roomId: 'r1', botId: 'b1' }]]),
    taskOwners: new Map([['t1', { botId: 'b1', roomId: 'r1' }]]),
    botOf: id => (id === 'b1' ? { id: 'b1', name: 'Agy', sessionId: 's1' } : undefined),
    roomOf: id => (id === 'r1' ? { id: 'r1', name: 'Dev Group' } : undefined),
    chatOf: id => (id === 'b1' ? 's1' : undefined),
    selfOf: id => (id === 's1' || id === 't1' ? 'b1' : undefined),
    readOnly: () => readOnlyState,
    load: async () => {},
    save: async () => {},
    warn: () => {},
    reapplyToolMasks: () => {},
    sendUser: async (payload) => { delivered.push(payload); return { sessionId: payload.sessionId } },
    deliver: async (payload) => { notes.push(payload); return { noteId: 'n1' } },
  }
  installPlugins(rt)
  const svc = services.get('dsBotPlugins')
  assert.ok(svc && typeof svc.registerPlugin === 'function')

  let capturedHost = null
  const dispose = svc.registerPlugin({
    id: 'ext:harvest-test',
    name: 'Harvest Test',
    category: 'dev',
    async mount(pluginHost) {
      capturedHost = pluginHost
      return { dispose: () => {} }
    },
  })
  // Enable and mount the registered native plugin
  rt.state.plugins.entries['ext:harvest-test'] = { id: 'ext:harvest-test', kind: 'native', enabled: true }
  await rt.reconcilePlugins()
  assert.ok(capturedHost, 'plugin mounted with official pluginHost')

  // 1. Resolve session context for bot, group, and background task
  assert.deepEqual(capturedHost.resolveSessionContext({ agent: { id: 's1' } }), {
    sessionId: 's1', botId: 'b1', botName: 'Agy', roomId: null, roomName: null,
  })
  assert.deepEqual(capturedHost.resolveSessionContext({ agent: { id: 'g1' } }), {
    sessionId: 'g1', botId: null, botName: null, roomId: 'r1', roomName: 'Dev Group',
  })
  assert.deepEqual(capturedHost.resolveSessionContext({ agent: { id: 't1' } }), {
    sessionId: 't1', botId: 'b1', botName: 'Agy', roomId: 'r1', roomName: 'Dev Group',
  })

  // 2. Deliver by botId (via rt.deliver with plugin provenance), silent bot note, roomId (with plugin tag), and validated team sessionId
  const rBot = await capturedHost.deliver({ botId: 'b1', text: 'Check PR #1', mode: 'queue', requestId: 'req-1' })
  assert.equal(rBot.ok, true)
  assert.equal(rBot.targetKind, 'bot')
  assert.equal(rBot.botId, 'b1')
  assert.equal(rBot.silent, false)

  const rSilent = await capturedHost.deliver({ botId: 'b1', text: 'Silent note', silent: true })
  assert.equal(rSilent.ok, true)
  assert.equal(rSilent.silent, true)

  const rRoom = await capturedHost.deliver({ roomId: 'r1', text: 'Preview ready', mode: 'steer' })
  assert.equal(rRoom.ok, true)
  assert.equal(rRoom.targetKind, 'room')
  assert.equal(rRoom.roomId, 'r1')

  const rSession = await capturedHost.deliver({ sessionId: 's1', text: 'Direct session delivery' })
  assert.equal(rSession.ok, true)
  assert.equal(rSession.targetKind, 'bot')

  assert.equal(notes.length, 3, 'bot deliveries route via rt.deliver with plugin provenance')
  assert.equal(notes[0].fromName, 'Plugin: Harvest Test')
  assert.equal(notes[0].wake, true)
  assert.equal(notes[0].idempotencyKey, 'req-1')
  assert.equal(notes[1].wake, false)
  assert.equal(delivered.length, 1, 'room delivery routes via rt.sendUser with plugin envelope')
  assert.ok(delivered[0].content[0].text.startsWith('[Plugin: Harvest Test]\n'))
  assert.equal(delivered[0].mode, 'steer')

  // 3. Invalid inputs, unowned sessionIds, read-only host, and unloaded plugin all reject cleanly
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', text: '   ' }), /non-empty/)
  await assert.rejects(() => capturedHost.deliver({ text: 'missing target' }), /botId, roomId, or sessionId/)
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', roomId: 'r1', text: 'both' }), /not both/)
  await assert.rejects(() => capturedHost.deliver({ botId: 'missing', text: 'hi' }), /Unknown Bot/)
  await assert.rejects(() => capturedHost.deliver({ sessionId: 'unowned-foreign-session', text: 'hi' }), /not owned by this Bot team/)
  await assert.rejects(() => capturedHost.deliver({ roomId: 'r1', text: 'hi', silent: true }), /only supported for Bot/)
  readOnlyState = { reason: 'locked' }
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', text: 'hi' }), /read-only/)
  readOnlyState = undefined
  dispose()
  await rt.reconcilePlugins()
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', text: 'stale timer' }), /no longer mounted/)
})

test('client live-preview sandbox forbids allow-same-origin and liveFrameSrc normalizes loopback origins', async () => {
  const { outputFiles } = await build({
    stdin: { contents: `export * from './src/client/live-preview-app.js'`, resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const react = {
    createElement: () => null,
    useCallback: fn => fn,
    useEffect() {},
    useRef: current => ({ current }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, console, URL, encodeURIComponent,
    window: { location: { protocol: 'http:', origin: 'http://localhost:14880' } },
    require: name => (name === 'react' ? react : {}),
  })
  const tokens = new Set(String(mod.exports.LIVE_PREVIEW_SANDBOX).split(/\s+/).filter(Boolean))
  assert.equal(tokens.has('allow-scripts'), true)
  assert.equal(tokens.has('allow-forms'), true)
  for (const forbidden of ['allow-same-origin', 'allow-popups', 'allow-top-navigation', 'allow-downloads']) {
    assert.equal(tokens.has(forbidden), false, forbidden)
  }
  assert.equal(
    mod.exports.liveFrameSrc('http://127.0.0.1:14880/api/bot-live-preview/tk/', '2', { protocol: 'http:', origin: 'http://localhost:14880' }),
    '/api/bot-live-preview/tk/?r=2',
  )
  assert.ok(rewriteProxiedHtml('<head><title>x</title></head><a href="/foo"><img srcset="/a.png 1x, /b.png 2x">', { mountPrefix: '/api/bot-live-preview/doc/tk', appearance: 'light' }).includes('/api/bot-live-preview/doc/tk/b.png 2x'))
  assert.ok(rewriteProxiedCss('body{background:url(/bg.png)}', '/api/bot-live-preview/doc/tk').includes('url(/api/bot-live-preview/doc/tk/bg.png)'))
  assert.ok(rewriteProxiedJs("import '/@vite/client'", '/api/bot-live-preview/doc/tk').includes("import '/api/bot-live-preview/doc/tk/@vite/client'"))
})
