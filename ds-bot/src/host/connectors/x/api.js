// Official X Platform API v2 client (`https://api.x.com/2`) for the built-in X
// connector. Uses a user-provided Bearer Token stored in DS Bot's encrypted
// Secrets vault (`scope: []`), pins all requests strictly to `api.x.com` /
// `api.twitter.com` with redirects disabled so credentials never leak, and
// returns the exact normalized shapes consumed by X connector formatters.
import {
  DEFAULT_LIMIT,
  MAX_QUERY_LENGTH,
  clampLimit,
  normalizeHandle,
  normalizeHandleList,
  normalizePostTarget,
  validateDateRange,
} from './runner.js'

export const DEFAULT_X_API_BASE = 'https://api.x.com/2'
export const X_CONSOLE_URL = 'https://console.x.com'
export const X_BEARER_SECRET = 'CONNECTOR_X_BEARER_TOKEN'

const ALLOWED_API_HOSTS = new Set(['api.x.com', 'api.twitter.com'])
const API_TIMEOUT_MS = 20_000
const MAX_API_BODY_BYTES = 2 * 1024 * 1024
const MAX_TOKEN_LENGTH = 4096
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/

export function isPinnedXApiBase(raw) {
  if (typeof raw !== 'string' || raw.includes('\\')) return false
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
  return ALLOWED_API_HOSTS.has(parsed.hostname.toLowerCase())
}

export function validateBearerToken(raw) {
  if (typeof raw !== 'string') throw new Error('Paste your X Platform API Bearer Token first.')
  let token = raw.trim()
  if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, '').trim()
  if (token === '') throw new Error('Paste your X Platform API Bearer Token first.')
  if (token.length > MAX_TOKEN_LENGTH || !PRINTABLE_ASCII_RE.test(token)) {
    throw new Error('Invalid X Platform API Bearer Token.')
  }
  return token
}

function resolveApiBase(override) {
  if (typeof override === 'string' && override.trim() !== '') {
    const trimmed = override.trim().replace(/\/+$/, '')
    if (!isPinnedXApiBase(trimmed)) {
      throw new Error('X Platform API base URL must stay on api.x.com.')
    }
    return trimmed
  }
  return DEFAULT_X_API_BASE
}

function extractApiErrorDetail(payload, fallbackText = '') {
  if (payload && typeof payload === 'object') {
    if (typeof payload.detail === 'string' && payload.detail.trim() !== '') return payload.detail.trim()
    if (Array.isArray(payload.errors)) {
      for (const entry of payload.errors) {
        if (typeof entry?.message === 'string' && entry.message.trim() !== '') return entry.message.trim()
        if (typeof entry?.detail === 'string' && entry.detail.trim() !== '') return entry.detail.trim()
      }
    }
    if (typeof payload.title === 'string' && payload.title.trim() !== '') return payload.title.trim()
    if (typeof payload.error === 'string' && payload.error.trim() !== '') return payload.error.trim()
  }
  return String(fallbackText ?? '').trim().slice(0, 240)
}

function classifyXApiHttpError(status, payload, rawText) {
  const detail = extractApiErrorDetail(payload, rawText).slice(0, 240)
  if (status === 401) {
    return Object.assign(
      new Error('X Platform API rejected the Bearer Token. Update your token and reconnect.'),
      { code: 'x/needs-sign-in', status },
    )
  }
  if (status === 402) {
    return Object.assign(
      new Error(`X Platform API credits exhausted or billing required${detail ? `: ${detail}` : '.'}`),
      { code: 'x/quota', status },
    )
  }
  if (status === 403) {
    return Object.assign(
      new Error(`X Platform API refused the request${detail ? `: ${detail}` : '.'}`),
      { code: 'x/quota', status },
    )
  }
  if (status === 429) {
    return Object.assign(
      new Error(`X Platform API rate limit exceeded${detail ? `: ${detail}` : '. Try again shortly.'}`),
      { code: 'x/quota', status },
    )
  }
  return Object.assign(
    new Error(`X Platform API failed (HTTP ${status})${detail ? `: ${detail}` : '.'}`),
    { code: 'x/failed', status },
  )
}

