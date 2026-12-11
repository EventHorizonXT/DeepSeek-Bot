// Lazy-shared desktop DeepSeek sign-in URL and single-open claim helpers.
// Imported only by lazy sign-in surfaces (Settings → Account and DesktopDeepSeekSignInModal)
// so cold start never parses URL theming or auto-open coordination.
import { accountBus, isActivePhase, trackAttemptId } from './deepseek-account-bus.js'

const SAFE_EXTERNAL_URL = /^https?:\/\//i
const safeExternalUrl = value => (typeof value === 'string' && SAFE_EXTERNAL_URL.test(value.trim()) ? value.trim() : null)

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
