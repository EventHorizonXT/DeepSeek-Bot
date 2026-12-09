import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createXaiPlanRelay, isPinnedXaiUrl } from '../src/host/xai-plan-relay.js'
import {
  XAI_PLAN_KEY_REF,
  XAI_PLAN_PROVIDER,
  extractAccountFromTokens,
  fallbackXaiReasoningEfforts,
  install as installXaiPlan,
  normalizeXaiModels,
} from '../src/host/xai-plan.js'
import { install as installProviders } from '../src/host/providers.js'
import { install as installChannel } from '../src/host/channel.js'
import { isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'

function makeJwt(payload) {
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.sig`
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function createFixture(t, { fetchImpl, previous, redirectPort = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-xai-plan-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const effects = []
  const disposers = []
  const secrets = new Map()
  const secretScopes = new Map()
  const keys = {}
  const routes = {
    xai: { apiKeyEnv: 'XAI_API_KEY', models: [{ id: 'grok-4' }], compat: { supportsDeveloperRole: false } },
    ...(previous ? { [XAI_PLAN_PROVIDER]: structuredClone(previous) } : {}),
  }
  let revision = 0
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(routes) }, user: { providers: structuredClone(routes) } }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, revision)
      for (const op of ops) {
        assert.equal(op.path[0], 'providers')
        if (op.path.length === 2) {
          if (op.op === 'unset') delete routes[op.path[1]]
          else { assert.ok(op.value.models.length > 0); routes[op.path[1]] = structuredClone(op.value) }
        } else {
          routes[op.path[1]][op.path[2]] = structuredClone(op.value)
        }
      }
      revision++
    },
  }
  const credentials = {
    set: async (ref, value) => { keys[ref] = value },
    unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  }
  const ctx = {
    get: name => ({ settings, credentials })[name],
    on: () => () => {},
    effect: execute => { effects.push(execute) },
    logger: { warn() {}, info() {} },
    connection: { fetch: { register: () => () => {} } },
    llm: {
      listConfigurableProviders: () => Object.entries(routes).map(([provider, profile]) => ({
        provider,
        displayName: profile.displayName ?? provider,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', provider],
        declared: true,
      })),
    },
  }
  let readOnlyReason
  const rt = {
    ctx,
    home,
    config: {
      xaiPlan: {
        issuer: 'https://auth.x.ai',
        apiBase: 'https://api.x.ai/v1',
        redirectPort,
      },
    },
    state: { bots: {}, rooms: {}, prefs: {} },
    dropCatalog() {},
    cachedCatalog: () => [],
    cachedDefault: () => undefined,
    catalog: async () => Object.entries(routes).flatMap(([provider, profile]) =>
      (profile.models ?? []).map(model => ({ ...model, provider, ref: `${provider}/${model.id}` }))),
    refresh: async () => {},
    load: async () => {},
    loadSecrets: async () => {},
    secretValue: name => secrets.get(name),
    secretEndpoint: async (op, body) => {
      if (op === 'secret-set') {
        secrets.set(body.name, body.value)
        if (body.scope !== undefined) secretScopes.set(body.name, body.scope)
        return true
      }
      if (op === 'secret-delete') {
        secrets.delete(body.name)
        return true
      }
      throw new Error(`Unexpected secretEndpoint ${op}`)
    },
    readOnly: () => readOnlyReason,
    setReadOnly: reason => { readOnlyReason = reason },
    phoneServe() {},
    warn() {},
  }

  installProviders(rt)
  installXaiPlan(rt, {
    fetchFn: fetchImpl,
    sleepFn: async () => {},
  })
  installChannel(rt)

  const start = async () => {
    for (const effect of effects.splice(0)) {
      const dispose = effect()
      if (dispose) disposers.push(dispose)
    }
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
  })

  return {
    home,
    rt,
    secrets,
    secretScopes,
    keys,
    routes,
    start,
    post: (endpoint, payload) => rt.channelCall(endpoint, payload),
  }
}

test('isPinnedXaiUrl enforces exact origin and rejects userinfo or backslashes', () => {
  assert.equal(isPinnedXaiUrl('https://api.x.ai/v1', 'https://api.x.ai'), true)
  assert.equal(isPinnedXaiUrl('https://auth.x.ai', 'https://auth.x.ai'), true)
  assert.equal(isPinnedXaiUrl('https://evil.test/v1', 'https://api.x.ai'), false)
  assert.equal(isPinnedXaiUrl('https://user:pass@api.x.ai/v1', 'https://api.x.ai'), false)
  assert.equal(isPinnedXaiUrl('https://api.x.ai\\@evil.test/v1', 'https://api.x.ai'), false)
  assert.equal(isPinnedXaiUrl('http://api.x.ai/v1', 'https://api.x.ai'), false)
})

test('normalizeXaiModels filters non-chat models and derives reasoning efforts', () => {
  const models = normalizeXaiModels({
    data: [
      { id: 'grok-4', name: 'Grok 4', context_window: 256000, input_modalities: ['text', 'image'] },
      { id: 'grok-4.20-multi-agent', name: 'Grok 4.20 Multi-Agent' },
      { id: 'grok-4.20-non-reasoning', name: 'Grok 4.20 Fast' },
      { id: 'grok-imagine-image', name: 'Imagine' },
      { id: 'grok-tts-1', name: 'TTS' },
      { id: 'grok-4', name: 'Duplicate' },
    ],
  })
  assert.deepEqual(models.map(m => m.id), ['grok-4', 'grok-4.20-multi-agent', 'grok-4.20-non-reasoning'])
  assert.deepEqual(models[0].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })
  assert.deepEqual(models[0].input, ['text', 'image'])
  assert.equal(models[0].contextWindow, 256000)
  assert.deepEqual(models[1].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
  assert.equal(models[2].reasoningEfforts, undefined)
  assert.deepEqual(fallbackXaiReasoningEfforts('grok-build-preview'), { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
})

test('extractAccountFromTokens reads name and email from JWT claims', () => {
  const idToken = makeJwt({ name: 'Ada Lovelace', email: 'ada@example.test' })
  assert.deepEqual(extractAccountFromTokens({ id_token: idToken }), { name: 'Ada Lovelace', email: 'ada@example.test' })
  assert.equal(extractAccountFromTokens({ access_token: 'opaque-token' }), undefined)
})

test('loopback relay enforces Host/auth/routes/body cap/no-redirects, streams SSE, and retries once on 401', async (t) => {
  let tokenVersion = 1
  const upstreamCalls = []
  let mode = 'sse'

  const relay = createXaiPlanRelay({
    getAccessToken: async ({ forceRefresh }) => {
      if (forceRefresh) tokenVersion += 1
      return `oauth-token-v${tokenVersion}`
    },
    upstreamBase: 'https://api.x.ai/v1',
    allowedOrigin: 'https://api.x.ai',
    maxBodyBytes: 256,
    fetchFn: async (url, init) => {
      upstreamCalls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect })
      if (mode === 'redirect') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.test/steal' } })
      }
      if (mode === '401-then-ok') {
        if (init.headers.authorization === 'Bearer oauth-token-v1') {
          return jsonResponse({ error: 'expired' }, 401)
        }
        return jsonResponse({ ok: true }, 200)
      }
      if (mode === '403') {
        return jsonResponse({ error: { message: 'Subscription tier required' } }, 403, { 'retry-after': '30' })
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"hi"}\n\n'))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const info = await relay.listen()
  t.after(() => relay.close())

  // Reject wrong auth token.
  const unauth = await fetch(`${info.baseURL}/models`, { headers: { authorization: 'Bearer wrong' } })
  assert.equal(unauth.status, 401)

  // Reject disallowed route.
  const notFound = await fetch(`${info.baseURL}/files`, { headers: { authorization: `Bearer ${info.secret}` } })
  assert.equal(notFound.status, 404)

  // Reject oversized body.
  const tooLarge = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: 'x'.repeat(300),
  })
  assert.equal(tooLarge.status, 413)

  // Stream SSE and forward media + affinity headers (including space in content-type).
  const sseRes = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${info.secret}`,
      'content-type': 'application/json; charset=utf-8',
      accept: 'text/event-stream, application/json',
      'x-session-affinity': 'sess-123',
    },
    body: JSON.stringify({ model: 'grok-4', input: 'hello' }),
  })
  assert.equal(sseRes.status, 200)
  assert.equal(sseRes.headers.get('content-type'), 'text/event-stream')
  assert.match(await sseRes.text(), /response\.output_text\.delta/)
  assert.equal(upstreamCalls[0].headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(upstreamCalls[0].headers.accept, 'text/event-stream, application/json')
  assert.equal(upstreamCalls[0].headers['x-session-affinity'], 'sess-123')
  assert.equal(upstreamCalls[0].redirect, 'manual')

  // Single-retry forced refresh on upstream 401.
  mode = '401-then-ok'
  const retried = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grok-4', input: 'retry' }),
  })
  assert.equal(retried.status, 200)
  assert.deepEqual(await retried.json(), { ok: true })
  assert.equal(tokenVersion, 2)

  // Refuse upstream 3xx redirects.
  mode = 'redirect'
  const redir = await fetch(`${info.baseURL}/models`, {
    headers: { authorization: `Bearer ${info.secret}` },
  })
  assert.equal(redir.status, 502)

  // Pass through 403 and Retry-After.
  mode = '403'
  const forbidden = await fetch(`${info.baseURL}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'grok-4' }),
  })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.headers.get('retry-after'), '30')
  assert.match(await forbidden.text(), /Subscription tier required/)
})

test('device code sign-in polls pending/slow_down, persists encrypted tokens, creates xai-plan route, and protects providers guards', async (t) => {
  let tokenPolls = 0
  let revoked = false
  const idToken = makeJwt({ name: 'Test User', email: 'test@xai.example' })

  const f = createFixture(t, {
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.x.ai/oauth2/device/code') {
        return jsonResponse({
          device_code: 'dev-code-123',
          user_code: 'ABCD-1234',
          verification_uri: 'https://auth.x.ai/device',
          verification_uri_complete: 'https://auth.x.ai/device?user_code=ABCD-1234',
          expires_in: 300,
          interval: 1,
        })
      }
      if (url === 'https://auth.x.ai/oauth2/token') {
        tokenPolls += 1
        if (tokenPolls === 1) return jsonResponse({ error: 'authorization_pending' }, 400)
        if (tokenPolls === 2) return jsonResponse({ error: 'slow_down' }, 400)
        return jsonResponse({
          access_token: 'xai-access-secret-1',
          refresh_token: 'xai-refresh-secret-1',
          id_token: idToken,
          expires_in: 3600,
        })
      }
      if (url === 'https://api.x.ai/v1/models') {
        assert.equal(init.headers.authorization, 'Bearer xai-access-secret-1')
        return jsonResponse({
          data: [
            { id: 'grok-4', name: 'Grok 4', context_window: 256000 },
            { id: 'grok-imagine-image', name: 'Imagine' },
          ],
        })
      }
      if (url === 'https://auth.x.ai/oauth2/revoke') {
        revoked = true
        return new Response(null, { status: 200 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  assert.deepEqual(await f.post('xai-plan'), { ok: true, value: { state: 'signed-out' } })
  const started = await f.post('xai-plan-sign-in', { method: 'device' })
  assert.equal(started.ok, true)
  assert.equal(started.value.state, 'signing-in')
  assert.equal(started.value.pending.kind, 'device')
  assert.equal(started.value.pending.userCode, 'ABCD-1234')

  // Wait for background polling loop to complete.
  for (let i = 0; i < 40; i += 1) {
    const cur = await f.post('xai-plan')
    if (cur.value.state === 'connected') break
    await new Promise(resolve => setTimeout(resolve, 15))
  }

  const connected = await f.post('xai-plan')
  assert.equal(connected.ok, true)
  assert.equal(connected.value.state, 'connected')
  assert.deepEqual(connected.value.account, { name: 'Test User', email: 'test@xai.example' })
  assert.equal(tokenPolls, 3)

  // Tokens live only in scope: [] secrets, never in xai-plan.json or provider views.
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), 'xai-access-secret-1')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), 'xai-refresh-secret-1')
  assert.deepEqual(f.secretScopes.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), [])
  assert.deepEqual(f.secretScopes.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), [])

  const metaRaw = readFileSync(join(f.home, 'xai-plan.json'), 'utf8')
  assert.doesNotMatch(metaRaw, /xai-access-secret-1|xai-refresh-secret-1/)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(f.home, 'xai-plan.json')).mode & 0o777, 0o600)
  }

  // Distinct `xai-plan` route created; existing `xai` API-key route untouched.
  assert.equal(f.routes[XAI_PLAN_PROVIDER].displayName, 'xAI (plan)')
  assert.equal(f.routes[XAI_PLAN_PROVIDER].api, 'openai-responses')
  assert.equal(f.routes[XAI_PLAN_PROVIDER].apiKeyEnv, XAI_PLAN_KEY_REF)
  assert.match(f.routes[XAI_PLAN_PROVIDER].baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.deepEqual(f.routes[XAI_PLAN_PROVIDER].models.map(m => m.id), ['grok-4'])
  assert.deepEqual(f.routes.xai, { apiKeyEnv: 'XAI_API_KEY', models: [{ id: 'grok-4' }], compat: { supportsDeveloperRole: false } })
  assert.ok(f.keys[XAI_PLAN_KEY_REF] && f.keys[XAI_PLAN_KEY_REF] !== 'xai-access-secret-1')

  // Provider guards refuse manual key writes and route deletion.
  const providers = await f.rt.providersView()
  const row = providers.providers.find(item => item.id === XAI_PLAN_PROVIDER)
  assert.equal(row.auth, 'xai-plan')
  assert.equal(row.key.writable, false)
  assert.equal(row.removable, false)
  assert.ok(!JSON.stringify(providers).includes('xai-access-secret-1'))
  assert.ok(!JSON.stringify(providers).includes(f.keys[XAI_PLAN_KEY_REF]))

  const detail = await f.rt.providerDetail(XAI_PLAN_PROVIDER)
  assert.equal(detail.auth, 'xai-plan')
  assert.equal(detail.key, null)
  assert.equal(detail.removable, false)
  assert.deepEqual(detail.fields, ['models', 'retryPolicy'])

  assert.match((await f.post('provider-key', { provider: XAI_PLAN_PROVIDER, value: 'manual' })).error.message, /xAI plan sign-in/)
  assert.match((await f.post('provider-key', { provider: XAI_PLAN_PROVIDER, value: null })).error.message, /xAI plan sign-in/)
  assert.match((await f.post('provider-remove', { provider: XAI_PLAN_PROVIDER })).error.message, /xAI plan sign-out/)

  // Sign out revokes refresh token, deletes secrets, and retains the model route.
  const out = await f.post('xai-plan-sign-out')
  assert.equal(out.ok, true)
  assert.equal(out.value.state, 'signed-out')
  assert.equal(out.value.remoteRevocationConfirmed, true)
  assert.equal(revoked, true)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), undefined)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)
  assert.equal(f.routes[XAI_PLAN_PROVIDER].models[0].id, 'grok-4')
})

test('browser PKCE sign-in validates state, rejects forged error callbacks, and completes on valid callback', async (t) => {
  let receivedVerifier = ''
  const f = createFixture(t, {
    redirectPort: 0,
    fetchImpl: async (url, init) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        const params = new URLSearchParams(init.body)
        receivedVerifier = params.get('code_verifier') ?? ''
        assert.equal(params.get('grant_type'), 'authorization_code')
        assert.equal(params.get('code'), 'auth-code-xyz')
        return jsonResponse({
          access_token: 'browser-access-1',
          refresh_token: 'browser-refresh-1',
          expires_in: 3600,
        })
      }
      if (url === 'https://api.x.ai/v1/models') {
        return jsonResponse({ data: [{ id: 'grok-4', name: 'Grok 4' }] })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  const started = await f.post('xai-plan-sign-in', { method: 'browser' })
  assert.equal(started.ok, true)
  assert.equal(started.value.state, 'signing-in')
  assert.equal(started.value.pending.kind, 'browser')
  const authUrl = new URL(started.value.pending.url)
  const state = authUrl.searchParams.get('state')
  const redirectUri = authUrl.searchParams.get('redirect_uri')
  assert.ok(state && redirectUri)

  // Forged error callback with wrong state must NOT cancel the pending flow.
  const forged = await fetch(`${redirectUri}?error=access_denied&state=wrong-state`)
  assert.equal(forged.status, 400)
  assert.equal((await f.post('xai-plan')).value.state, 'signing-in')

  // Valid callback completes exchange with PKCE verifier.
  const okRes = await fetch(`${redirectUri}?code=auth-code-xyz&state=${encodeURIComponent(state)}`)
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get('cache-control'), 'no-store')
  assert.ok(receivedVerifier.length >= 43)
  assert.equal((await f.post('xai-plan')).value.state, 'connected')
})

test('browser sign-in falls back to device code on EADDRINUSE and supports manual paste via xai-plan-code', async (t) => {
  const occupied = createServer((_req, res) => res.end('busy'))
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve))
  const busyPort = occupied.address().port
  t.after(() => new Promise(resolve => occupied.close(resolve)))

  const f = createFixture(t, {
    redirectPort: busyPort,
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/device/code') {
        return jsonResponse({
          device_code: 'fallback-dev',
          user_code: 'FALL-9999',
          verification_uri: 'https://auth.x.ai/device',
          expires_in: 60,
          interval: 60,
        })
      }
      if (url === 'https://auth.x.ai/oauth2/token') {
        return jsonResponse({ error: 'authorization_pending' }, 400)
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()

  const res = await f.post('xai-plan-sign-in', { method: 'browser' })
  assert.equal(res.ok, true)
  assert.equal(res.value.state, 'signing-in')
  assert.equal(res.value.pending.kind, 'device')
  assert.equal(res.value.pending.userCode, 'FALL-9999')
  await f.post('xai-plan-cancel')

  // Manual code paste with browser sign-in on free port.
  const f2 = createFixture(t, {
    redirectPort: 0,
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        return jsonResponse({ access_token: 'manual-access', refresh_token: 'manual-refresh', expires_in: 3600 })
      }
      if (url === 'https://api.x.ai/v1/models') {
        return jsonResponse({ data: [{ id: 'grok-4' }] })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f2.start()
  const b = await f2.post('xai-plan-sign-in', { method: 'browser' })
  const authUrl = new URL(b.value.pending.url)
  const state = authUrl.searchParams.get('state')
  const badPaste = await f2.post('xai-plan-code', { input: 'http://127.0.0.1:56121/callback?code=c1&state=bad' })
  assert.equal(badPaste.ok, false)
  const goodPaste = await f2.post('xai-plan-code', { input: `http://127.0.0.1:56121/callback?code=c1&state=${encodeURIComponent(state)}` })
  assert.equal(goodPaste.ok, true)
  assert.equal(goodPaste.value.state, 'connected')
})