async function readBoundedText(response, maxBytes = MAX_API_BODY_BYTES) {
  const headerLen = Number(response.headers?.get?.('content-length') ?? 0)
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    try { await response.body?.cancel?.() } catch {}
    throw Object.assign(new Error('X Platform API response exceeded the maximum size limit.'), { code: 'x/overflow' })
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error('X Platform API response exceeded the maximum size limit.'), { code: 'x/overflow' })
    }
    return text
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch {}
        throw Object.assign(new Error('X Platform API response exceeded the maximum size limit.'), { code: 'x/overflow' })
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function xApiGet(pathAndQuery, {
  token,
  apiBase,
  fetchImpl = fetch,
  signal,
  timeoutMs = API_TIMEOUT_MS,
  allowStatus = null,
} = {}) {
  const safeToken = validateBearerToken(token)
  const base = resolveApiBase(apiBase)
  const url = `${base}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`
  if (!isPinnedXApiBase(url)) {
    throw new Error('X Platform API URL must stay on api.x.com.')
  }
  const timer = AbortSignal.timeout(timeoutMs)
  const reqSignal = signal ? AbortSignal.any([signal, timer]) : timer
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${safeToken}`,
        accept: 'application/json',
        'user-agent': 'ds-bot-x-connector/1.0',
      },
      signal: reqSignal,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
    }
    if (timer.aborted || error?.name === 'TimeoutError') {
      throw Object.assign(new Error('X Platform API request timed out.'), { code: 'x/timeout' })
    }
    throw Object.assign(new Error(`Could not reach X Platform API: ${error?.message ?? String(error)}`), { code: 'x/failed' })
  }

  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel?.() } catch {}
    throw Object.assign(new Error('Refused unexpected redirect from X Platform API.'), { code: 'x/failed' })
  }

  const rawText = await readBoundedText(response)
  let payload = null
  if (rawText.trim() !== '') {
    try { payload = JSON.parse(rawText) } catch { payload = null }
  }

  if (allowStatus && allowStatus.has(response.status)) {
    return { status: response.status, ok: response.ok, payload, rawText }
  }
  if (!response.ok) {
    throw classifyXApiHttpError(response.status, payload, rawText)
  }
  return { status: response.status, ok: true, payload: payload ?? {}, rawText }
}

function formatMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object') return ''
  const parts = []
  if (Number.isFinite(metrics.like_count)) parts.push(`${metrics.like_count} likes`)
  if (Number.isFinite(metrics.retweet_count)) parts.push(`${metrics.retweet_count} reposts`)
  if (Number.isFinite(metrics.reply_count)) parts.push(`${metrics.reply_count} replies`)
  return parts.join(' · ')
}

function formatCount(value) {
  return Number.isFinite(value) ? Number(value).toLocaleString('en-US') : ''
}

function formatIsoDate(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const match = raw.match(/^\d{4}-\d{2}-\d{2}/)
  return match ? match[0] : raw.trim()
}

function usersById(includes) {
  const map = new Map()
  for (const user of Array.isArray(includes?.users) ? includes.users : []) {
    if (user && typeof user.id === 'string') map.set(user.id, user)
  }
  return map
}

function mapTweet(tweet, usersMap, fallbackHandle = '') {
  const authorObj = tweet?.author_id ? usersMap.get(tweet.author_id) : null
  const handle = String(authorObj?.username || fallbackHandle || '').replace(/^@+/, '')
  const author = String(authorObj?.name || '').trim()
  const id = String(tweet?.id ?? '').trim()
  const url = id ? (handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`) : ''
  return {
    author,
    handle,
    text: String(tweet?.text ?? '').trim(),
    url,
    date: formatIsoDate(tweet?.created_at),
    metrics: formatMetrics(tweet?.public_metrics),
  }
}

