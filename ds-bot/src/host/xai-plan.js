// xAI subscription (SuperGrok / X Premium+) OAuth 2.0 provider for DS Bot.
// Supports RFC 8628 Device Code flow (default; works across Desktop, Web, and
// remote hosts) and PKCE browser loopback flow against `https://auth.x.ai`.
// Real access/refresh tokens live encrypted in DS Bot's secret vault (`scope: []`),
// while DSH's `llm-pi-ai` `xai-plan` route connects only to the per-launch
// loopback relay (`xai-plan-relay.js`) using a random relay secret.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { replaceFileSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { serviceOf } from './services.js'
import { DEFAULT_XAI_API_BASE, createXaiPlanRelay, isPinnedXaiUrl } from './xai-plan-relay.js'

export const XAI_PLAN_PROVIDER = 'xai-plan'
export const XAI_PLAN_KEY_REF = 'XAI_PLAN_API_KEY'
const ACCESS_SECRET = 'XAI_PLAN_OAUTH_ACCESS_TOKEN'
const REFRESH_SECRET = 'XAI_PLAN_OAUTH_REFRESH_TOKEN'
const META_FILE = 'xai-plan.json'

export const DEFAULT_XAI_OAUTH_ISSUER = 'https://auth.x.ai'
export const DEFAULT_XAI_OAUTH_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
export const XAI_OAUTH_SCOPE = 'openid profile email offline_access grok-cli:access api:access'
export const XAI_OAUTH_REDIRECT_PORT = 56121
export const XAI_OAUTH_REDIRECT_PATH = '/callback'

const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const REFRESH_SKEW_MS = 120_000
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const FETCH_TIMEOUT_MS = 20_000
const REVOKE_TIMEOUT_MS = 5_000
const DEVICE_DEFAULT_INTERVAL_MS = 5_000
const DEVICE_MIN_INTERVAL_MS = 1_000
const DEVICE_SLOW_DOWN_INCREMENT_MS = 5_000
const DEVICE_SAFETY_MARGIN_MS = 3_000
const DEVICE_DEFAULT_EXPIRES_MS = 5 * 60_000
const USER_AGENT = 'ds-bot-xai-plan/1.0'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2) return null
  try {
    let payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (payload.length % 4 !== 0) payload += '='
    const parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function extractAccountFromTokens(tokens) {
  const claims = decodeJwtPayload(tokens?.id_token) ?? decodeJwtPayload(tokens?.access_token)
  if (!claims) return undefined
  const email = typeof claims.email === 'string' && claims.email.trim() !== '' ? claims.email.trim() : undefined
  const name = typeof claims.name === 'string' && claims.name.trim() !== ''
    ? claims.name.trim()
    : typeof claims.preferred_username === 'string' && claims.preferred_username.trim() !== ''
      ? claims.preferred_username.trim()
      : undefined
  if (!email && !name) return undefined
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) }
}

export function resolveTokenExpiry(tokens, now = Date.now()) {
  const seconds = Number(tokens?.expires_in)
  if (Number.isFinite(seconds) && seconds > 0) return now + Math.round(seconds * 1000)
  const claims = decodeJwtPayload(tokens?.access_token)
  if (typeof claims?.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > 0) {
    return Math.round(claims.exp * 1000)
  }
  return now + 3600_000
}

