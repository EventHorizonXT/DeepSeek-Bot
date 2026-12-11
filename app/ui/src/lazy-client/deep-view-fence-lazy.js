// Desktop-only lazy wrapper for inline Deep View Markdown fences (```deepui and
// ```deepui-html) so cold start never pulls the Deep View engine or chart/diagram
// vendors into the initial bundle.
import { createElement as h, useEffect, useState } from 'react'
import { call } from '../../../../ds-bot/src/client/api.js'
import { language, t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader } from '../retryable-lazy.js'
import { ensureDeepViewWorkspaceImageReader } from './deep-view-host-bridge.js'

const loadMod = createChunkLoader(
  () => import('ds-bot/deep-view/react'),
  /\/(?:react|vendor-deep-view)(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let loadPromise = null

function decodeBase64Bytes(base64) {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

async function readDesktopWorkspaceImage(sessionId, src, _opts, signal) {
  if (!sessionId || !src) return { ok: false }
  try {
    const result = await call('markdown-image', { sessionId, path: src }, signal)
    if (signal?.aborted) return { ok: false }
    const bytes = result?.bytes
    if (typeof bytes !== 'string' || bytes === '') return { ok: false }
    return { ok: true, value: { data: decodeBase64Bytes(bytes) } }
  } catch {
    return { ok: false }
  }
}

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
      try {
        ensureDeepViewWorkspaceImageReader(loaded, readDesktopWorkspaceImage)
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
  const active = language() || (typeof document !== 'undefined' ? document.documentElement?.lang || '' : '')
  const dict = /^zh\b/i.test(active) ? mod.uiZh : mod.uiEn
  return (key, params) => {
    const en = mod.uiEn[key]
    if (en !== undefined) {
      const translated = t(en, params)
      if (translated !== en) return translated
    }
    return mod.english(dict[key] ?? en ?? key, params)
  }
}

export function DeepViewFence({ code, language: fenceLanguage, streaming, Markdown, sessionId, inputActions, children }) {
  const mod = useDeepViewMod()
  if (!mod) {
    return h('div', { className: 'dvui-fence dvui-fence-pending', role: 'status' },
      h('span', { className: 'dvui-fence-hint' }, streaming ? t('Preparing card…') : t('Loading card…')))
  }
  return h(mod.DeepViewFence, {
    code,
    language: fenceLanguage,
    streaming,
    Markdown,
    sessionId,
    ...(inputActions !== undefined ? { inputActions } : {}),
    t: makeFenceT(mod),
  }, children)
}

export function DeepViewHtmlFence({ code, language: fenceLanguage, streaming, inputActions }) {
  const mod = useDeepViewMod()
  if (!mod) {
    return h('div', { className: 'dvui-fence dvui-fence-pending', role: 'status' },
      h('span', { className: 'dvui-fence-hint' }, streaming ? t('Preparing card…') : t('Loading card…')))
  }
  return h(mod.DeepViewHtmlFence, {
    code,
    language: fenceLanguage,
    streaming,
    ...(inputActions !== undefined ? { inputActions } : {}),
    t: makeFenceT(mod),
  })
}