export async function verifyXApiToken({ token, apiBase, fetchImpl = fetch, signal } = {}) {
  const safeToken = validateBearerToken(token)
  // Try /users/me first (succeeds for OAuth 2.0 user tokens and identifies @username;
  // App-Only Bearer Tokens receive HTTP 403 and fall through to /users/by/username/X).
  const me = await xApiGet('/users/me?user.fields=username,name', {
    token: safeToken,
    apiBase,
    fetchImpl,
    signal,
    allowStatus: new Set([403]),
  })
  if (me.ok && typeof me.payload?.data?.username === 'string' && me.payload.data.username.trim() !== '') {
    return { ok: true, account: `@${me.payload.data.username.trim()}`, authType: 'oauth2-user' }
  }
  const appCheck = await xApiGet('/users/by/username/X?user.fields=username', {
    token: safeToken,
    apiBase,
    fetchImpl,
    signal,
  })
  if (!appCheck.ok || !appCheck.payload?.data?.id) {
    throw Object.assign(new Error('X Platform API verification returned an unexpected response.'), { code: 'x/failed' })
  }
  return { ok: true, account: 'X Platform API', authType: 'app-bearer' }
}

export async function searchPostsViaApi({
  token,
  query,
  handles,
  excludedHandles,
  fromDate,
  toDate,
  limit = DEFAULT_LIMIT,
  sort = 'latest',
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const cleanQuery = String(query ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (cleanQuery.length > MAX_QUERY_LENGTH) {
    throw new Error(`Query exceeds maximum length of ${MAX_QUERY_LENGTH} characters.`)
  }
  const cleanHandles = normalizeHandleList(handles, 'handles')
  const cleanExcluded = normalizeHandleList(excludedHandles, 'excluded_handles')
  if (cleanHandles.length > 0 && cleanExcluded.length > 0) {
    throw new Error('handles and excluded_handles cannot be used together.')
  }
  if (cleanQuery === '' && cleanHandles.length === 0) {
    throw new Error('Provide a search query or at least one X handle.')
  }
  const dates = validateDateRange(fromDate, toDate)
  const safeLimit = clampLimit(limit, DEFAULT_LIMIT)
  const safeSort = sort === 'top' ? 'top' : 'latest'

  const exprParts = []
  if (cleanQuery !== '') exprParts.push(cleanQuery)
  if (cleanHandles.length === 1) exprParts.push(`from:${cleanHandles[0]}`)
  else if (cleanHandles.length > 1) exprParts.push(`(${cleanHandles.map(h => `from:${h}`).join(' OR ')})`)
  for (const h of cleanExcluded) exprParts.push(`-from:${h}`)

  const params = new URLSearchParams({
    query: exprParts.join(' '),
    max_results: String(Math.max(10, Math.min(30, safeLimit))),
    sort_order: safeSort === 'top' ? 'relevancy' : 'recency',
    'tweet.fields': 'created_at,public_metrics,author_id,conversation_id',
    expansions: 'author_id',
    'user.fields': 'name,username,verified',
  })
  if (dates.from) params.set('start_time', `${dates.from}T00:00:00Z`)
  if (dates.to) params.set('end_time', `${dates.to}T23:59:59Z`)

  const res = await xApiGet(`/tweets/search/recent?${params.toString()}`, { token, apiBase, fetchImpl, signal })
  const usersMap = usersById(res.payload?.includes)
  const rawTweets = Array.isArray(res.payload?.data) ? res.payload.data.slice(0, safeLimit) : []
  const posts = rawTweets.map(tweet => mapTweet(tweet, usersMap))
  const citations = posts.map(p => p.url).filter(Boolean)
  const summary = posts.length > 0
    ? `Found ${posts.length} public X post${posts.length === 1 ? '' : 's'} via X Platform API.`
    : `No matching recent public X posts found for "${cleanQuery || cleanHandles.join(', ')}".`
  return {
    data: { summary, posts, citations },
    meta: { query: cleanQuery, handles: cleanHandles, limit: safeLimit, sort: safeSort },
  }
}

export async function getUserViaApi({
  token,
  handle,
  includeRecentPosts = true,
  limit = 5,
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const cleanHandle = normalizeHandle(handle)
  const safeLimit = clampLimit(limit, 5)
  const userParams = new URLSearchParams({
    'user.fields': 'name,username,description,public_metrics,verified,created_at',
  })
  const userRes = await xApiGet(`/users/by/username/${encodeURIComponent(cleanHandle)}?${userParams.toString()}`, {
    token,
    apiBase,
    fetchImpl,
    signal,
  })
  const user = userRes.payload?.data
  if (!user || typeof user.id !== 'string') {
    const detail = extractApiErrorDetail(userRes.payload)
    return {
      data: {
        handle: cleanHandle,
        url: `https://x.com/${cleanHandle}`,
        summary: detail || `No public X profile found for @${cleanHandle}.`,
        recent_posts: [],
        citations: [],
      },
      meta: { handle: cleanHandle },
    }
  }

  let recentPosts = []
  if (includeRecentPosts) {
    const tweetParams = new URLSearchParams({
      max_results: String(Math.max(5, Math.min(30, safeLimit))),
      'tweet.fields': 'created_at,public_metrics',
    })
    const tweetsRes = await xApiGet(`/users/${encodeURIComponent(user.id)}/tweets?${tweetParams.toString()}`, {
      token,
      apiBase,
      fetchImpl,
      signal,
      allowStatus: new Set([403]),
    })
    if (tweetsRes.ok && Array.isArray(tweetsRes.payload?.data)) {
      const usersMap = new Map([[user.id, user]])
      recentPosts = tweetsRes.payload.data.slice(0, safeLimit).map(t => mapTweet(t, usersMap, user.username))
    }
  }

  const profileUrl = `https://x.com/${user.username || cleanHandle}`
  const citations = [profileUrl, ...recentPosts.map(p => p.url).filter(Boolean)]
  return {
    data: {
      handle: user.username || cleanHandle,
      name: String(user.name ?? ''),
      bio: String(user.description ?? ''),
      followers: formatCount(user.public_metrics?.followers_count),
      following: formatCount(user.public_metrics?.following_count),
      verified: user.verified === true,
      url: profileUrl,
      summary: '',
      recent_posts: recentPosts,
      citations,
    },
    meta: { handle: cleanHandle },
  }
}

export async function getThreadViaApi({
  token,
  urlOrId,
  maxReplies = 15,
  apiBase,
  fetchImpl = fetch,
  signal,
} = {}) {
  const target = normalizePostTarget(urlOrId)
  const safeMax = clampLimit(maxReplies, 15)
  const postParams = new URLSearchParams({
    'tweet.fields': 'created_at,public_metrics,author_id,conversation_id',
    expansions: 'author_id',
    'user.fields': 'name,username,verified',
  })
  const rootRes = await xApiGet(`/tweets/${encodeURIComponent(target.id)}?${postParams.toString()}`, {
    token,
    apiBase,
    fetchImpl,
    signal,
  })
  const root = rootRes.payload?.data
  if (!root || typeof root.id !== 'string') {
    const detail = extractApiErrorDetail(rootRes.payload)
    return {
      data: {
        url: target.url,
        summary: detail || `Post ${target.id} was not found or is not public.`,
        posts: [],
        citations: [],
      },
      meta: target,
    }
  }

  const rootUsers = usersById(rootRes.payload?.includes)
  const rootMapped = mapTweet(root, rootUsers, target.handle ?? '')
  const posts = [rootMapped]
  const seenIds = new Set([root.id])
  let note = ''

  if (safeMax > 1) {
    const convId = String(root.conversation_id || root.id)
    const replyParams = new URLSearchParams({
      query: `conversation_id:${convId}`,
      max_results: String(Math.max(10, Math.min(30, safeMax))),
      'tweet.fields': 'created_at,public_metrics,author_id',
      expansions: 'author_id',
      'user.fields': 'name,username',
    })
    const repliesRes = await xApiGet(`/tweets/search/recent?${replyParams.toString()}`, {
      token,
      apiBase,
      fetchImpl,
      signal,
      allowStatus: new Set([400, 403]),
    })
    if (repliesRes.ok && Array.isArray(repliesRes.payload?.data)) {
      const replyUsers = usersById(repliesRes.payload?.includes)
      const chronological = [...repliesRes.payload.data].reverse()
      for (const item of chronological) {
        if (!item?.id || seenIds.has(item.id)) continue
        seenIds.add(item.id)
        posts.push(mapTweet(item, replyUsers))
        if (posts.length >= safeMax) break
      }
    } else if (!repliesRes.ok) {
      note = 'Replies could not be fetched via recent search (the conversation may be older than 7 days).'
    }
  }

  const citations = posts.map(p => p.url).filter(Boolean)
  return {
    data: {
      author: rootMapped.author,
      handle: rootMapped.handle,
      url: rootMapped.url || target.url,
      summary: note,
      posts,
      citations,
    },
    meta: target,
  }
}
