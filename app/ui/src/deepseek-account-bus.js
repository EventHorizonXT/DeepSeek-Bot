// Minimal desktop DeepSeek account bus shared between eager deepseek-account.js
// and lazy sign-in surfaces without inflating cold-start JS.

const BUS_KEY = Symbol.for('ds-bot.desktopAccountBus')
const TERMINAL = new Set(['cancelled', 'failed', 'expired', 'succeeded'])

export const accountBus = globalThis[BUS_KEY] ?? (globalThis[BUS_KEY] = {
  state: null,
  listeners: new Set(),
  opened: new Set(),
  suppressed: new Set(),
  cancelled: new Set(),
  epoch: 0,
  startSeq: 0,
  pendingOpenId: null,
})

export function trackAttemptId(set, id) {
  if (typeof id !== 'string' || !id || set.has(id)) return
  if (set.size >= 32) set.delete(set.values().next().value)
  set.add(id)
}

export function beginSignInStart() {
  accountBus.pendingOpenId = null
  return { seq: ++accountBus.startSeq, epoch: accountBus.epoch, preId: accountBus.state?.view?.attempt?.id ?? null }
}

export function suppressAttempt(id) {
  trackAttemptId(accountBus.suppressed, id)
  if (accountBus.pendingOpenId === id) accountBus.pendingOpenId = null
}

export function subscribeDesktopAccountState(listener) {
  if (typeof listener !== 'function') return () => {}
  accountBus.listeners.add(listener)
  return () => { accountBus.listeners.delete(listener) }
}

export function publishDesktopAccountState(reply, meta = {}) {
  if (!reply || typeof reply !== 'object') return
  const prevView = accountBus.state?.view
  const prevId = prevView?.attempt?.id
  const nextView = reply.view
  const next = nextView?.attempt
  const nextId = next?.id
  const isTerminal = Boolean(next && TERMINAL.has(next.phase))
  const wasIn = prevView?.status === 'credential-stored'
  const isIn = nextView?.status === 'credential-stored'
  if (meta?.cancelAttemptId) suppressAttempt(meta.cancelAttemptId)
  if (isTerminal && nextId) trackAttemptId(accountBus.suppressed, nextId)
  if (prevId && ((isIn && !wasIn) || prevId !== nextId)) trackAttemptId(accountBus.suppressed, prevId)
  if (meta?.mutation === true || isIn !== wasIn) {
    accountBus.epoch += 1
    accountBus.pendingOpenId = null
  } else if (
    accountBus.pendingOpenId
    && (!nextId || nextId !== accountBus.pendingOpenId || isTerminal || accountBus.suppressed.has(accountBus.pendingOpenId))
  ) {
    accountBus.pendingOpenId = null
  }
  accountBus.state = reply
  for (const listener of accountBus.listeners) {
    try { listener(reply, meta) } catch {}
  }
}