export function fallbackXaiReasoningEfforts(rawId) {
  const id = typeof rawId === 'string' ? rawId.trim().toLowerCase() : ''
  if (id === '' || id.includes('non-reasoning') || id.includes('imagine') || id.includes('tts') || id.includes('embed')) {
    return undefined
  }
  if (id.startsWith('grok-4.20-multi-agent')) return { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' }
  if (id.startsWith('grok-4.20')) return undefined
  if (/^grok-(?:4\.[5-9]|[5-9])/.test(id) || id.startsWith('grok-build')) {
    return { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' }
  }
  if (/^grok-(?:4\.3|4|3-mini)/.test(id)) {
    return { low: 'low', medium: 'medium', high: 'high' }
  }
  return undefined
}

const NON_CHAT_MODEL_RE = /(?:^|-)(?:imagine|image|video|tts|audio|speech|embed|embedding|whisper|transcribe|moderation)(?:$|-)/i

export function normalizeXaiModels(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []
  const seen = new Set()
  const models = []
  for (const raw of list) {
    const id = typeof raw === 'string' ? raw.trim() : typeof raw?.id === 'string' ? raw.id.trim() : ''
    if (id === '' || seen.has(id) || NON_CHAT_MODEL_RE.test(id)) continue
    seen.add(id)
    const name = typeof raw?.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id
    const contextWindow = Number.isInteger(raw?.context_window) && raw.context_window > 0
      ? raw.context_window
      : Number.isInteger(raw?.contextWindow) && raw.contextWindow > 0
        ? raw.contextWindow
        : undefined
    const efforts = fallbackXaiReasoningEfforts(id)
    const input = Array.isArray(raw?.input_modalities)
      ? raw.input_modalities.filter(m => m === 'text' || m === 'image')
      : undefined
    models.push({
      id,
      name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(input?.length ? { input } : {}),
      ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
    })
  }
  return models
}

function callbackHtml({ ok, title, body }) {
  const accent = ok ? '#00c972' : '#e02135'
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #fcfcfc; color: #141414; }
  @media (prefers-color-scheme: dark) { body { background: #141414; color: #f2f2f2; } .card { background: #1d1d1d; border-color: rgba(255,255,255,.1); } .sub { color: rgba(242,242,242,.64); } }
  .card { max-width: 380px; margin: 24px; padding: 24px; border-radius: 14px; border: 1px solid rgba(20,20,20,.1); background: #fff; text-align: center; }
  .dot { width: 12px; height: 12px; border-radius: 50%; background: ${accent}; margin: 0 auto 14px; }
  h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
  .sub { margin: 0; font-size: 13px; line-height: 1.5; color: rgba(20,20,20,.64); }
</style>
</head>
<body>
  <div class="card">
    <div class="dot"></div>
    <h1>${title}</h1>
    <p class="sub">${body}</p>
  </div>
</body>
</html>`
}

function positiveSecondsMs(value, fallbackMs) {
  const s = Number(value)
  return Number.isFinite(s) && s > 0 ? Math.round(s * 1000) : fallbackMs
}

function isTerminalRefreshFailure(status, body) {
  if (status === 400 || status === 401) return true
  const code = String(body?.error ?? '').toLowerCase()
  return code === 'invalid_grant' || code === 'invalid_token' || code === 'access_denied'
}

export function install(rt, { env = process.env, fetchFn, sleepFn } = {}) {
  const cfg = rt.config?.xaiPlan ?? {}
  const metaPath = join(rt.home, META_FILE)
  const issuerBase = String(cfg.issuer ?? env.DS_BOT_XAI_OAUTH_ISSUER ?? DEFAULT_XAI_OAUTH_ISSUER).trim().replace(/\/+$/, '')
  const apiBase = String(cfg.apiBase ?? env.DS_BOT_XAI_API_BASE_URL ?? DEFAULT_XAI_API_BASE).trim().replace(/\/+$/, '')
  const allowedIssuerOrigin = cfg.allowCustomOrigin ? new URL(issuerBase).origin : DEFAULT_XAI_OAUTH_ISSUER
  const allowedApiOrigin = cfg.allowCustomOrigin ? new URL(apiBase).origin : 'https://api.x.ai'
  if (!isPinnedXaiUrl(issuerBase, allowedIssuerOrigin)) {
    throw new Error('xAI OAuth issuer URL must stay on the pinned xAI origin.')
  }
  if (!isPinnedXaiUrl(apiBase, allowedApiOrigin)) {
    throw new Error('xAI API base URL must stay on the pinned xAI origin.')
  }
  const clientId = String(cfg.clientId ?? env.DS_BOT_XAI_OAUTH_CLIENT_ID ?? DEFAULT_XAI_OAUTH_CLIENT_ID).trim()
  const redirectPort = Number.isInteger(cfg.redirectPort) ? cfg.redirectPort : XAI_OAUTH_REDIRECT_PORT

  const send = (url, init = {}) => (fetchFn ?? cfg.fetch ?? fetch)(url, {
    ...init,
    redirect: 'manual',
    signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const wait = sleepFn ?? cfg.sleep ?? ((ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  }))

  let meta
  let pending = null
  let sessionGen = 0
  let refreshInFlight = null
  let syncQueue = Promise.resolve()
  let relay = null
  let relayInfo = null
  let sessionExpired = false
  let temporaryError = null
  let disposed = false

  const readMeta = () => {
    if (meta !== undefined) return meta
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
      meta = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      meta = {}
    }
    return meta
  }

  const writeMeta = () => {
    mkdirSync(rt.home, { recursive: true })
    const temp = `${metaPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileFlushedSync(temp, `${JSON.stringify(meta ?? {}, null, 2)}\n`, { mode: 0o600 })
      chmodSync(temp, 0o600)
      replaceFileSync(temp, metaPath)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch {}
      throw error
    }
    try { syncDirSync(rt.home) } catch {}
  }

  const readSecret = async (name) => {
    await rt.loadSecrets?.()
    return rt.secretValue?.(name)
  }

  const writeSecret = async (name, value, purpose) => {
    await rt.loadSecrets?.()
    const exists = rt.secretValue?.(name) !== undefined
    await rt.secretEndpoint('secret-set', {
      name,
      value,
      purpose,
      ...(exists ? {} : { scope: [] }),
    })
  }

  const deleteSecret = async (name) => {
    await rt.loadSecrets?.()
    if (rt.secretValue?.(name) !== undefined) {
      await rt.secretEndpoint('secret-delete', { name }).catch(() => {})
    }
  }

  const formHeaders = () => ({
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
    'user-agent': USER_AGENT,
  })

  const closePending = () => {
    if (!pending) return
    const current = pending
    pending = null
    clearTimeout(current.timer)
    current.controller?.abort()
    try { current.server?.closeIdleConnections?.() } catch {}
    try { current.server?.close?.() } catch {}
  }

  async function ensureRelay() {
    if (relayInfo) return relayInfo
    relay ??= createXaiPlanRelay({
      getAccessToken: ({ forceRefresh, signal }) => resolveAccessToken({ forceRefresh, signal }),
      upstreamBase: apiBase,
      allowedOrigin: allowedApiOrigin,
      fetchFn: fetchFn ?? cfg.fetch ?? fetch,
      userAgent: USER_AGENT,
    })
    relayInfo = await relay.listen()
    return relayInfo
  }

  async function persistTokens(tokens, expectedGen) {
    if (disposed || expectedGen !== sessionGen) return false
    const access = typeof tokens?.access_token === 'string' ? tokens.access_token.trim() : ''
    const refresh = typeof tokens?.refresh_token === 'string' ? tokens.refresh_token.trim() : ''
    if (access === '') throw new Error('xAI token response is missing access_token.')
    const expiresAt = resolveTokenExpiry(tokens)
    const account = extractAccountFromTokens(tokens) ?? readMeta().account
    await writeSecret(ACCESS_SECRET, access, 'xAI subscription session')
    if (refresh !== '') {
      await writeSecret(REFRESH_SECRET, refresh, 'xAI subscription refresh token')
    }
    if (disposed || expectedGen !== sessionGen) return false
    meta = {
      ...readMeta(),
      ...(account ? { account } : {}),
      expiresAt,
      established: true,
      issuer: issuerBase,
    }
    writeMeta()
    sessionExpired = false
    temporaryError = null
    return true
  }

  async function refreshTokensNow() {
    if (refreshInFlight) return refreshInFlight
    const gen = sessionGen
    const job = (async () => {
      const refresh = await readSecret(REFRESH_SECRET)
      if (!refresh) {
        sessionExpired = true
        throw Object.assign(new Error('xAI plan session expired. Sign in again.'), { state: 'needs-sign-in' })
      }
      let response
      try {
        response = await send(`${issuerBase}/oauth2/token`, {
          method: 'POST',
          headers: formHeaders(),
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refresh,
            client_id: clientId,
          }).toString(),
        })
      } catch {
        temporaryError = 'Could not reach xAI to refresh your session. Retry without signing out.'
        throw Object.assign(new Error(temporaryError), { state: 'temporarily-unavailable' })
      }
      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        if (isTerminalRefreshFailure(response.status, body)) {
          if (gen === sessionGen) {
            sessionExpired = true
            temporaryError = null
            await deleteSecret(ACCESS_SECRET)
            await deleteSecret(REFRESH_SECRET)
          }
          throw Object.assign(new Error('Your xAI plan session expired or was revoked. Sign in again.'), { state: 'needs-sign-in' })
        }
        temporaryError = `xAI session refresh failed (${response.status}). Retry without signing out.`
        throw Object.assign(new Error(temporaryError), { state: 'temporarily-unavailable' })
      }
      const tokens = await response.json()
      const saved = await persistTokens(tokens, gen)
      if (!saved) {
        throw Object.assign(new Error('xAI plan session changed during refresh.'), { state: 'signed-out' })
      }
      return tokens.access_token
    })().finally(() => {
      if (refreshInFlight === job) refreshInFlight = null
    })
    refreshInFlight = job
    return job
  }

  async function resolveAccessToken({ forceRefresh = false } = {}) {
    if (sessionExpired) {
      throw Object.assign(new Error('Your xAI plan session expired or was revoked. Sign in again.'), { state: 'needs-sign-in' })
    }
    const access = await readSecret(ACCESS_SECRET)
    const refresh = await readSecret(REFRESH_SECRET)
    if (!access && !refresh) {
      throw Object.assign(new Error('Sign in with xAI to use your subscription models.'), { state: 'signed-out' })
    }
    const expiresAt = Number(readMeta().expiresAt ?? 0)
    const expiring = !access || (expiresAt > 0 && expiresAt - Date.now() <= REFRESH_SKEW_MS)
    if (!forceRefresh && !expiring) return access
    if (!refresh) {
      if (!forceRefresh && access) return access
      sessionExpired = true
      throw Object.assign(new Error('Your xAI plan session expired. Sign in again.'), { state: 'needs-sign-in' })
    }
    return refreshTokensNow()
  }

  async function fetchUpstreamModels() {
    const token = await resolveAccessToken({ forceRefresh: false })
    let response
    try {
      response = await send(`${apiBase}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
      })
    } catch {
      temporaryError = 'Could not reach xAI to load models. Retry without signing out.'
      throw Object.assign(new Error(temporaryError), { state: 'temporarily-unavailable' })
    }
    if (response.status === 401) {
      const refreshed = await resolveAccessToken({ forceRefresh: true })
      response = await send(`${apiBase}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${refreshed}`,
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
      })
    }
    if (response.status === 403) {
      const detail = await response.json().catch(() => ({}))
      const msg = String(detail?.error ?? detail?.message ?? '').trim()
      temporaryError = msg || 'xAI rejected OAuth model access (HTTP 403). Your SuperGrok subscription tier may not include OAuth API access.'
      throw Object.assign(new Error(temporaryError), { code: 'bot/refused', state: 'temporarily-unavailable' })
    }
    if (!response.ok) {
      temporaryError = `xAI could not list models (${response.status}). Retry without signing out.`
      throw Object.assign(new Error(temporaryError), { state: 'temporarily-unavailable' })
    }
    temporaryError = null
    return normalizeXaiModels(await response.json())
  }

  const llmSection = settings => settings.describe({ redactSecrets: true }).find(item => item.ns === 'llm-pi-ai')

  function synchronize(refreshModels = false) {
    const work = async () => {
      const settings = serviceOf(rt.ctx, 'settings')
      const credentials = serviceOf(rt.ctx, 'credentials')
      if (!settings || !credentials) return []
      const current = llmSection(settings)
      const previous = current?.value?.providers?.[XAI_PLAN_PROVIDER]
      const currentStatus = await status()

      if (currentStatus.state === 'signed-out' && !readMeta().established) {
        if (current?.user?.providers?.[XAI_PLAN_PROVIDER]) {
          await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', XAI_PLAN_PROVIDER] }], current.revision)
          await credentials.unset(XAI_PLAN_KEY_REF)
          rt.dropCatalog?.()
        }
        return []
      }
      if (!previous && currentStatus.state !== 'connected' && !refreshModels) return []

      const route = await ensureRelay()
      await credentials.set(XAI_PLAN_KEY_REF, route.secret)

      let models = Array.isArray(previous?.models) ? previous.models : []
      const writeProfile = async (list) => {
        const stored = llmSection(settings)?.user?.providers?.[XAI_PLAN_PROVIDER]
        const { displayName: _n, api: _a, baseURL: _u, apiKeyEnv: _k, models: _m, compat: _c, ...kept } = stored && typeof stored === 'object' ? stored : {}
        const profile = {
          ...kept,
          displayName: 'xAI (plan)',
          api: 'openai-responses',
          baseURL: route.baseURL,
          apiKeyEnv: XAI_PLAN_KEY_REF,
          models: list,
          compat: { supportsDeveloperRole: false },
        }
        await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', XAI_PLAN_PROVIDER], value: profile }], llmSection(settings)?.revision)
        rt.dropCatalog?.()
      }

      if (previous && models.length > 0) await writeProfile(models)
      if (refreshModels || currentStatus.state === 'connected') {
        const fetched = await fetchUpstreamModels()
        if (fetched.length > 0) models = fetched
      }
      if (!previous && models.length > 0) {
        await writeProfile(models.map(({ id, name }) => ({ id, ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}) })))
      }
      if (models.length > 0 && typeof rt.saveProviderModels === 'function') {
        await rt.saveProviderModels({ provider: XAI_PLAN_PROVIDER, models })
      }
      return models
    }
    const result = syncQueue.then(work)
    syncQueue = result.catch(() => {})
    return result
  }

  async function status() {
    const info = readMeta()
    const account = info.account
    const expiresAt = typeof info.expiresAt === 'number' ? info.expiresAt : undefined
    if (pending) {
      return {
        state: 'signing-in',
        ...(account ? { account } : {}),
        pending: pending.publicView,
      }
    }
    const access = await readSecret(ACCESS_SECRET)
    const refresh = await readSecret(REFRESH_SECRET)
    const hasTokens = Boolean(access || refresh)
    if (sessionExpired) {
      return {
        state: 'needs-sign-in',
        ...(account ? { account } : {}),
      }
    }
    if (!hasTokens) {
      return {
        state: 'signed-out',
        ...(account ? { account } : {}),
        ...(temporaryError ? { error: temporaryError } : {}),
      }
    }
    if (temporaryError) {
      return {
        state: 'temporarily-unavailable',
        ...(account ? { account } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        error: temporaryError,
      }
    }
    return {
      state: 'connected',
      ...(account ? { account } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    }
  }

  async function startDeviceSignIn() {
    closePending()
    sessionGen += 1
    const gen = sessionGen
    temporaryError = null
    const response = await send(`${issuerBase}/oauth2/device/code`, {
      method: 'POST',
      headers: formHeaders(),
      body: new URLSearchParams({
        client_id: clientId,
        scope: XAI_OAUTH_SCOPE,
        referrer: 'ds-bot',
      }).toString(),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`xAI device authorization failed (${response.status})${detail ? `: ${detail.slice(0, 160)}` : ''}`)
    }
    const device = await response.json()
    if (!device?.device_code || !device?.user_code || !device?.verification_uri) {
      throw new Error('xAI device authorization response was incomplete.')
    }
    const expiresInMs = positiveSecondsMs(device.expires_in, DEVICE_DEFAULT_EXPIRES_MS)
    const expiresAt = Date.now() + expiresInMs
    const controller = new AbortController()
    const publicView = {
      kind: 'device',
      userCode: String(device.user_code),
      verificationUri: String(device.verification_uri),
      verificationUriComplete: typeof device.verification_uri_complete === 'string'
        ? device.verification_uri_complete
        : String(device.verification_uri),
      expiresAt,
    }
    const timer = setTimeout(() => {
      if (pending === entry) closePending()
    }, expiresInMs + 5_000)
    timer.unref?.()
    const entry = {
      kind: 'device',
      gen,
      controller,
      publicView,
      timer,
    }
    pending = entry

    void (async () => {
      let intervalMs = Math.max(positiveSecondsMs(device.interval, DEVICE_DEFAULT_INTERVAL_MS), DEVICE_MIN_INTERVAL_MS)
      while (!disposed && pending === entry && Date.now() < expiresAt) {
        try {
          await wait(Math.min(intervalMs + DEVICE_SAFETY_MARGIN_MS, Math.max(50, expiresAt - Date.now())), controller.signal)
        } catch {
          return
        }
        if (disposed || pending !== entry || controller.signal.aborted) return
        let pollRes
        try {
          pollRes = await send(`${issuerBase}/oauth2/token`, {
            method: 'POST',
            headers: formHeaders(),
            body: new URLSearchParams({
              grant_type: DEVICE_GRANT_TYPE,
              client_id: clientId,
              device_code: String(device.device_code),
            }).toString(),
            signal: controller.signal,
          })
        } catch {
          continue
        }
        if (disposed || pending !== entry) return
        if (pollRes.ok) {
          const tokens = await pollRes.json().catch(() => null)
          if (tokens?.access_token) {
            closePending()
            try {
              const saved = await persistTokens(tokens, gen)
              if (saved) await synchronize(true).catch(() => {})
            } catch (error) {
              temporaryError = error?.message ?? 'Could not save xAI session.'
            }
          }
          return
        }
        const errBody = await pollRes.json().catch(() => ({}))
        const code = String(errBody?.error ?? '')
        if (code === 'authorization_pending') continue
        if (code === 'slow_down') {
          intervalMs += DEVICE_SLOW_DOWN_INCREMENT_MS
          continue
        }
        closePending()
        if (code === 'access_denied' || code === 'authorization_denied') {
          temporaryError = 'xAI sign-in was canceled.'
        } else if (code === 'expired_token') {
          temporaryError = 'xAI sign-in code expired. Try again.'
        } else {
          temporaryError = `xAI sign-in failed (${pollRes.status}).`
        }
        return
      }
      if (pending === entry) closePending()
    })()

    return status()
  }

  async function completeBrowserCode(entry, { code, state }) {
    if (!entry || pending !== entry) throw invalid('No browser sign-in is in progress.')
    if (!constantEqual(String(state ?? ''), entry.expectedState)) {
      throw invalid('Sign-in state mismatch. Start xAI sign-in again.')
    }
    const response = await send(`${issuerBase}/oauth2/token`, {
      method: 'POST',
      headers: formHeaders(),
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: entry.redirectUri,
        client_id: clientId,
        code_verifier: entry.verifier,
      }).toString(),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`xAI token exchange failed (${response.status})${detail ? `: ${detail.slice(0, 160)}` : ''}`)
    }
    const tokens = await response.json()
    closePending()
    const saved = await persistTokens(tokens, entry.gen)
    if (saved) await synchronize(true).catch(() => {})
    return status()
  }

  async function startBrowserSignIn() {
    closePending()
    sessionGen += 1
    const gen = sessionGen
    temporaryError = null

    const verifier = base64Url(randomBytes(48))
    const challenge = base64Url(createHash('sha256').update(verifier).digest())
    const expectedState = base64Url(randomBytes(24))
    const nonce = base64Url(randomBytes(24))

    let entry
    const server = createServer(async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (parsed.pathname !== XAI_OAUTH_REDIRECT_PATH) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const returnedState = parsed.searchParams.get('state') ?? ''
      if (!entry || pending !== entry || !constantEqual(returnedState, entry.expectedState)) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        res.end(callbackHtml({ ok: false, title: 'Sign-in could not be verified', body: 'Return to DS Bot and try signing in again.' }))
        return
      }
      const err = parsed.searchParams.get('error')
      if (err) {
        closePending()
        temporaryError = parsed.searchParams.get('error_description') || `xAI sign-in failed (${err}).`
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        res.end(callbackHtml({ ok: false, title: 'xAI sign-in canceled', body: 'You can close this tab and return to DS Bot.' }))
        return
      }
      const code = parsed.searchParams.get('code') ?? ''
      if (!code) {
        closePending()
        temporaryError = 'xAI sign-in callback was missing an authorization code.'
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        res.end(callbackHtml({ ok: false, title: 'xAI sign-in failed', body: 'Return to DS Bot and try again.' }))
        return
      }
      try {
        await completeBrowserCode(entry, { code, state: returnedState })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        res.end(callbackHtml({ ok: true, title: 'Signed in to xAI', body: 'You can close this tab and return to DS Bot.' }))
      } catch (error) {
        if (pending === entry) closePending()
        temporaryError = error?.message ?? 'xAI sign-in failed.'
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        res.end(callbackHtml({ ok: false, title: 'xAI sign-in failed', body: 'Return to DS Bot and try again.' }))
      }
    })

    const boundPort = await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(redirectPort, '127.0.0.1', () => {
        server.off('error', reject)
        resolve(server.address().port)
      })
    })
    const redirectUri = `http://127.0.0.1:${boundPort}${XAI_OAUTH_REDIRECT_PATH}`
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: XAI_OAUTH_SCOPE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: expectedState,
      nonce,
      plan: 'generic',
      referrer: 'ds-bot',
    })
    const url = `${issuerBase}/oauth2/authorize?${params.toString()}`
    const timer = setTimeout(() => {
      if (pending === entry) closePending()
    }, SIGN_IN_TIMEOUT_MS)
    timer.unref?.()
    entry = {
      kind: 'browser',
      gen,
      server,
      verifier,
      expectedState,
      redirectUri,
      publicView: { kind: 'browser', url },
      timer,
    }
    pending = entry
    return status()
  }

  async function signIn(body = {}) {
    if (rt.readOnly?.() !== undefined) throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    const method = body?.method === 'browser' ? 'browser' : 'device'
    if (method === 'browser') {
      try {
        return await startBrowserSignIn()
      } catch (error) {
        if (error?.code === 'EADDRINUSE') {
          return startDeviceSignIn()
        }
        throw error
      }
    }
    return startDeviceSignIn()
  }

  async function submitCode(body = {}) {
    if (rt.readOnly?.() !== undefined) throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    if (!pending || pending.kind !== 'browser') throw invalid('No browser sign-in is waiting for a code.')
    const input = String(body?.input ?? body?.code ?? '').trim()
    if (input === '') throw invalid('Paste the callback URL or authorization code.')
    let code = input
    let returnedState = pending.expectedState
    if (/^https?:\/\//i.test(input)) {
      let parsed
      try { parsed = new URL(input) } catch { throw invalid('Paste a valid callback URL or authorization code.') }
      code = parsed.searchParams.get('code') ?? ''
      returnedState = parsed.searchParams.get('state') ?? ''
    }
    if (code === '') throw invalid('The pasted address has no authorization code.')
    return completeBrowserCode(pending, { code, state: returnedState })
  }

  async function cancel() {
    if (pending) {
      sessionGen += 1
      closePending()
    }
    temporaryError = null
    return status()
  }

  async function signOut() {
    if (rt.readOnly?.() !== undefined) throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    closePending()
    sessionGen += 1
    refreshInFlight = null
    sessionExpired = false
    temporaryError = null

    const refresh = await readSecret(REFRESH_SECRET)
    let remoteRevocationConfirmed = false
    if (refresh) {
      try {
        const res = await send(`${issuerBase}/oauth2/revoke`, {
          method: 'POST',
          headers: formHeaders(),
          body: new URLSearchParams({
            token: refresh,
            token_type_hint: 'refresh_token',
            client_id: clientId,
          }).toString(),
          signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
        })
        remoteRevocationConfirmed = res.ok
      } catch {
        remoteRevocationConfirmed = false
      }
    } else {
      remoteRevocationConfirmed = true
    }

    await deleteSecret(ACCESS_SECRET)
    await deleteSecret(REFRESH_SECRET)
    const info = readMeta()
    meta = info.established ? { account: info.account, established: true, issuer: info.issuer } : {}
    writeMeta()
    await synchronize(false).catch(() => {})
    const next = await status()
    return { ...next, remoteRevocationConfirmed }
  }

  async function refreshModels() {
    return synchronize(true)
  }

  async function endpoint(name, body) {
    switch (name) {
      case 'xai-plan':
        return status()
      case 'xai-plan-sign-in':
        return signIn(body)
      case 'xai-plan-code':
        return submitCode(body)
      case 'xai-plan-cancel':
        return cancel()
      case 'xai-plan-sign-out':
        return signOut()
      case 'xai-plan-models':
        return refreshModels()
      default:
        throw invalid(`Unknown endpoint ${name}`)
    }
  }

  rt.ctx.effect(() => {
    disposed = false
    void (async () => {
      try {
        const current = await status()
        if (current.state === 'connected') await synchronize(false)
      } catch { /* keep boot non-fatal */ }
    })()
    return () => {
      disposed = true
      closePending()
      const activeRelay = relay
      relay = null
      relayInfo = null
      return activeRelay?.close?.()
    }
  }, 'ds-bot: xai-plan')

  Object.assign(rt, {
    xaiPlanEndpoint: endpoint,
    xaiPlanStatus: status,
    xaiPlanInternals: { ensureRelay, resolveAccessToken, synchronize, readMeta },
  })
}

export function xaiPlanRoutes(rt) {
  const forward = (name) => ({
    readOnly: name === 'xai-plan',
    handler: async ({ body }) => await rt.xaiPlanEndpoint(name, body),
  })
  return {
    'xai-plan': forward('xai-plan'),
    'xai-plan-sign-in': forward('xai-plan-sign-in'),
    'xai-plan-code': forward('xai-plan-code'),
    'xai-plan-cancel': forward('xai-plan-cancel'),
    'xai-plan-sign-out': forward('xai-plan-sign-out'),
    'xai-plan-models': forward('xai-plan-models'),
  }
}