test('single-flight token refresh handles concurrent calls, terminal invalid_grant, and read-only/remote classification', async (t) => {
  let refreshCalls = 0
  let failMode = null
  const f = createFixture(t, {
    fetchImpl: async (url) => {
      if (url === 'https://auth.x.ai/oauth2/token') {
        refreshCalls += 1
        await new Promise(resolve => setTimeout(resolve, 10))
        if (failMode === 'invalid_grant') {
          return jsonResponse({ error: 'invalid_grant' }, 400)
        }
        return jsonResponse({ access_token: 'refreshed-access', refresh_token: 'refreshed-refresh', expires_in: 3600 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    },
  })
  await f.start()
  f.secrets.set('XAI_PLAN_OAUTH_ACCESS_TOKEN', 'old-access')
  f.secrets.set('XAI_PLAN_OAUTH_REFRESH_TOKEN', 'old-refresh')

  // Concurrent forced refreshes coalesce into one upstream call.
  const [a, b] = await Promise.all([
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
  ])
  assert.equal(a, 'refreshed-access')
  assert.equal(b, 'refreshed-access')
  assert.equal(refreshCalls, 1)

  // Terminal invalid_grant transitions to needs-sign-in and clears secrets.
  failMode = 'invalid_grant'
  await assert.rejects(
    f.rt.xaiPlanInternals.resolveAccessToken({ forceRefresh: true }),
    error => error.state === 'needs-sign-in',
  )
  assert.equal((await f.post('xai-plan')).value.state, 'needs-sign-in')
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_ACCESS_TOKEN'), undefined)
  assert.equal(f.secrets.get('XAI_PLAN_OAUTH_REFRESH_TOKEN'), undefined)

  // Read-only window allows status reads and refuses sign-in mutations.
  f.rt.setReadOnly('Locked by another window')
  assert.equal((await f.post('xai-plan')).ok, true)
  assert.equal((await f.post('xai-plan-sign-in')).error.code, 'bot/read-only')

  // Remote endpoint boundary classification matches ChatGPT policy.
  assert.equal(isTeamEndpoint('xai-plan'), true)
  assert.equal(isTeamEndpoint('xai-plan-cancel'), true)
  assert.equal(isTeamEndpoint('xai-plan-models'), true)
  assert.equal(isTeamEndpoint('xai-plan-sign-out'), true)
  assert.equal(isComputerOnlyEndpoint('xai-plan-sign-in'), true)
  assert.equal(isComputerOnlyEndpoint('xai-plan-code'), true)
})
