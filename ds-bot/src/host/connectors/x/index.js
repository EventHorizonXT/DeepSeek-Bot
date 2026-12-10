// Built-in X connector backed by headless Grok Build CLI (`grok -p`).
// Exposes read-only Bot team tools (x_search_posts, x_get_user, x_get_thread)
// only while connected and ready, with per-Bot offFor gating and bounded concurrency.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from '../../tools.js'
import { refreshSearchDirs } from '../../local-agents/discover.js'
import { installGrokCli, startGrokLogin } from './installer.js'
import {
  DEFAULT_QUERY_TIMEOUT_MS,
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
  const installFn = config.install ?? installGrokCli
  const loginFn = config.login ?? startGrokLogin
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_QUERY_TIMEOUT_MS
  const maxConcurrent = Number.isInteger(config.maxConcurrent) && config.maxConcurrent > 0
    ? config.maxConcurrent
    : MAX_CONCURRENT_QUERIES

  let disposed = false
  let lifecycleEpoch = 0
  let probeEpoch = 0
  let setupEpoch = 0
  let disposeController = new AbortController()
  let lastProbe = null
  let probeInFlight = null
  let activeSetup = null
  let setupError = null
  let revokedAuthMtime = null
  let activeQueries = 0
  const waiters = []
  const activeRuns = new Set()
  let toolsOn = false

  const abortSetup = () => {
    setupEpoch += 1
    const current = activeSetup
    activeSetup = null
    if (current) {
      try { current.cancelLogin?.() } catch {}
      try { current.controller?.abort(new Error('X connector setup was canceled.')) } catch {}
    }
  }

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
        error: 'Grok CLI session expired or is not signed in. Sign in again to reconnect X.',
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
    if (activeSetup !== null) return { state: 'connecting' }
    if (!isEnabled()) {
      if (setupError !== null) return { state: 'error', error: setupError }
      return { state: 'off' }
    }
    if (lastProbe === null) return { state: 'connecting' }
    if (!lastProbe.installed) {
      return {
        state: 'error',
        error: lastProbe.error || 'Grok CLI is not installed.',
      }
    }
    if (!lastProbe.signedIn) {
      return {
        state: 'needs-sign-in',
        error: lastProbe.error || 'Grok CLI is not signed in.',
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
    if (!probe?.installed) return 'Grok CLI is not installed on this computer. Ask the user to connect X in Settings → Connectors to install it automatically.'
    if (!probe.signedIn) return 'Grok CLI is not signed in. Ask the user to sign in to X in Settings → Connectors.'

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
      } else if (/ENOENT/i.test(String(error?.message ?? '')) && !disposed && isEnabled() && lastProbe === probe) {
        lastProbe = null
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
      ...(activeSetup?.pending ? { pending: activeSetup.pending } : {}),
      account: s === 'ready' ? (cli.version ? `Grok CLI ${cli.version.replace(/^grok\s+/i, '')}` : 'Grok CLI') : null,
      offFor: saved()?.offFor ?? [],
      tools: s === 'ready' ? X_TOOL_NAMES.length : 0,
      cli: {
        ...cli,
        model: modelOf() ?? '',
        command: commandOf() ?? '',
        ...(activeSetup ? {
          setup: {
            phase: activeSetup.phase,
            ...(activeSetup.version ? { version: activeSetup.version } : {}),
            ...(typeof activeSetup.progress === 'number' ? { progress: activeSetup.progress } : {}),
            ...(activeSetup.downloadedBytes > 0 ? { downloadedBytes: activeSetup.downloadedBytes } : {}),
            ...(activeSetup.totalBytes ? { totalBytes: activeSetup.totalBytes } : {}),
          },
        } : {}),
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

  async function finishConnected({ probe, settings, nextCommand, myLifecycle }) {
    revokedAuthMtime = null
    setupError = null
    await savePatch({ ...settings, enabled: true, connectedAt: Date.now() })
    if (disposed || myLifecycle !== lifecycleEpoch) return
    lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
    syncTools()
    rt.notifyLive?.()
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('x')
    }
  }

  async function beginDeviceLogin({ executable, version, settings, nextCommand, setupId, controller, myLifecycle }) {
    const combined = AbortSignal.any([disposeController.signal, controller.signal])
    activeSetup = {
      id: setupId,
      kind: 'signing-in',
      phase: 'signing-in',
      version: version ?? null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    let login
    try {
      login = await track(loginFn({ executable, signal: combined }))
    } catch (error) {
      if (activeSetup?.id === setupId) activeSetup = null
      rt.notifyLive?.()
      throw error
    }

    if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) {
      try { login.cancel?.() } catch {}
      return
    }

    if (login.alreadySignedIn === true) {
      const fresh = applyRevokedAuthGuard(await track(probeFn({ command: nextCommand, signal: combined })))
      if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      activeSetup = null
      if (fresh.installed && fresh.signedIn) {
        await finishConnected({ probe: fresh, settings, nextCommand, myLifecycle })
      } else {
        lastProbe = { ...fresh, command: nextCommand, checkedAt: Date.now() }
        setupError = fresh.error || 'Grok CLI sign-in did not complete. Try again.'
        syncTools()
        rt.notifyLive?.()
      }
      return
    }

    activeSetup = {
      id: setupId,
      kind: 'signing-in',
      phase: 'signing-in',
      version: version ?? null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: login.cancel,
      pending: {
        kind: 'device',
        userCode: login.userCode,
        verificationUri: login.verificationUri,
        verificationUriComplete: login.verificationUriComplete,
      },
    }
    rt.notifyLive?.()

    void track((async () => {
      const outcome = await login.done
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      if (outcome?.canceled) {
        activeSetup = null
        rt.notifyLive?.()
        return
      }
      if (!outcome?.ok) {
        activeSetup = null
        const detail = String(outcome?.stderr ?? '').trim().split('\n').filter(Boolean).pop()
        setupError = detail || 'Grok CLI sign-in failed. Try again.'
        rt.notifyLive?.()
        return
      }
      revokedAuthMtime = null
      let postProbe
      try {
        postProbe = applyRevokedAuthGuard(await probeFn({ command: nextCommand, signal: disposeController.signal }))
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        if (!disposed && myLifecycle === lifecycleEpoch) {
          setupError = error?.message || 'Grok CLI sign-in verification failed.'
          rt.notifyLive?.()
        }
        return
      }
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      activeSetup = null
      if (postProbe.installed && postProbe.signedIn) {
        await finishConnected({ probe: postProbe, settings, nextCommand, myLifecycle })
      } else {
        lastProbe = { ...postProbe, command: nextCommand, checkedAt: Date.now() }
        setupError = postProbe.error || 'Grok CLI sign-in did not complete. Try again.'
        syncTools()
        rt.notifyLive?.()
      }
    })().catch((error) => {
      if (activeSetup?.id === setupId) activeSetup = null
      if (!disposed && myLifecycle === lifecycleEpoch) {
        setupError = error?.message || 'Grok CLI sign-in failed.'
        rt.notifyLive?.()
      }
    }))
  }

  async function connect(body = {}) {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    const wantsManagedInstall = body.install === true
    const settings = validateSettings(body)
    if (wantsManagedInstall) settings.command = undefined
    if (activeSetup !== null) return
    setupError = null
    probeEpoch += 1
    probeInFlight = null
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

    if (probe.installed && probe.signedIn) {
      await finishConnected({ probe, settings, nextCommand, myLifecycle })
      return
    }

    if (probe.installed && !probe.signedIn) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
      }
      const setupId = ++setupEpoch
      const controller = new AbortController()
      await beginDeviceLogin({
        executable: probe.executable,
        version: probe.version,
        settings,
        nextCommand,
        setupId,
        controller,
        myLifecycle,
      })
      return
    }

    // Custom CLI path was explicitly configured and missing: report the path error
    // instead of silently ignoring it, unless the user explicitly asked to install.
    if (nextCommand !== undefined && !wantsManagedInstall) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(probe.error || `Grok CLI (${nextCommand}) was not found.`)
    }

    if (wantsManagedInstall && prevCommand !== undefined) {
      await savePatch({ command: undefined })
    }
    if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
      throw Object.assign(new Error('X connector connect was canceled.'), { code: 'x/aborted' })
    }

    const setupId = ++setupEpoch
    const controller = new AbortController()
    const combined = AbortSignal.any([disposeController.signal, controller.signal])
    activeSetup = {
      id: setupId,
      kind: 'installing',
      phase: 'downloading',
      version: null,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    void track((async () => {
      try {
        const installed = await installFn({
          signal: combined,
          onProgress: (info) => {
            if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
            activeSetup = {
              ...activeSetup,
              phase: info?.phase ?? activeSetup.phase,
              version: info?.version ?? activeSetup.version,
              progress: typeof info?.percent === 'number' ? info.percent : activeSetup.progress,
              downloadedBytes: info?.downloadedBytes ?? activeSetup.downloadedBytes,
              totalBytes: info?.totalBytes ?? activeSetup.totalBytes,
            }
            rt.notifyLive?.()
          },
        })
        if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
        if (probeFn === probeGrokCli) {
          await refreshSearchDirs({ force: true }).catch(() => {})
        }
        let postRaw = await probeFn({ command: undefined, signal: combined })
        if (!postRaw?.installed && installed?.executable) {
          postRaw = await probeFn({ command: installed.executable, signal: combined })
        }
        if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
        const postProbe = applyRevokedAuthGuard(postRaw)
        lastProbe = { ...postProbe, command: undefined, checkedAt: Date.now() }
        if (!postProbe.installed) {
          activeSetup = null
          setupError = postProbe.error || 'Grok CLI installed, but could not be verified.'
          syncTools()
          rt.notifyLive?.()
          return
        }
        if (postProbe.signedIn) {
          activeSetup = null
          await finishConnected({ probe: postProbe, settings, nextCommand: undefined, myLifecycle })
          return
        }
        await beginDeviceLogin({
          executable: postProbe.executable,
          version: postProbe.version ?? installed?.version,
          settings,
          nextCommand: undefined,
          setupId,
          controller,
          myLifecycle,
        })
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        if (!disposed && !combined.aborted && error?.code !== 'x/aborted' && myLifecycle === lifecycleEpoch) {
          setupError = error?.message || 'Could not install Grok CLI.'
          rt.notifyLive?.()
        }
      }
    })())
  }

  async function cancel() {
    abortSetup()
    setupError = null
    rt.notifyLive?.()
  }

  async function disconnect() {
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    lifecycleEpoch += 1
    probeEpoch += 1
    abortSetup()
    setupError = null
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
    rt.notifyLive?.()
  }

  async function retry() {
    if (disposed) return
    setupError = null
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
      abortSetup()
      setupError = null
      revokedAuthMtime = null
      lastProbe = null
      probeInFlight = null
      syncTools()
    }
    await savePatch(patch)
    if (commandChanged && isEnabled() && !disposed) {
      await refreshProbe({ force: true })
      if (!disposed && isReady() && rt.readOnly?.() === undefined) {
        await host.settleRequests?.('x')
      }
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
    abortSetup()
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
    cancel,
    disconnect,
    retry,
    set,
    sync,
    refreshProbe,
    dispose,
    _internals: { tools, getLastProbe: () => lastProbe },
  }
}
