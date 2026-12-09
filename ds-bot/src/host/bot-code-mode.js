import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { ScriptWorkerPool } from './code-mode/sandbox-host.js'
import { renderDeltaBindings } from './code-mode/sdk-gen.js'
import { projectMessagesFromScriptRuns } from './code-mode/projection.js'

// Track native fallback disposers across plugin reloads without mutating DSH services.
const FALLBACKS_KEY = Symbol.for('ds-bot:code-mode-fallbacks')
const fallbackMap = () => (globalThis[FALLBACKS_KEY] ??= new WeakMap())

const ACTIVE_MODES = new Set(['hybrid', 'script', 'code-only'])

export function deliverCodeModeNotice(agent, text, warn) {
  if (!agent || agent.ctx?.fiber?.disposed === true) return false
  const body = typeof text === 'string' ? text : String(text ?? '')
  if (body === '') return false
  const hasFollowup = typeof agent.followup === 'function'
  const hasInject = typeof agent.inject === 'function'
  const hasEnqueue = typeof agent.enqueue === 'function'
  if (!hasFollowup && !hasInject && !hasEnqueue) return false
  const message = createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'code-mode', internal: true },
  })
  try {
    let result
    if (agent.status === 'idle' && hasFollowup) {
      result = agent.followup(message)
    } else if (hasInject) {
      result = agent.inject(message)
    } else if (hasFollowup) {
      result = agent.followup(message)
    } else {
      result = agent.enqueue(message)
    }
    if (result && typeof result.catch === 'function') {
      result.catch(error => {
        warn?.('ds-bot: failed to deliver background script notice: %s', error)
      })
    }
    return true
  } catch (error) {
    warn?.('ds-bot: failed to deliver background script notice: %s', error)
    return false
  }
}

