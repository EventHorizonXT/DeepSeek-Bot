// Lazy-shared desktop DeepSeek sign-in URL, reconciliation, and single-open helpers.
// Imported only by lazy sign-in surfaces (Settings → Account, DesktopDeepSeekSignInModal)
// and loaded on demand by desktop account mutations so cold start stays minimal.
import { accountBus, suppressAttempt, trackAttemptId } from './deepseek-account-bus.js'

const SAFE_EXTERNAL_URL = /^https?:\/\//i
const safeExternalUrl = value => (typeof value === 'string' && SAFE_EXTERNAL_URL.test(value.trim()) ? value.trim() : null)
const ACTIVE = new Set(['initializing', 'waiting-browser', 'exchanging', 'committing'])
const TERMINAL = new Set(['cancelled', 'failed', 'expired', 'succeeded'])

export const isActivePhase = phase => ACTIVE.has(phase)

export function isStartObsolete(tok, reply) {
  if (reply?.superseded === true) return true
  if (accountBus.epoch !== tok.epoch || accountBus.startSeq !== tok.seq) return true
  const repId = reply?.view?.attempt?.id ?? null
  if (repId && accountBus.suppressed.has(repId)) return true
  const curId = accountBus.state?.view?.attempt?.id ?? null
  return Boolean(curId && curId !== tok.preId && curId !== repId)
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

export function reconcileBridgeMutation({ startEpoch, targetId, reply, applyReply, refresh, bumpRevision, applyMeta }) {
  bumpRevision()
  if (!isMutationObsolete(startEpoch, targetId, reply)) {
    applyReply(reply, applyMeta)
  } else {
    void refresh()
  }
  return reply
}

export function reconcileBridgeStartReply({ startToken, reply, isIntentValid, call, applyReply, refresh, bumpRevision }) {
  const replyView = reply?.view ?? null
  const replyAttempt = replyView?.attempt ?? null
  const replyAttemptId = replyAttempt?.id ?? null
  const curAttemptId = accountBus.state?.view?.attempt?.id ?? null
  const obsolete = isStartObsolete(startToken, reply)
  if (typeof isIntentValid === 'function' && !isIntentValid()) {
    const replaced = reply?.superseded === true
      || accountBus.epoch !== startToken.epoch
      || accountBus.startSeq !== startToken.seq
      || Boolean(curAttemptId && curAttemptId !== startToken.preId && curAttemptId !== replyAttemptId)
    if (
      !replaced
      && replyAttemptId
      && replyView?.status !== 'credential-stored'
      && isActivePhase(replyAttempt?.phase)
      && !accountBus.cancelled.has(replyAttemptId)
    ) {
      suppressAttempt(replyAttemptId)
      trackAttemptId(accountBus.cancelled, replyAttemptId)
      void Promise.resolve(call('engine-account-cancel', { attemptId: replyAttemptId })).catch(() => {})
    } else if (replyAttemptId && replyAttemptId !== curAttemptId && (reply?.superseded === true || curAttemptId)) {
      suppressAttempt(replyAttemptId)
    }
    return { ...reply, stale: true }
  }
  if (obsolete) {
    const replacedOnBus = Boolean(curAttemptId && curAttemptId !== startToken.preId && curAttemptId !== replyAttemptId)
    if (reply?.superseded === true || replacedOnBus) {
      if (replyAttemptId && replyAttemptId !== curAttemptId) suppressAttempt(replyAttemptId)
      bumpRevision()
      void refresh()
    }
    return { ...reply, stale: true }
  }
  bumpRevision()
  applyReply(reply)
  return reply
}

export function currentColorScheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true ? 'dark' : 'light'
}

export function authorizeUrlWithTheme(authorizeUrl, colorScheme = currentColorScheme()) {
  const safe = safeExternalUrl(authorizeUrl)
  if (!safe) return null
  try {
    const url = new URL(safe)
    url.searchParams.set('theme', colorScheme === 'dark' ? 'dark' : 'light')
    return url.href
  } catch {
    return null
  }
}

export function isDesktopAttemptSuppressed(attemptId) {
  return typeof attemptId === 'string' && attemptId !== '' && accountBus.suppressed.has(attemptId)
}

export function setPendingDesktopAutoOpen(attemptId) {
  if (
    typeof attemptId === 'string'
    && attemptId !== ''
    && !accountBus.suppressed.has(attemptId)
    && !accountBus.opened.has(attemptId)
  ) {
    accountBus.pendingOpenId = attemptId
  } else {
    accountBus.pendingOpenId = null
  }
}

export function clearPendingDesktopAutoOpen(attemptId) {
  if (attemptId === undefined || accountBus.pendingOpenId === attemptId) {
    accountBus.pendingOpenId = null
  }
}

export function isEligibleAutoOpenView(view, expectedAttemptId) {
  if (!view || view.status === 'credential-stored') return false
  const att = view.attempt
  if (!att || typeof att.id !== 'string' || att.id === '' || att.phase !== 'waiting-browser') return false
  if (expectedAttemptId !== undefined && att.id !== expectedAttemptId) return false
  return typeof att.authorizeUrl === 'string' && att.authorizeUrl.trim() !== ''
}

export function claimDesktopAttemptAutoOpen(attemptId, rawUrl) {
  const url = authorizeUrlWithTheme(rawUrl)
  if (!url || typeof window === 'undefined') return false
  if (typeof attemptId === 'string' && attemptId !== '') {
    if (accountBus.pendingOpenId === attemptId) accountBus.pendingOpenId = null
    if (accountBus.suppressed.has(attemptId) || accountBus.opened.has(attemptId)) {
      return false
    }
    trackAttemptId(accountBus.opened, attemptId)
  }
  window.open?.(url, '_blank', 'noopener,noreferrer')
  return true
}

export function syncPendingDesktopAutoOpen(view) {
  const pendingId = accountBus.pendingOpenId
  if (!pendingId) return false
  const att = view?.attempt ?? null
  if (
    view?.status === 'credential-stored'
    || !att
    || att.id !== pendingId
    || accountBus.suppressed.has(att.id)
  ) {
    accountBus.pendingOpenId = null
    return false
  }
  if (isEligibleAutoOpenView(view, pendingId)) {
    accountBus.pendingOpenId = null
    return claimDesktopAttemptAutoOpen(att.id, att.authorizeUrl)
  }
  if (!isActivePhase(att.phase)) {
    accountBus.pendingOpenId = null
  }
  return false
}
