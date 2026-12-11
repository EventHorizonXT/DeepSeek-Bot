// Shared desktop DeepSeek account bus and mutation reconciliation helpers.
// Kept minimal in a leaf module so eager deepseek-account.js and lazy surfaces
// share state without circular imports or cold-start bloat.

const BUS_KEY = Symbol.for('ds-bot.desktopAccountBus')
const MAX_IDS = 32
const ACTIVE = new Set(['initializing', 'waiting-browser', 'exchanging', 'committing'])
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
accountBus.cancelled ??= new Set()

export const isActivePhase = phase => ACTIVE.has(phase)

export function trackAttemptId(set, id) {
  if (typeof id !== 'string' || !id || set.has(id)) return
  if (set.size >= MAX_IDS) set.delete(set.values().next().value)
  set.add(id)
}

export function beginSignInStart() {
  accountBus.pendingOpenId = null
  return {
    seq: ++accountBus.startSeq,
    epoch: accountBus.epoch,
    preId: accountBus.state?.view?.attempt?.id ?? null,
  }
}

export function isStartObsolete(tok, reply) {
  if (reply?.superseded === true) return true
  if (accountBus.epoch !== tok.epoch || accountBus.startSeq !== tok.seq) return true
  const repId = reply?.view?.attempt?.id ?? null
  if (repId && accountBus.suppressed.has(repId)) return true
  const curId = accountBus.state?.view?.attempt?.id ?? null
  return Boolean(curId && curId !== tok.preId && curId !== repId)
}

export function suppressAttempt(id) {
  trackAttemptId(accountBus.suppressed, id)
  if (accountBus.pendingOpenId === id) accountBus.pendingOpenId = null
}

export function isMutationObsolete(epoch, targetId, reply) {
  if (accountBus.epoch !== epoch) return true
  const curView = accountBus.state?.view
  const cur = curView?.attempt ?? null
  if (targetId !== undefined) {
    if (curView?.status === 'credential-stored') return true
    if (cur?.id && cur.id !== targetId) return true
    const rep = reply?.view?.attempt ?? null
    if (rep?.id && rep.id !== targetId) return true
    if (cur?.id === targetId && TERMINAL.has(cur.phase) && (!rep || rep.phase !== cur.phase)) return true
    return false
  }
  return Boolean(cur?.id && (curView?.status !== 'credential-stored' || ACTIVE.has(cur.phase)))
}

export const getDesktopAccountState = () => accountBus.state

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
  const next = nextView?.attempt ?? null
  const nextId = next?.id
  const isTerminal = Boolean(next && TERMINAL.has(next.phase))
  const becameIn = nextView?.status === 'credential-stored' && prevView?.status !== 'credential-stored'
  const becameOut = prevView?.status === 'credential-stored' && nextView?.status !== 'credential-stored'
  if (typeof meta?.cancelAttemptId === 'string' && meta.cancelAttemptId) suppressAttempt(meta.cancelAttemptId)
  if (isTerminal && nextId) trackAttemptId(accountBus.suppressed, nextId)
  if ((becameIn || (prevId && prevId !== nextId)) && prevId) trackAttemptId(accountBus.suppressed, prevId)
  if (meta?.mutation === true || becameIn || becameOut) {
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
