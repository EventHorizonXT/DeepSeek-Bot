// Built-in X connector backed by headless Grok Build CLI (`grok -p`).
// Exposes read-only Bot team tools (x_search_posts, x_get_user, x_get_thread)
// only while connected and ready, with per-Bot offFor gating and bounded concurrency.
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
  validateCommandPath,
  validateModelName,
} from './runner.js'

const MAX_CONCURRENT_QUERIES = 3
export const X_TOOL_NAMES = ['x_search_posts', 'x_get_user', 'x_get_thread']

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function formatPosts(data, meta) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push(summary)
  const posts = Array.isArray(safe.posts) ? safe.posts.filter(isObject) : []
  if (posts.length > 0) {
    lines.push('')
    for (const post of posts) {
      const handleRaw = stringOrEmpty(post.handle)
      const handle = handleRaw ? `@${handleRaw.replace(/^@+/, '')}` : ''
      const authorRaw = stringOrEmpty(post.author)
      const author = authorRaw && handle && authorRaw !== handle ? `${authorRaw} (${handle})` : (handle || authorRaw || 'Unknown')
      const head = [author, stringOrEmpty(post.date)].filter(Boolean).join(' · ')
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const tail = [stringOrEmpty(post.metrics), stringOrEmpty(post.url)].filter(Boolean).join(' | ')
      lines.push(`- ${head}: ${body}${tail ? `\n  ${tail}` : ''}`)
    }
  } else if (!summary) {
    lines.push(`No matching public X posts found for "${meta.query || meta.handles.join(', ')}".`)
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(url => `- ${url}`))
  }
  return lines.join('\n').trim()
}

function formatUser(data, meta) {
  const safe = isObject(data) ? data : {}
  const handle = `@${(stringOrEmpty(safe.handle) || meta.handle).replace(/^@+/, '')}`
  const name = stringOrEmpty(safe.name)
  const title = name ? `${name} (${handle})` : handle
  const lines = [title]
  const url = stringOrEmpty(safe.url)
  if (url) lines.push(`URL: ${url}`)
  const bio = stringOrEmpty(safe.bio)
  if (bio) lines.push(`Bio: ${bio}`)
  const stats = [
    stringOrEmpty(safe.followers) ? `Followers: ${stringOrEmpty(safe.followers)}` : '',
    stringOrEmpty(safe.following) ? `Following: ${stringOrEmpty(safe.following)}` : '',
    safe.verified === true ? 'Verified' : '',
  ].filter(Boolean)
  if (stats.length > 0) lines.push(stats.join(' · '))
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push('', summary)
  const posts = Array.isArray(safe.recent_posts) ? safe.recent_posts.filter(isObject) : []
  if (posts.length > 0) {
    lines.push('', 'Recent posts:')
    for (const post of posts) {
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const metaParts = [stringOrEmpty(post.date), stringOrEmpty(post.url)].filter(Boolean).join(' | ')
      lines.push(`- ${body}${metaParts ? `\n  ${metaParts}` : ''}`)
    }
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(u => `- ${u}`))
  }
  return lines.join('\n').trim()
}

