// Headless Grok Build CLI runner for the built-in X connector.
// Runs single-turn `grok -p` queries in an isolated empty temp directory with
// local filesystem/shell/web tools disabled so only xAI's backend `x_search`
// runs and no local workspace files are ever touched.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanEnv,
  findExecutable,
  launchOf,
  probeSignIn,
  probeVersion,
  runProbeCommand,
} from '../../local-agents/discover.js'

export const GROK_INSTALL_URL = 'https://grok.com/product/build'
export const DEFAULT_QUERY_TIMEOUT_MS = 120_000
export const MAX_QUERY_OUTPUT_BYTES = 4 * 1024 * 1024
export const MAX_HANDLES = 20
export const MAX_LIMIT = 30
export const DEFAULT_LIMIT = 10

// Local and non-X tools disabled on every headless X connector invocation so
// the child only executes server-side x_search and never touches disk or shell.
export const DISALLOWED_LOCAL_TOOLS = [
  'bash',
  'run_terminal_cmd',
  'read_file',
  'write_file',
  'search_replace',
  'edit',
  'list_dir',
  'grep',
  'glob',
  'web_fetch',
  'web_search',
  'task',
  'monitor',
  'scheduler',
  'image_gen',
  'video_gen',
  'lsp',
  'memory_search',
  'memory_get',
].join(',')

const X_RULES = [
  'You are acting solely as a read-only X (Twitter) public data lookup backend.',
  'Use your built-in X search tool (x_search) to retrieve real public X posts, profiles, or threads.',
  'Never fabricate tweets, handles, timestamps, URLs, or metrics. Only include items grounded in actual X search results.',
  'If no matching public X posts or profiles are found, return empty arrays and explain concisely in summary.',
  'Return only valid JSON matching the requested schema.',
].join(' ')

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/
const X_URL_RE = /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[^\s)>\]"']+/gi
const STATUS_ID_RE = /(?:https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/(?:[^/\s]+\/status|i\/web\/status)\/|^)(\d{5,25})(?:[/?#].*|$)/i

const SEARCH_POSTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    posts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          author: { type: 'string' },
          handle: { type: 'string' },
          text: { type: 'string' },
          url: { type: 'string' },
          date: { type: 'string' },
          metrics: { type: 'string' },
        },
        required: ['handle', 'text', 'url'],
      },
    },
    citations: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'posts', 'citations'],
}

const GET_USER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    handle: { type: 'string' },
    name: { type: 'string' },
    bio: { type: 'string' },
    followers: { type: 'string' },
    following: { type: 'string' },
    verified: { type: 'boolean' },
    url: { type: 'string' },
    summary: { type: 'string' },
    recent_posts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          url: { type: 'string' },
          date: { type: 'string' },
        },
        required: ['text', 'url'],
      },
    },
    citations: { type: 'array', items: { type: 'string' } },
  },
  required: ['handle', 'summary', 'recent_posts', 'citations'],
}

const GET_THREAD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    author: { type: 'string' },
    handle: { type: 'string' },
    url: { type: 'string' },
    summary: { type: 'string' },
    posts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          author: { type: 'string' },
          handle: { type: 'string' },
          text: { type: 'string' },
          date: { type: 'string' },
          url: { type: 'string' },
        },
        required: ['handle', 'text'],
      },
    },
    citations: { type: 'array', items: { type: 'string' } },
  },
  required: ['url', 'summary', 'posts', 'citations'],
}

export function normalizeHandle(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^@+/, '')
  if (!HANDLE_RE.test(cleaned)) {
    throw new Error(`Invalid X handle "${String(raw ?? '').trim()}". Use 1-15 letters, digits, or underscores.`)
  }
  return cleaned
}

export function normalizeHandleList(raw, fieldName) {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/)
  const out = []
  const seen = new Set()
  for (const item of list) {
    const trimmed = String(item ?? '').trim()
    if (trimmed === '') continue
    const handle = normalizeHandle(trimmed)
    const lower = handle.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(handle)
  }
  if (out.length > MAX_HANDLES) {
    throw new Error(`${fieldName} supports at most ${MAX_HANDLES} handles.`)
  }
  return out
}

