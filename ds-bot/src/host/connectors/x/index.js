// Built-in X connector backed by headless Grok Build CLI (`grok -p`).
// Exposes read-only Bot team tools (x_search_posts, x_get_user, x_get_thread)
// only while connected and ready, with per-Bot offFor gating via `x_` prefix
// and bounded concurrency.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from '../../tools.js'
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  GROK_INSTALL_URL,
  buildGetThreadQuery,
  buildGetUserQuery,
  buildSearchPostsQuery,
  probeGrokCli,
  runGrokHeadless,
} from './runner.js'

const MAX_CONCURRENT_QUERIES = 3
const X_TOOLS_COUNT = 3
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,120}$/

function formatPosts(data, meta) {
  const lines = []
  if (data.summary) lines.push(data.summary)
  const posts = Array.isArray(data.posts) ? data.posts : []
  if (posts.length > 0) {
    lines.push('')
    for (const post of posts) {
      const handle = post.handle ? `@${String(post.handle).replace(/^@+/, '')}` : ''
      const author = post.author && post.author !== handle ? `${post.author} (${handle})` : (handle || post.author || 'Unknown')
      const head = [author, post.date].filter(Boolean).join(' · ')
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const tail = [post.metrics, post.url].filter(Boolean).join(' | ')
      lines.push(`- ${head}: ${body}${tail ? `\n  ${tail}` : ''}`)
    }
  } else if (!data.summary) {
    lines.push(`No matching public X posts found for "${meta.query || meta.handles.join(', ')}".`)
  }
  const citations = Array.isArray(data.citations) ? data.citations : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(url => `- ${url}`))
  }
  return lines.join('\n').trim()
}

function formatUser(data, meta) {
  const handle = `@${String(data.handle || meta.handle).replace(/^@+/, '')}`
  const title = data.name ? `${data.name} (${handle})` : handle
  const lines = [title]
  if (data.url) lines.push(`URL: ${data.url}`)
  if (data.bio) lines.push(`Bio: ${data.bio}`)
  const stats = [
    data.followers ? `Followers: ${data.followers}` : '',
    data.following ? `Following: ${data.following}` : '',
    data.verified === true ? 'Verified' : '',
  ].filter(Boolean)
  if (stats.length > 0) lines.push(stats.join(' · '))
  if (data.summary) lines.push('', data.summary)
  const posts = Array.isArray(data.recent_posts) ? data.recent_posts : []
  if (posts.length > 0) {
    lines.push('', 'Recent posts:')
    for (const post of posts) {
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const metaParts = [post.date, post.url].filter(Boolean).join(' | ')
      lines.push(`- ${body}${metaParts ? `\n  ${metaParts}` : ''}`)
    }
  }
  const citations = Array.isArray(data.citations) ? data.citations : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(url => `- ${url}`))
  }
  return lines.join('\n').trim()
}

function formatThread(data, meta) {
  const lines = []
  const author = data.author || (data.handle ? `@${String(data.handle).replace(/^@+/, '')}` : '')
  if (author) lines.push(`Thread by ${author}`)
  lines.push(`URL: ${data.url || meta.url}`)
  if (data.summary) lines.push('', data.summary)
  const posts = Array.isArray(data.posts) ? data.posts : []
  if (posts.length > 0) {
    lines.push('', 'Posts:')
    posts.forEach((post, index) => {
      const handle = post.handle ? `@${String(post.handle).replace(/^@+/, '')}` : ''
      const who = post.author && post.author !== handle ? `${post.author} (${handle})` : (handle || post.author || `#${index + 1}`)
      const head = [who, post.date].filter(Boolean).join(' · ')
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      lines.push(`${index + 1}. ${head}: ${body}${post.url ? `\n   ${post.url}` : ''}`)
    })
  }
  const citations = Array.isArray(data.citations) ? data.citations : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(url => `- ${url}`))
  }
  return lines.join('\n').trim()
}