function formatThread(data, meta) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const handleRaw = stringOrEmpty(safe.handle)
  const author = stringOrEmpty(safe.author) || (handleRaw ? `@${handleRaw.replace(/^@+/, '')}` : '')
  if (author) lines.push(`Thread by ${author}`)
  lines.push(`URL: ${stringOrEmpty(safe.url) || meta.url}`)
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push('', summary)
  const posts = Array.isArray(safe.posts) ? safe.posts.filter(isObject) : []
  if (posts.length > 0) {
    lines.push('', 'Posts:')
    posts.forEach((post, index) => {
      const pHandleRaw = stringOrEmpty(post.handle)
      const handle = pHandleRaw ? `@${pHandleRaw.replace(/^@+/, '')}` : ''
      const pAuthor = stringOrEmpty(post.author)
      const who = pAuthor && handle && pAuthor !== handle ? `${pAuthor} (${handle})` : (handle || pAuthor || `#${index + 1}`)
      const head = [who, stringOrEmpty(post.date)].filter(Boolean).join(' · ')
      const body = String(post.text ?? '').replace(/\s+/g, ' ').trim()
      const postUrl = stringOrEmpty(post.url)
      lines.push(`${index + 1}. ${head}: ${body}${postUrl ? `\n   ${postUrl}` : ''}`)
    })
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && posts.length === 0) {
    lines.push('', 'Sources:', ...citations.map(u => `- ${u}`))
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
  let lifecycleEpoch = 0
  let probeEpoch = 0
  let disposeController = new AbortController()
  let lastProbe = null
  let probeInFlight = null
  let revokedAuthMtime = null
  let activeQueries = 0
  const waiters = []
  const activeRuns = new Set()
  let toolsOn = false

  const track = (promise) => {
    const p = Promise.resolve(promise)
    activeRuns.add(p)
    const done = () => activeRuns.delete(p)
    p.then(done, done)
    return p
  }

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
    if (signal?.aborted) {
      throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
    }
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

  function applyRevokedAuthGuard(probe) {
    if (!probe?.installed) return probe
    if (probe.signedIn && revokedAuthMtime !== null && probe.authMtimeMs !== undefined && probe.authMtimeMs === revokedAuthMtime) {
      return {
        ...probe,
        signedIn: false,
        error: 'Grok CLI session expired or is not signed in. Run `grok login` and try again.',
      }
    }
    if (probe.signedIn && (revokedAuthMtime === null || probe.authMtimeMs !== revokedAuthMtime)) {
      revokedAuthMtime = null
    }
    return probe
  }

  async function refreshProbe({ force = false } = {}) {
    if (disposed) return lastProbe
    if (!force && probeInFlight) return probeInFlight
    const myLifecycle = lifecycleEpoch
    const myProbe = ++probeEpoch
    const myCommand = commandOf()
    const signal = disposeController.signal
    const task = (async () => {
      let next
      try {
        next = await track(probeFn({ command: myCommand, signal }))
      } catch (error) {
        if (error?.code === 'x/aborted' || signal.aborted || disposed) return lastProbe
        throw error
      }
      if (!disposed && !signal.aborted && myLifecycle === lifecycleEpoch && myProbe === probeEpoch) {
        lastProbe = { ...applyRevokedAuthGuard(next), command: myCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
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
    if (disposed || !isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
    if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'

    const combined = exec.signal
      ? AbortSignal.any([disposeController.signal, exec.signal])
      : disposeController.signal
    const currentCommand = commandOf()
    const probe = (lastProbe?.installed && lastProbe?.signedIn && lastProbe.command === currentCommand)
      ? lastProbe
      : await refreshProbe({ force: true })
    if (disposed || combined.aborted) {
      throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
    }
    if (!isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
    if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
    if (!probe?.installed) return 'Grok CLI is not installed on this computer. Ask the user to install it from grok.com/product/build.'
    if (!probe.signedIn) return 'Grok CLI is not signed in. Ask the user to run `grok login` and retry X in Settings → Connectors.'

    const built = buildQuery()
    await acquireSlot(combined)
    try {
      if (disposed || combined.aborted) {
        throw Object.assign(new Error('X query was canceled.'), { code: 'x/aborted' })
      }
      if (!isEnabled()) return 'The X connector is not connected. Ask the user to connect X in Settings → Connectors.'
      if (host.offFor('x').includes(bot.id)) return 'X is turned off for you. The user can turn it on in your Bot details.'
      const result = await track(runFn({
        executable: probe.executable,
        prompt: built.prompt,
        schema: built.schema,
        model: modelOf(),
        timeoutMs,
        signal: combined,
      }))
      return formatter(result.data, built.meta)
    } catch (error) {
      if (error?.code === 'x/needs-sign-in' && !disposed && isEnabled() && lastProbe === probe) {
        if (probe.authMtimeMs !== undefined) revokedAuthMtime = probe.authMtimeMs
        lastProbe = { ...probe, signedIn: false, error: error.message, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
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
        sort: { type: 'string', enum: ['latest', 'top'], description: 'Sort order: "latest" (default) or "top"' },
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
    const want = !disposed && isReady()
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
      bridged: true,
      state: s,
      ...(error !== undefined ? { error } : {}),
      account: s === 'ready' ? (cli.version ? `Grok CLI ${cli.version}` : 'Grok CLI') : null,
      offFor: saved()?.offFor ?? [],
      tools: s === 'ready' ? X_TOOL_NAMES.length : 0,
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
      patch.model = validateModelName(body.model)
    }
    if (body.command !== undefined) {
      patch.command = validateCommandPath(body.command)
    }
    if (Array.isArray(body.offFor)) {
      patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
    }
    return patch
  }

  async function connect(body = {}) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const settings = validateSettings(body)
    const prevCommand = commandOf()
    const wasEnabled = isEnabled()
    const nextCommand = Object.hasOwn(settings, 'command') ? settings.command : prevCommand
    const myLifecycle = lifecycleEpoch
    const signal = disposeController.signal
    const rawProbe = await track(probeFn({ command: nextCommand, signal }))
    if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
      throw Object.assign(new Error('X connector connect was canceled.'), { code: 'x/aborted' })
    }
    const probe = applyRevokedAuthGuard(rawProbe)
    const shouldWriteProbeOnFailure = !wasEnabled || nextCommand === prevCommand
    if (!probe.installed) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(probe.error || 'Grok CLI is not installed. Install it from grok.com/product/build and try again.')
    }
    if (!probe.signedIn) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(probe.error || 'Grok CLI is not signed in. Run `grok login` in your terminal, then retry.')
    }
    revokedAuthMtime = null
    await savePatch({ ...settings, enabled: true, connectedAt: Date.now() })
    if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
      return
    }
    lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
    syncTools()
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function disconnect() {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    lifecycleEpoch += 1
    probeEpoch += 1
    revokedAuthMtime = null
    disposeController.abort(new Error('X connector disconnected'))
    disposeController = new AbortController()
    lastProbe = null
    probeInFlight = null
    if (state.connectors?.x !== undefined) {
      const kept = {}
      if (modelOf() !== undefined) kept.model = modelOf()
      if (commandOf() !== undefined) kept.command = commandOf()
      if (Object.keys(kept).length > 0) {
        state.connectors = { ...state.connectors, x: { ...kept, enabled: false } }
      } else {
        delete state.connectors.x
      }
      await rt.save()
    }
    syncTools()
  }

  async function retry() {
    if (disposed) return
    await refreshProbe({ force: true })
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function set(body = {}) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const patch = validateSettings(body)
    const commandChanged = Object.hasOwn(patch, 'command') && patch.command !== commandOf()
    if (commandChanged) {
      lifecycleEpoch += 1
      probeEpoch += 1
      revokedAuthMtime = null
      lastProbe = null
      probeInFlight = null
    }
    await savePatch(patch)
    if (commandChanged && isEnabled() && !disposed) {
      await refreshProbe({ force: true })
    }
    rt.reapplyToolMasks?.()
  }

  async function sync(force = false) {
    if (disposed) return
    if (!isEnabled()) {
      syncTools()
      return
    }
    if (!force && lastProbe !== null && lastProbe.command === commandOf()) {
      syncTools()
      return
    }
    await refreshProbe({ force })
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function dispose() {
    disposed = true
    lifecycleEpoch += 1
    probeEpoch += 1
    disposeController.abort(new Error('X connector is closed'))
    if (toolsOn) {
      toolsOn = false
      for (const tool of tools) rt.removeTeamTool?.(tool.name)
    }
    if (activeRuns.size > 0) {
      await Promise.allSettled(activeRuns)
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