export function validateDate(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined
  const text = String(raw).trim()
  if (text === '') return undefined
  if (!DATE_RE.test(text)) {
    throw new Error(`${fieldName} must use YYYY-MM-DD format (got "${text}").`)
  }
  const parsed = new Date(`${text}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new Error(`${fieldName} is not a valid calendar date (got "${text}").`)
  }
  return text
}

export function validateDateRange(fromRaw, toRaw) {
  const fromDate = validateDate(fromRaw, 'from_date')
  const toDate = validateDate(toRaw, 'to_date')
  if (fromDate && toDate && fromDate > toDate) {
    throw new Error(`from_date (${fromDate}) must be on or before to_date (${toDate}).`)
  }
  return { fromDate, toDate }
}

export function clampLimit(raw, fallback = DEFAULT_LIMIT) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(MAX_LIMIT, Math.round(n)))
}

export function normalizePostTarget(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error('Provide an X post URL or numeric post ID.')
  const match = STATUS_ID_RE.exec(text)
  if (!match) {
    throw new Error('Provide a valid x.com/twitter.com status URL or numeric post ID.')
  }
  const id = match[1]
  const canonicalUrl = /^https?:\/\//i.test(text) ? text : `https://x.com/i/web/status/${id}`
  return { id, url: canonicalUrl }
}

export function buildSearchPostsQuery({
  query,
  handles,
  excludedHandles,
  fromDate,
  toDate,
  limit = DEFAULT_LIMIT,
  sort = 'latest',
} = {}) {
  const q = String(query ?? '').trim()
  const allowed = normalizeHandleList(handles, 'handles')
  const excluded = normalizeHandleList(excludedHandles, 'excluded_handles')
  if (q === '' && allowed.length === 0) {
    throw new Error('Provide a search query or at least one X handle.')
  }
  if (allowed.length > 0 && excluded.length > 0) {
    throw new Error('Cannot set both handles and excluded_handles at the same time.')
  }
  const dates = validateDateRange(fromDate, toDate)
  const maxPosts = clampLimit(limit, DEFAULT_LIMIT)
  const order = sort === 'top' ? 'top' : 'latest'
  const lines = [
    `Search public X (Twitter) posts using x_search and return up to ${maxPosts} matching posts sorted by ${order}.`,
  ]
  if (q !== '') lines.push(`Query: ${q}`)
  if (allowed.length > 0) lines.push(`Only include posts from these handles: ${allowed.map(h => `@${h}`).join(', ')}`)
  if (excluded.length > 0) lines.push(`Exclude posts from these handles: ${excluded.map(h => `@${h}`).join(', ')}`)
  if (dates.fromDate) lines.push(`From date (inclusive): ${dates.fromDate}`)
  if (dates.toDate) lines.push(`To date (inclusive): ${dates.toDate}`)
  lines.push('Include direct https://x.com/... URLs in each post and in citations.')
  return {
    prompt: lines.join('\n'),
    schema: SEARCH_POSTS_SCHEMA,
    meta: { query: q, handles: allowed, excludedHandles: excluded, ...dates, limit: maxPosts, sort: order },
  }
}

export function buildGetUserQuery({ handle, includeRecentPosts = true, limit = 5 } = {}) {
  const clean = normalizeHandle(handle)
  const maxPosts = includeRecentPosts ? clampLimit(limit, 5) : 0
  const lines = [
    `Look up the public X (Twitter) profile for @${clean} using x_search (x_user_search / x_keyword_search).`,
    'Return their display name, handle, bio, follower/following counts if available, verified status, profile URL (https://x.com/' + clean + '), and a concise summary.',
  ]
  if (maxPosts > 0) {
    lines.push(`Also include up to ${maxPosts} of their most recent public posts with text, date, and direct https://x.com/... URLs.`)
  } else {
    lines.push('Return an empty recent_posts array.')
  }
  return {
    prompt: lines.join('\n'),
    schema: GET_USER_SCHEMA,
    meta: { handle: clean, includeRecentPosts: maxPosts > 0, limit: maxPosts },
  }
}

export function buildGetThreadQuery({ urlOrId, maxReplies = 15 } = {}) {
  const target = normalizePostTarget(urlOrId)
  const cap = clampLimit(maxReplies, 15)
  const lines = [
    `Fetch the public X (Twitter) post and thread for ${target.url} (status ID ${target.id}) using x_search (x_thread_fetch).`,
    `Return the root post and up to ${cap} connected thread posts or notable replies in chronological order, plus a concise summary and citations.`,
  ]
  return {
    prompt: lines.join('\n'),
    schema: GET_THREAD_SCHEMA,
    meta: { ...target, maxReplies: cap },
  }
}

export function extractXUrls(text) {
  if (typeof text !== 'string' || text === '') return []
  const seen = new Set()
  const urls = []
  for (const match of text.matchAll(X_URL_RE)) {
    const cleaned = match[0].replace(/[.,;:!?]+$/, '')
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      urls.push(cleaned)
    }
  }
  return urls
}