export function installBotCodeMode(rt, { ctx: scopeCtx = rt.ctx, plugin, config = {}, defaultEnabled = true }) {
  const scopes = new Map()
  const disposedAgents = new WeakSet()
  const releasedAgents = new WeakSet()
  const fallbackKeys = new Map()
  const fallbacks = fallbackMap()
  let sharedPool

  const getWorkerPool = () => {
    if (sharedPool === undefined) sharedPool = new ScriptWorkerPool({ idleTtlMs: 30_000 })
    return sharedPool
  }

  const effectiveModeFor = id => {
    if (!rt.isBotSession(id)) return 'off'
    const self = rt.selfOf?.(id)
    const bot = self === undefined ? undefined : rt.botOf?.(self)
    if (bot !== undefined && rt.isLocalAgentRef?.(bot.model ?? bot.appliedModel) === true) return 'off'
    if (bot?.codeMode === 'off') return 'off'
    if (ACTIVE_MODES.has(bot?.codeMode)) return bot.codeMode
    if (!defaultEnabled) return 'off'
    return ACTIVE_MODES.has(config.mode) ? config.mode : 'hybrid'
  }

  const getUnloadedPacks = sessionId => {
    const self = rt.selfOf?.(sessionId)
    const bot = self === undefined ? undefined : rt.botOf?.(self)
    if (!bot || !Array.isArray(bot.packs) || bot.packs.length === 0) return []
    const items = rt.state?.capabilities?.items ?? {}
    const loaded = rt.loadedPacksOf?.(sessionId) ?? new Set()
    const out = []
    for (const packName of bot.packs) {
      if (loaded.has(packName)) continue
      const item = items[packName]
      if (!item) continue
      if (item.kind === 'mcp') {
        out.push({ packName, serverName: packName, prefix: `mcp__${packName}__` })
      } else if (item.kind === 'pack') {
        for (const child of item.items ?? []) {
          const childItem = items[child]
          if (childItem?.kind === 'mcp') {
            out.push({ packName, serverName: child, prefix: `mcp__${child}__` })
          }
        }
      }
    }
    return out
  }

  const clearFallback = (key, dispose = true, sessionId) => {
    if (sessionId !== undefined && fallbackKeys.get(sessionId)?.key === key) fallbackKeys.delete(sessionId)
    const entry = fallbacks.get(key)
    if (entry === undefined) return
    fallbacks.delete(key)
    if (!dispose) return
    try {
      if (scopeCtx.tools.selectExecutor(key) === entry.executor) {
        return entry.dispose()
      }
    } catch { /* executor already unavailable or replaced */ }
    // Even if another executor replaced ours, still dispose our own fallback fiber.
    try {
      const done = entry.fiber?.dispose?.()
      return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
    } catch { /* ignore fallback disposal error */ }
  }

  // DSH's tools.setExecutor() leaves a disposed scope fail-closed (record.executor = undefined)
  // rather than falling back to the root executor. Re-mount a native executor on the Agent's own
  // context so live Sessions keep working after losing Bot ownership, turning off codeMode, or unload.
  const restoreNative = async (id, agent, key) => {
    if (agent === undefined || key === undefined || disposedAgents.has(agent) || releasedAgents.has(agent)) return
    if (typeof plugin.createFallbackExecutor !== 'function' || typeof agent.ctx?.plugin !== 'function') return
    if (agent.ctx.fiber?.disposed === true) return
    try {
      scopeCtx.tools.selectExecutor(key)
      return
    } catch { /* expected: scope is currently unavailable and needs a native fallback */ }
    try {
      let fiber
      fiber = agent.ctx.plugin({
        name: 'ds-bot-code-mode-fallback',
        inject: ['tools'],
        apply(child) {
          if (scopes.get(id)?.agent === agent || disposedAgents.has(agent) || releasedAgents.has(agent)) {
            void fiber?.dispose?.().catch?.(() => {})
            return
          }
          const executor = plugin.createFallbackExecutor(child)
          const disposeExecutor = child.tools.setExecutor(executor)
          fallbackKeys.set(id, { agent, key })
          fallbacks.set(key, {
            executor,
            fiber,
            dispose: () => {
              // Dispose the tools.setExecutor() effect synchronously so a same-tick re-scope succeeds.
              disposeExecutor?.()
              try {
                const done = fiber?.dispose?.()
                return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
              } catch { /* ignore fallback disposal error */ }
            },
          })
        },
      })
      await fiber
    } catch { /* Agent context is already disposing or replaced */ }
  }

  const releaseEntry = async (id, held, { restore }) => {
    if (scopes.get(id) === held) scopes.delete(id)
    try {
      await held.scope.dispose()
    } catch (error) {
      rt.warn?.('ds-bot: disposing code-mode scope for %s failed: %s', id, error)
    }
    if (restore && scopes.get(id)?.agent !== held.agent) await restoreNative(id, held.agent, held.key)
  }

  const deliverBackgroundNotice = (sessionId, text) => {
    const agent = scopes.get(sessionId)?.agent ?? scopeCtx.get?.('agents')?.get?.(sessionId)
    if (!agent || disposedAgents.has(agent) || releasedAgents.has(agent)) return false
    return deliverCodeModeNotice(agent, text, (_fmt, error) => {
      rt.warn?.('ds-bot: failed to deliver background script notice to %s: %s', sessionId, error)
    })
  }

  const scopeCodeMode = agent => {
    const id = agent?.session?.id
    if (id === undefined) return
    const held = scopes.get(id)
    const mode = effectiveModeFor(id)
    if (mode === 'off') {
      return held === undefined ? undefined : releaseEntry(id, held, { restore: true })
    }
    if (held?.agent === agent && held.mode === mode) return
    if (held !== undefined) {
      // Synchronously detach prior executor before re-mounting on the same agent key.
      scopes.delete(id)
      try {
        held.executor?.disposeSync?.()
        void held.scope.dispose()
      } catch (error) {
        rt.warn?.('ds-bot: disposing replaced code-mode scope for %s failed: %s', id, error)
      }
    }
    const key = scopeOf(agent.ctx)
    if (key === undefined) throw new Error('DS Bot code-mode requires an Agent registration scope')
    releasedAgents.delete(agent)
    clearFallback(key, true, id)
    const scope = createScope(scopeCtx, key)
    const filterTools = tools => {
      const hidden = rt.hiddenToolsFor?.(id)
      return hidden === undefined || hidden.size === 0 ? tools : tools.filter(tool => !hidden.has(tool.name))
    }
    const filterConnectorTools = tools => {
      const prefixes = rt.connectorOffFor?.(rt.selfOf?.(id)) ?? []
      return prefixes.length === 0 ? tools : tools.filter(tool => !prefixes.some(prefix => prefix && tool.name.startsWith(prefix)))
    }
    const effectiveConfig = { ...config, mode }
    try {
      const executor = plugin.apply(scope.ctx, effectiveConfig, {
        filterTools: tools => filterConnectorTools(filterTools(tools)),
        filterConnectorTools,
        workerPool: getWorkerPool(),
        logDir: rt.home ? join(rt.home, 'script-logs') : undefined,
        redactSecrets: rt.redactSecrets,
        getUnloadedPacks,
        onBackgroundComplete: ({ sessionId, toolCallId, status, blocks, closingLine, error }) => {
          const textParts = [
            `[Background script ${toolCallId} ${status}]`,
            ...(blocks ?? []).filter(b => b.type === 'text').map(b => b.text),
            closingLine,
            error ? `Error: ${error}` : '',
          ].filter(Boolean)
          deliverBackgroundNotice(sessionId, textParts.join('\n'))
        },
        onNotify: ({ sessionId, toolCallId, message }) => {
          deliverBackgroundNotice(sessionId, `[Script notify (${toolCallId})]: ${message}`)
        },
      })
      scopes.set(id, { agent, key, scope, mode, executor })
    } catch (error) {
      void Promise.resolve().then(() => scope.dispose()).catch(disposeError => {
        rt.warn?.('ds-bot: disposing failed code-mode scope for %s failed: %s', id, disposeError)
      })
      throw error
    }
  }

  const projectCodeModeHistory = (messages, events) => projectMessagesFromScriptRuns(messages, events)
  rt.scopeCodeMode = scopeCodeMode
  rt.codeModeFor = effectiveModeFor
  rt.codeModeDeltaFor = (sessionId, newToolSchemas) => {
    const mode = effectiveModeFor(sessionId)
    if (mode === 'off' || !Array.isArray(newToolSchemas) || newToolSchemas.length === 0) return ''
    return renderDeltaBindings(newToolSchemas, mode)
  }
  rt.projectCodeModeHistory = projectCodeModeHistory

  const sync = () => {
    for (const agent of scopeCtx.get('agents')?.list() ?? []) {
      try {
        scopeCodeMode(agent)
      } catch (error) {
        rt.warn?.('ds-bot: scoping code-mode for %s failed: %s', agent?.session?.id, error)
      }
    }
  }
  const offSaved = rt.onSaved(sync)
  const offReleased = rt.onSessionReleased?.((id, { agent } = {}) => {
    const held = scopes.get(id)
    const trackedFallback = fallbackKeys.get(id)
    const targetAgent = agent ?? held?.agent ?? trackedFallback?.agent
    if (targetAgent !== undefined) releasedAgents.add(targetAgent)
    const tasks = []
    if (held !== undefined && (agent === undefined || held.agent === agent)) {
      tasks.push(releaseEntry(id, held, { restore: false }))
    }
    const key = held?.key ?? trackedFallback?.key ?? (targetAgent?.ctx === undefined ? undefined : scopeOf(targetAgent.ctx))
    // Archived Agents stay alive in DSH without firing `agent/disposed`, so actively dispose
    // any mounted native fallback fiber instead of dropping its only disposer.
    if (key !== undefined) {
      const fallbackTask = clearFallback(key, true, id)
      if (fallbackTask !== undefined) tasks.push(fallbackTask)
    }
    return tasks.length > 0 ? Promise.all(tasks).then(() => {}) : undefined
  })
  const offUnarchiving = rt.onSessionUnarchiving?.(async (id, { agent } = {}) => {
    const targetAgent = agent ?? scopeCtx.get?.('agents')?.get?.(id) ?? scopeCtx.agents?.get?.(id)
    if (targetAgent === undefined) return
    releasedAgents.delete(targetAgent)
    if (disposedAgents.has(targetAgent) || rt.isBotSession?.(id)) return
    // Idempotent even across plugin hot-reloads: `restoreNative` returns immediately when
    // `tools.selectExecutor(key)` already resolves, and remounts a native fallback when
    // an earlier code-mode scope teardown left the live Agent's executor slot fail-closed.
    const key = targetAgent.ctx === undefined ? undefined : scopeOf(targetAgent.ctx)
    if (key !== undefined) await restoreNative(id, targetAgent, key)
  })
  scopeCtx.on('agent/disposed', ({ agent }) => {
    if (agent !== undefined) {
      disposedAgents.add(agent)
      releasedAgents.delete(agent)
    }
    const id = agent?.session?.id
    if (id !== undefined) {
      const held = scopes.get(id)
      if (held !== undefined && held.agent === agent) {
        void releaseEntry(id, held, { restore: false })
      }
      if (fallbackKeys.get(id)?.agent === agent) fallbackKeys.delete(id)
    }
    const key = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (key !== undefined) clearFallback(key, false, id)
  })
  scopeCtx.effect(() => async () => {
    offSaved()
    offReleased?.()
    offUnarchiving?.()
    fallbackKeys.clear()
    if (rt.scopeCodeMode === scopeCodeMode) rt.scopeCodeMode = undefined
    if (rt.codeModeFor === effectiveModeFor) rt.codeModeFor = undefined
    if (rt.codeModeDeltaFor !== undefined) rt.codeModeDeltaFor = undefined
    if (rt.projectCodeModeHistory === projectCodeModeHistory) rt.projectCodeModeHistory = undefined
    const entries = [...scopes.entries()]
    await Promise.all(entries.map(([id, held]) => releaseEntry(id, held, { restore: true })))
    sharedPool?.dispose()
    sharedPool = undefined
  }, 'ds-bot: code-mode scopes')
  sync()
}
