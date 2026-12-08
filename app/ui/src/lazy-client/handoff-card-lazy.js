// Desktop-only lazy wrapper for handoff-card.js. Keeps browser handoff cards
// off the cold-start bundle alongside the other optional request cards.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/handoff-card.js'),
  /\/handoff-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyHandoffCall = createRetryableLazy(loadMod, m => m.HandoffCall)
const LazyHandoffDock = createRetryableLazy(loadMod, m => m.HandoffDock)
const NO_HOLDS = () => undefined

export function HandoffCall(props) {
  return h(Suspense, { fallback: null }, h(LazyHandoffCall, props))
}

export function HandoffDock(props) {
  const everActiveRef = useRef(false)
  const botId = props.useRoster(value => value.byId?.[props.sessionId]?.id ?? null)
  const readHolds = props.useBrowserHolds ?? NO_HOLDS
  const hasHold = Boolean(readHolds(map => (botId ? map?.[botId]?.callId !== undefined : false)))
  if (hasHold) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyHandoffDock, props))
}