function tryParseJsonText(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  try { return JSON.parse(trimmed) } catch {}
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()) } catch {}
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)) } catch {}
  }
  return undefined
}

export function parseGrokJsonOutput(stdout) {
  const raw = String(stdout ?? '').trim()
  if (raw === '') throw new Error('Grok CLI returned empty output.')

  // grok-build `--output-format json` writes a single JSON object (or an error
  // line `{"type":"error","message":"..."}`). If extra diagnostic lines precede
  // the JSON object, fall back to scanning JSON objects from the end.
  let envelope = tryParseJsonText(raw)
  if (envelope === undefined) {
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = tryParseJsonText(lines[i])
      if (candidate !== undefined && typeof candidate === 'object') {
        envelope = candidate
        break
      }
    }
  }
  if (envelope === undefined || typeof envelope !== 'object' || envelope === null) {
    return {
      data: { summary: raw, citations: extractXUrls(raw) },
      text: raw,
      citations: extractXUrls(raw),
      structured: false,
    }
  }
  if (envelope.type === 'error' || envelope.is_error === true) {
    const message = String(envelope.message ?? envelope.error ?? 'Grok CLI returned an error.').trim()
    throw new Error(message || 'Grok CLI returned an error.')
  }

  const structured = envelope.structured_output ?? envelope.structuredOutput
  const text = typeof envelope.text === 'string'
    ? envelope.text
    : typeof envelope.result === 'string'
      ? envelope.result
      : ''

  if (structured !== undefined && structured !== null && typeof structured === 'object') {
    const citations = collectCitations(structured, text)
    return {
      data: { ...structured, citations },
      text,
      citations,
      structured: true,
      usage: envelope.usage,
      sessionId: envelope.sessionId ?? envelope.session_id,
    }
  }

  const parsedFromText = tryParseJsonText(text)
  if (parsedFromText !== undefined && parsedFromText !== null && typeof parsedFromText === 'object' && !Array.isArray(parsedFromText)) {
    const citations = collectCitations(parsedFromText, text)
    return {
      data: { ...parsedFromText, citations },
      text,
      citations,
      structured: true,
      usage: envelope.usage,
      sessionId: envelope.sessionId ?? envelope.session_id,
    }
  }

  const fallbackText = text || raw
  const citations = extractXUrls(fallbackText)
  return {
    data: { summary: fallbackText, citations },
    text: fallbackText,
    citations,
    structured: false,
    usage: envelope.usage,
    sessionId: envelope.sessionId ?? envelope.session_id,
  }
}

