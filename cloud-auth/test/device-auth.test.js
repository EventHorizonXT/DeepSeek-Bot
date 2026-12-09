import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk, sha256Base64Url, verifyAccessToken } from '../src/crypto.js'
import { DEVICE_GRANT_TYPE } from '../src/device-auth.js'
import { handleRequest, resetRateLimits } from '../src/index.js'

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const ISSUER = 'https://auth.dsbot.app'

function createMemoryD1(schemaSql = SCHEMA) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec(schemaSql)
  return {
    sqlite,
    prepare(sql) {
      const stmt = sqlite.prepare(sql)
      return {
        bind(...args) {
          return {
            async run() {
              const info = stmt.run(...args)
              return { success: true, meta: { changes: Number(info.changes ?? 0) } }
            },
            async first() {
              return stmt.get(...args) ?? null
            },
            async all() {
              return { results: stmt.all(...args) }
            },
          }
        },
      }
    },
  }
}

async function makeEnv({ schemaSql = SCHEMA } = {}) {
  resetRateLimits()
  const db = createMemoryD1(schemaSql)
  const jwk = await generateSigningJwk()
  return {
    DB: db,
    AUTH_ISSUER: ISSUER,
    AUTH_AUDIENCE: 'dsbot-cloud',
    AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
    GOOGLE_CLIENT_ID: 'google-cid',
    GOOGLE_CLIENT_SECRET: 'google-sec',
    GITHUB_CLIENT_ID: 'github-cid',
    GITHUB_CLIENT_SECRET: 'github-sec',
  }
}

async function makePkce(seed = 'remote-device-verifier-0123456789abcdefghijklmnopqrstuvwxyz') {
  const verifier = seed
  const challenge = await sha256Base64Url(verifier)
  return { verifier, challenge }
}

function extractHidden(html, name) {
  const re = new RegExp(`name="${name}"\\s+value="([^"]+)"`)
  const m = html.match(re)
  return m ? m[1] : ''
}

function cookiePairFromSetCookie(header) {
  if (!header) return ''
  return header.split(';')[0]
}

test('full remote device flow signs in without loopback redirect, enforces single consumption, and verifies /v1/me', async () => {
  const env = await makeEnv()
  const { verifier, challenge } = await makePkce()
  const nowMs = 1_780_000_000_000

  const startRes = await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'google',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      device_label: 'my-nas <script>alert(1)</script>',
    }),
  }), env, { nowMs })
  assert.equal(startRes.status, 200)
  const started = await startRes.json()
  assert.match(started.device_code, /^dsbd_/)
  assert.match(started.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.ok(started.verification_uri.startsWith(`${ISSUER}/v1/device/verify?id=dtx_`))
  assert.equal(started.interval, 2)

  // Before browser approval, token polling answers authorization_pending.
  const pendingRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: started.device_code,
      code_verifier: verifier,
    }),
  }), env, { nowMs: nowMs + 2_000 })
  assert.equal(pendingRes.status, 400)
  assert.equal((await pendingRes.json()).error, 'authorization_pending')

  // Wrong PKCE verifier never reveals session state.
  const badPkce = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: started.device_code,
      code_verifier: 'wrong-verifier-0123456789abcdefghijklmnopqrstuvwxyz012345',
    }),
  }), env, { nowMs: nowMs + 2_500 })
  assert.equal(badPkce.status, 400)
  assert.equal((await badPkce.json()).error, 'invalid_grant')

  // Browser visits verification_uri: renders escaped device label, confirmation code, strict security headers.
  const verifyGet = await handleRequest(new Request(started.verification_uri), env, { nowMs: nowMs + 3_000 })
  assert.equal(verifyGet.status, 200)
  assert.equal(verifyGet.headers.get('x-frame-options'), 'DENY')
  assert.match(verifyGet.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  const html = await verifyGet.text()
  assert.ok(html.includes(started.user_code))
  assert.ok(html.includes('my-nas &lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.ok(!html.includes(started.device_code))

  const tx = extractHidden(html, 'tx')
  const csrfToken = extractHidden(html, 'csrf_token')
  assert.ok(tx && csrfToken)

  // Browser posts confirmation form -> sets __Host-dsb_device_tx cookie and redirects to Google.
  const verifyPost = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: ISSUER,
      'sec-fetch-site': 'same-origin',
    },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, decision: 'continue' }).toString(),
  }), env, { nowMs: nowMs + 4_000 })
  assert.equal(verifyPost.status, 302)
  const setCookie = verifyPost.headers.get('set-cookie') ?? ''
  assert.match(setCookie, /^__Host-dsb_device_tx=/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /Secure/)
  const googleUrl = new URL(verifyPost.headers.get('location'))
  assert.equal(googleUrl.origin, 'https://accounts.google.com')
  const upstreamState = googleUrl.searchParams.get('state')

  // Upstream Google callback returns to auth.dsbot.app (never 127.0.0.1).
  const mockFetch = async (url) => {
    const key = String(url)
    if (key === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'g-tok' }), { status: 200 })
    }
    if (key === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return new Response(JSON.stringify({
        sub: 'google-nas-1',
        name: 'NAS Owner',
        email: 'nas@example.com',
        email_verified: true,
      }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  const cbRes = await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(upstreamState)}`, {
    headers: { cookie: cookiePairFromSetCookie(setCookie) },
  }), env, { nowMs: nowMs + 5_000, fetchFn: mockFetch })
  assert.equal(cbRes.status, 200)
  const cbHtml = await cbRes.text()
  assert.match(cbHtml, /Signed in to DS Bot/)
  assert.match(cbRes.headers.get('set-cookie') ?? '', /Max-Age=0/)

  // Concurrent token polls: only one winner can consume the approved device session.
  const pollReq = () => new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: DEVICE_GRANT_TYPE,
      device_code: started.device_code,
      code_verifier: verifier,
      device_label: 'my-nas',
    }),
  })
  const [t1, t2] = await Promise.all([
    handleRequest(pollReq(), env, { nowMs: nowMs + 6_000 }),
    handleRequest(pollReq(), env, { nowMs: nowMs + 6_000 }),
  ])
  const statuses = [t1.status, t2.status].sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, 400])
  const winner = t1.status === 200 ? t1 : t2
  const loser = t1.status === 200 ? t2 : t1
  assert.equal((await loser.json()).error, 'invalid_grant')

  const tokens = await winner.json()
  assert.ok(tokens.access_token)
  assert.match(tokens.refresh_token, /^dsbr_/)
  assert.equal(tokens.user.displayName, 'NAS Owner')

  // Issued JWT verifies against JWKS and works with /v1/me.
  const jwks = await (await handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`), env, { nowMs: nowMs + 6_000 })).json()
  const verified = await verifyAccessToken(tokens.access_token, jwks.keys, {
    issuer: ISSUER,
    audience: 'dsbot-cloud',
    nowSec: Math.floor((nowMs + 6_000) / 1000),
  })
  assert.equal(verified.ok, true)
  const meRes = await handleRequest(new Request(`${ISSUER}/v1/me`, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  }), env, { nowMs: nowMs + 6_000 })
  assert.equal(meRes.status, 200)
  assert.equal((await meRes.json()).user.email, 'nas@example.com')
})