export function install(rt, host) {
  const { state } = rt
  const config = rt.config?.xConnector ?? {}
  const probeFn = config.probe ?? probeGrokCli
  const runFn = config.run ?? runGrokHeadless
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_QUERY_TIMEOUT_MS
  const maxConcurrent = Number.isInteger(config.maxConcurrent) && config.maxConcurrent > 0
    ? config.maxConcurrent
    : MAX_CONCURRENT_QUERIES

  let disposed = false
  let disposeController = new AbortController()
  let lastProbe = null
  let probeInFlight = null
  let activeQueries = 0
  const waiters = []
  let toolsOn = false

  const saved = () => state.connectors?.x
  const isEnabled = () => saved()?.enabled === true
  const modelOf = () => {
    const raw = saved()?.model
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }
  const commandOf = () => {
    const raw = saved()?.command
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }

  async function acquireSlot(signal) {
    if (activeQueries < maxConcurrent) {
      activeQueries += 1
      return
    }
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' }))
      }
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          activeQueries += 1
          resolve()
        },
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(entry)
    })
  }

  function releaseSlot() {
    activeQueries = Math.max(0, activeQueries - 1)
    const next = waiters.shift()
    if (next) next.resolve()
  }

  async function refreshProbe({ force = false } = {}) {
    if (disposed) return lastProbe
    if (!force && probeInFlight) return probeInFlight
    const task = (async () => {
      const next = await probeFn({
        command: commandOf(),
        signal: disposeController.signal,
      })
      if (!disposed) {
        lastProbe = { ...next, checkedAt: Date.now() }
        syncTools()
      }
      return lastProbe
    })().finally(() => {
      if (probeInFlight === task) probeInFlight = null
    })
    probeInFlight = task
    return task
  }

  function currentState() {
    if (!isEnabled()) return { state: 'off' }
    if (lastProbe === null) return { state: 'connecting' }
    if (!lastProbe.installed) {
      return {
        state: 'error',
        error: lastProbe.error || 'Grok CLI is not installed. Install it from grok.com/product/build and try again.',
      }
    }
    if (!lastProbe.signedIn) {
      return {
        state: 'needs-sign-in',
        error: lastProbe.error || 'Grok CLI is not signed in. Run `grok login` in your terminal, then retry.',
      }
    }
    return { state: 'ready' }
  }

  const isReady = () => currentState().state === 'ready'

  async function executeQuery(exec, buildQuery, formatter) {
    await rt.load()
    const self = rt.selfOf(exec.agent?.id)
    const bot = rt.botOf(self)
    if (!bot) return 'Only Bots on the team can use X connector tools.'
    if (!isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
    if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
    const probe = lastProbe?.installed && lastProbe?.signedIn ? lastProbe : await refreshProbe({ force: true })
    if (!probe?.installed) return 'Grok CLI is not installed on this computer. Ask the user to install it from grok.com/product/build.'
    if (!probe.signedIn) return 'Grok CLI is not signed in. Ask the user to run `grok login` and retry X in Settings → Connectors.'

    const built = buildQuery()
    const combined = exec.signal
      ? AbortSignal.any([disposeController.signal, exec.signal])
      : disposeController.signal
    await acquireSlot(combined)
    try {
      const result = await runFn({
        executable: probe.executable,
        prompt: built.prompt,
        schema: built.schema,
        model: modelOf(),
        timeoutMs,
        signal: combined,
      })
      return formatter(result.data, built.meta)
    } catch (error) {
      if (error?.code === 'x/needs-sign-in') {
        lastProbe = { ...probe, signedIn: false, error: error.message, checkedAt: Date.now() }
        syncTools()
      }
      throw new Error(host.reason(error))
    } finally {
      releaseSlot()
    }
  }

  const tools = [
    defineTool({
      name: 'x_search_posts',
      description: 'Search public X (Twitter) posts via headless Grok CLI. Supports keyword/topic queries, target handles, excluded handles, and YYYY-MM-DD date filters. Read-only.',
      parameters: {
        query: { type: 'string', description: 'Keywords or topic to search on X' },
        handles: { type: 'array', items: { type: 'string' }, description: 'Only include posts from these X handles (without @, max 20)' },
        excluded_handles: { type: 'array', items: { type: 'string' }, description: 'Exclude posts from these X handles (mutually exclusive with handles, max 20)' },
        from_date: { type: 'string', description: 'Start date (inclusive), YYYY-MM-DD' },
        to_date: { type: 'string', description: 'End date (inclusive), YYYY-MM-DD' },
        limit: { type: 'number', description: 'Max posts to return (1-30, default 10)' },
        sort: { type: 'string', description: 'Sort order: "latest" (default) or "top"' },
      },
      output,
      async execute(args, exec) {
        return executeQuery(
          exec,
          () => buildSearchPostsQuery({
            query: args.query,
            handles: args.handles,
            excludedHandles: args.excluded_handles,
            fromDate: args.from_date,
            toDate: args.to_date,
            limit: args.limit,
            sort: args.sort,
          }),
          formatPosts,
        )
      },
    }),
    defineTool({
      name: 'x_get_user',
      description: 'Look up a public X (Twitter) profile and optionally their recent public posts via headless Grok CLI. Read-only.',
      parameters: {
        handle: { type: 'string', required: true, description: 'X username (with or without leading @)' },
        include_recent_posts: { type: 'boolean', description: 'Include recent public posts (default true)' },
        limit: { type: 'number', description: 'Number of recent posts to include (1-30, default 5)' },
      },
      output,
      async execute(args, exec) {
        return executeQuery(
          exec,
          () => buildGetUserQuery({
            handle: args.handle,
            includeRecentPosts: args.include_recent_posts !== false,
            limit: args.limit,
          }),
          formatUser,
        )
      },
    }),
    defineTool({
      name: 'x_get_thread',
      description: 'Fetch and summarize a public X (Twitter) post and its thread/replies by URL or status ID via headless Grok CLI. Read-only.',
      parameters: {
        url_or_id: { type: 'string', required: true, description: 'x.com status URL or numeric post ID' },
        max_replies: { type: 'number', description: 'Max thread posts or replies to return (1-30, default 15)' },
      },
      output,
      async execute(args, exec) {
        return executeQuery(
          exec,
          () => buildGetThreadQuery({
            urlOrId: args.url_or_id,
            maxReplies: args.max_replies,
          }),
          formatThread,
        )
      },
    }),
  ]

  function syncTools() {
    const want = isReady()
    if (want === toolsOn) return
    toolsOn = want
    for (const tool of tools) {
      if (want) rt.addTeamTool?.(tool)
      else rt.removeTeamTool?.(tool.name)
    }
  }

  function rowFor(entry) {
    const { state: s, error } = currentState()
    const cli = lastProbe === null
      ? { installed: null, version: null, signedIn: null }
      : { installed: lastProbe.installed, version: lastProbe.version, signedIn: lastProbe.signedIn }
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      state: s,
      ...(error !== undefined ? { error } : {}),
      account: s === 'ready' ? (cli.version ? `Grok CLI ${cli.version}` : 'Grok CLI') : null,
      offFor: saved()?.offFor ?? [],
      tools: s === 'ready' ? X_TOOLS_COUNT : 0,
      cli: {
        ...cli,
        installUrl: GROK_INSTALL_URL,
        model: modelOf() ?? '',
        command: commandOf() ?? '',
      },
    }
  }

  async function savePatch(patch) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const next = { ...state.connectors?.x, ...patch }
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k]
    }
    state.connectors = { ...state.connectors, x: next }
    await rt.save()
  }

  function validateSettings(body) {
    const patch = {}
    if (body.model !== undefined) {
      const m = String(body.model ?? '').trim()
      if (m !== '' && !MODEL_RE.test(m)) throw new Error('Invalid Grok model name.')
      patch.model = m === '' ? undefined : m
    }
    if (body.command !== undefined) {
      const c = String(body.command ?? '').trim()
      if (c.length > 300 || /[\r\n\0]/.test(c)) throw new Error('Invalid Grok CLI path.')
      patch.command = c === '' ? undefined : c
    }
    if (Array.isArray(body.offFor)) {
      patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
    }
    return patch
  }

  async function connect(body = {}) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const settings = validateSettings(body)
    const nextCommand = Object.hasOwn(settings, 'command') ? settings.command : commandOf()
    const probe = await probeFn({ command: nextCommand, signal: disposeController.signal })
    if (!disposed) lastProbe = { ...probe, checkedAt: Date.now() }
    if (!probe.installed) {
      throw new Error(probe.error || 'Grok CLI is not installed. Install it from grok.com/product/build and try again.')
    }
    if (!probe.signedIn) {
      throw new Error(probe.error || 'Grok CLI is not signed in. Run `grok login` in your terminal, then retry.')
    }
    await savePatch({ ...settings, enabled: true, connectedAt: Date.now() })
    syncTools()
    await host.settleRequests?.('x')
  }

  async function disconnect() {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    disposeController.abort(new Error('X connector disconnected'))
    disposeController = new AbortController()
    if (state.connectors?.x !== undefined) {
      delete state.connectors.x
      await rt.save()
    }
    syncTools()
  }

  async function retry() {
    await refreshProbe({ force: true })
    if (isReady()) await host.settleRequests?.('x')
  }

  async function set(body = {}) {
    const patch = validateSettings(body)
    const commandChanged = Object.hasOwn(patch, 'command') && patch.command !== commandOf()
    await savePatch(patch)
    if (commandChanged && isEnabled()) {
      await refreshProbe({ force: true })
    }
    rt.reapplyToolMasks?.()
  }

  async function sync() {
    if (!isEnabled()) {
      syncTools()
      return
    }
    await refreshProbe({ force: false })
  }

  function dispose() {
    disposed = true
    disposeController.abort(new Error('X connector is closed'))
    if (toolsOn) {
      toolsOn = false
      for (const tool of tools) rt.removeTeamTool?.(tool.name)
    }
  }

  return {
    rowFor,
    currentState,
    isEnabled,
    isReady,
    connect,
    disconnect,
    retry,
    set,
    sync,
    refreshProbe,
    dispose,
    _internals: { tools, getLastProbe: () => lastProbe },
  }
}
