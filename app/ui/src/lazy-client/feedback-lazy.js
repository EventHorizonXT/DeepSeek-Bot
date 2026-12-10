// Desktop-only lazy wrapper for feedback.js (shared with Settings → FeedbackPage).
// ErrorToast renders null until a toast appears, keeping FeedbackPage out of eager JS.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/feedback.js'),
  /\/feedback(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyErrorToast = createRetryableLazy(loadMod, m => m.ErrorToast)
const NO_UI = () => false

export function ErrorToast(props) {
  const everActiveRef = useRef(false)
  const useUi = props.useUi ?? NO_UI
  const hasToast = useUi(state => Boolean(state?.toast))
  if (hasToast) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyErrorToast, props))
}
