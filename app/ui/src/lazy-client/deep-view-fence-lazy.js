import { ensureDeepViewWorkspaceImageReader } from './deep-view-host-bridge.js'
// Desktop-only lazy wrapper for inline Deep View Markdown fences (```deepui and
// ```deepui-html) so cold start never pulls the Deep View engine or chart/diagram
// vendors into the initial bundle.
import { createElement as h, useEffect, useState } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/deep-view/react.js'),
  /\/(?:react|vendor-deep-view)(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let loadPromise = null

function useDeepViewMod() {
  const [mod, setMod] = useState(() => cachedMod)
  useEffect(() => {
    if (cachedMod) {
      setMod(cachedMod)
      return undefined
    }
    let live = true
    loadPromise ??= loadMod().then((loaded) => {
      cachedMod = loaded
      // Workspace relative Image() nodes need a host reader; desktop app supplies session file bytes via feed when available.
      try {
        const feed = typeof window !== 'undefined' ? window.__dsBotWorkspaceFileRead : undefined
        if (typeof feed === 'function') ensureDeepViewWorkspaceImageReader(loaded, feed)
      } catch {}
      return loaded
    }, (error) => {
      loadPromise = null
      throw error
    })
    void loadPromise.then((loaded) => {
      if (live) setMod(loaded)
    }, () => {})
    return () => { live = false }
  }, [])
  return mod
}

function makeFenceT(mod) {
  const isZh = typeof document !== 'undefined' && /^zh\b/i.test(document.documentElement?.lang || '')
  const dict = isZh ? mod.uiZh : mod.uiEn
  return (key, params) => mod.english(dict[key] ?? mod.uiEn[key] ?? key, params)
}

export function DeepViewFence({ code, language, streaming, Markdown, sessionId, inputActions, children }) {
  const mod = useDeepViewMod()
  if (!mod) {
    return h('div', { className: 'dvui-fence dvui-fence-pending', role: 'status' },
      h('span', { className: 'dvui-fence-hint' }, streaming ? 'Preparing card…' : 'Loading card…'))
  }
  return h(mod.DeepViewFence, {
    code,
    language,
    streaming,
    Markdown,
    sessionId,
    ...(inputActions !== undefined ? { inputActions } : {}),
    t: makeFenceT(mod),
  }, children)
}

export function DeepViewHtmlFence({ code, language, streaming, inputActions }) {
  const mod = useDeepViewMod()
  if (!mod) {
    return h('div', { className: 'dvui-fence dvui-fence-pending', role: 'status' },
      h('span', { className: 'dvui-fence-hint' }, streaming ? 'Preparing card…' : 'Loading card…'))
  }
  return h(mod.DeepViewHtmlFence, {
    code,
    language,
    streaming,
    ...(inputActions !== undefined ? { inputActions } : {}),
    t: makeFenceT(mod),
  })
}