function collectCitations(obj, text) {
  const seen = new Set()
  const out = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (!/^https?:\/\//i.test(trimmed) || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  for (const url of Array.isArray(obj.citations) ? obj.citations : []) add(url)
  for (const post of Array.isArray(obj.posts) ? obj.posts : []) add(post?.url)
  for (const post of Array.isArray(obj.recent_posts) ? obj.recent_posts : []) add(post?.url)
  add(obj.url)
  for (const url of extractXUrls(text)) add(url)
  return out
}

export function buildGrokArgs({ prompt, schema, model, legacy = false } = {}) {
  const args = [
    '-p', String(prompt ?? ''),
    '--output-format', 'json',
    '--disallowed-tools', DISALLOWED_LOCAL_TOOLS,
    '--disable-web-search',
    '--max-turns', '1',
    '--rules', X_RULES,
  ]
  if (!legacy) {
    args.push('--no-wait-for-background')
    if (schema) args.push('--json-schema', JSON.stringify(schema))
  }
  if (typeof model === 'string' && model.trim() !== '') {
    args.push('-m', model.trim())
  }
  return args
}

function isUnknownFlagFailure(result) {
  const combined = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`
  return /unexpected argument|unrecognized option|unknown option|unknown flag/i.test(combined)
}

export function classifyGrokError(result) {
  if (result?.aborted) return Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
  if (result?.timedOut) return Object.assign(new Error('X query timed out while waiting for Grok CLI.'), { code: 'x/timeout' })
  const combined = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`.trim()
  if (/401|unauthorized|not signed in|login required|please sign in|grok login|expired.*token|invalid_grant/i.test(combined)) {
    return Object.assign(new Error('Grok CLI session expired or is not signed in. Run `grok login` and try again.'), { code: 'x/needs-sign-in' })
  }
  if (/403|forbidden|subscription|quota|rate limit|429/i.test(combined)) {
    return Object.assign(new Error(`Grok CLI refused the request: ${combined.slice(0, 240)}`), { code: 'x/quota' })
  }
  const detail = combined || result?.error?.message || `exit code ${result?.code ?? 'unknown'}`
  return Object.assign(new Error(`Grok CLI failed: ${detail.slice(0, 300)}`), { code: 'x/failed' })
}

export async function probeGrokCli({
  command,
  env = process.env,
  platform = process.platform,
  signal,
  find = findExecutable,
  versionProbe = probeVersion,
  signInProbe = probeSignIn,
} = {}) {
  const target = typeof command === 'string' && command.trim() !== '' ? command.trim() : 'grok'
  const executable = find(target, { platform, env })
  if (!executable) {
    return {
      installed: false,
      executable: null,
      version: null,
      signedIn: false,
      error: `Grok CLI (${target}) was not found on PATH.`,
    }
  }
  const childEnv = cleanEnv()
  const [version, signedIn] = await Promise.all([
    versionProbe(executable, ['--version'], childEnv, { signal }).catch(() => null),
    signInProbe(executable, { grokAuth: true }, { platform, env, signal }).catch(() => null),
  ])
  return {
    installed: true,
    executable,
    version: version ?? null,
    signedIn: signedIn === true,
    error: signedIn === true ? undefined : 'Grok CLI is not signed in. Run `grok login` in your terminal, then retry.',
  }
}

export async function runGrokHeadless({
  executable,
  prompt,
  schema,
  model,
  timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
  signal,
  env = cleanEnv(),
  platform = process.platform,
  runCommand = runProbeCommand,
  launch = launchOf,
} = {}) {
  if (!executable) {
    throw Object.assign(new Error('Grok CLI is not installed.'), { code: 'x/not-installed' })
  }
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-x-'))
  try {
    const execOnce = async (legacy) => {
      const args = buildGrokArgs({ prompt, schema, model, legacy })
      const resolved = launch(executable, args, { platform })
      return runCommand(resolved.file, resolved.args, {
        env,
        timeoutMs,
        maxOutputBytes: MAX_QUERY_OUTPUT_BYTES,
        signal,
        spawnOptions: { cwd },
      })
    }

    let result = await execOnce(false)
    if (!result.ok && !result.aborted && !result.timedOut && isUnknownFlagFailure(result)) {
      result = await execOnce(true)
    }
    if (!result.ok) {
      throw classifyGrokError(result)
    }
    return parseGrokJsonOutput(result.stdout)
  } finally {
    try { rmSync(cwd, { recursive: true, force: true }) } catch {}
  }
}