test('blocks Login CSRF, cross-origin form POST, bad CSRF token, user denial, and expiration', async () => {
  const env = await makeEnv()
  const { verifier, challenge } = await makePkce('second-device-verifier-0123456789abcdefghijklmnopqrstuvwxyz')
  const nowMs = 1_780_000_000_000

  const started = await (await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env, { nowMs })).json()

  const html = await (await handleRequest(new Request(started.verification_uri), env, { nowMs })).text()
  const tx = extractHidden(html, 'tx')
  const csrfToken = extractHidden(html, 'csrf_token')

  // Cross-origin POST is rejected.
  const xOrigin = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(xOrigin.status, 403)

  // Invalid CSRF token is rejected.
  const badCsrf = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ISSUER },
    body: new URLSearchParams({ tx, csrf_token: 'wrong', decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(badCsrf.status, 403)

  // Origin: null with Sec-Fetch-Site: same-origin is permitted (privacy browser compatibility).
  const postRes = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'null',
      'sec-fetch-site': 'same-origin',
    },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, decision: 'continue' }).toString(),
  }), env, { nowMs })
  assert.equal(postRes.status, 302)
  const state = new URL(postRes.headers.get('location')).searchParams.get('state')

  // Callback WITHOUT the __Host-dsb_device_tx cookie is blocked (Login CSRF).
  const csrfCb = await handleRequest(new Request(`${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state)}`), env, { nowMs })
  assert.equal(csrfCb.status, 400)
  assert.match(await csrfCb.text(), /login_csrf_detected/)

  // Session stays pending after blocked callback, then user denies it on verify page.
  const denyRes = await handleRequest(new Request(`${ISSUER}/v1/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ISSUER },
    body: new URLSearchParams({ tx, csrf_token: csrfToken, decision: 'deny' }).toString(),
  }), env, { nowMs })
  assert.equal(denyRes.status, 200)
  assert.match(await denyRes.text(), /Sign-in cancelled/)

  const pollDenied = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: started.device_code, code_verifier: verifier }),
  }), env, { nowMs })
  assert.equal(pollDenied.status, 400)
  assert.equal((await pollDenied.json()).error, 'access_denied')

  // Expiration test.
  const started2 = await (await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env, { nowMs })).json()

  const expiredVerify = await handleRequest(new Request(started2.verification_uri), env, { nowMs: nowMs + 11 * 60_000 })
  assert.equal(expiredVerify.status, 400)
  const expiredPoll = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: started2.device_code, code_verifier: verifier }),
  }), env, { nowMs: nowMs + 11 * 60_000 })
  assert.equal(expiredPoll.status, 400)
  assert.equal((await expiredPoll.json()).error, 'expired_token')
})

test('fails gracefully with 503 device_flow_unavailable when D1 schema has not been migrated yet', async () => {
  const legacySchema = SCHEMA.replace(/CREATE TABLE IF NOT EXISTS device_auth_sessions[\s\S]*$/u, '')
  const env = await makeEnv({ schemaSql: legacySchema })
  const { verifier, challenge } = await makePkce('legacy-schema-verifier-0123456789abcdefghijklmnopqrstuvwxyz')

  const startRes = await handleRequest(new Request(`${ISSUER}/v1/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', code_challenge: challenge, code_challenge_method: 'S256' }),
  }), env)
  assert.equal(startRes.status, 503)
  assert.equal((await startRes.json()).error, 'device_flow_unavailable')

  const verifyRes = await handleRequest(new Request(`${ISSUER}/v1/device/verify?id=dtx_missing`), env)
  assert.equal(verifyRes.status, 503)

  const tokenRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: DEVICE_GRANT_TYPE, device_code: 'dsbd_x', code_verifier: verifier }),
  }), env)
  assert.equal(tokenRes.status, 503)
  assert.equal((await tokenRes.json()).error, 'device_flow_unavailable')
})
