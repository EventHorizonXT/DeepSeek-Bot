// Shared desktop DeepSeek account bus and atomic single-open claim helpers.
// Kept in a leaf module so both lazy surfaces (Settings → Account and
// DesktopDeepSeekSignInModal) share state without creating a circular import.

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
    return safe
  }
}

const ACCOUNT_BUS_KEY = Symbol.for('ds-bot.desktopAccountBus')
const MAX_TRACKED_ATTEMPT_IDS = 32
const ACTIVE_ATTEMPT_PHASES = new Set(['initializing', 'waiting-browser', 'exchanging', 'committing'])
const TERMINAL_ATTEMPT_PHASES = new Set(['cancelled', 'failed', 'expired', 'succeeded'])

const accountBus = globalThis[ACCOUNT_BUS_KEY] ?? (globalThis[ACCOUNT_BUS_KEY] = {
  state: null,
  listeners: new Set(),
  openedAttemptIds: new Set(),
  suppressedAttemptIds: new Set(),
  mutationEpoch: 0,
})
accountBus.openedAttemptIds ??= new Set()
accountBus.suppressedAttemptIds ??= new Set()
accountBus.mutationEpoch ??= 0

function addBoundedId(set, id) {
  if (typeof id !== 'string' || id === '') return
  if (set.has(id)) return
  if (set.size >= MAX_TRACKED_ATTEMPT_IDS) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(id)
}

export function getDesktopAccountMutationEpoch() {
  return accountBus.mutationEpoch
}

export function bumpDesktopAccountMutationEpoch() {
  accountBus.mutationEpoch += 1
  return accountBus.mutationEpoch
}

export function suppressDesktopAttemptAutoOpen(attemptId) {
  addBoundedId(accountBus.suppressedAttemptIds, attemptId)
}

export function isDesktopAttemptSuppressed(attemptId) {
  return typeof attemptId === 'string' && attemptId !== '' && accountBus.suppressedAttemptIds.has(attemptId)
}

export function isEligibleAutoOpenView(view, expectedAttemptId) {
  if (!view || view.status === 'credential-stored') return false
  const att = view.attempt
  if (!att || typeof att.id !== 'string' || att.id === '' || att.phase !== 'waiting-browser') return false
  if (expectedAttemptId !== undefined && att.id !== expectedAttemptId) return false
  return typeof att.authorizeUrl === 'string' && att.authorizeUrl.trim() !== ''
}

export function isMutationReplyObsolete(startedEpoch, targetAttemptId, reply) {
  if (accountBus.mutationEpoch !== startedEpoch) return true
  const curView = accountBus.state?.view
  const curAttempt = curView?.attempt ?? null
  if (targetAttemptId !== undefined) {
    if (curView?.status === 'credential-stored') return true
    if (curAttempt?.id && curAttempt.id !== targetAttemptId) return true
    const replyAttempt = reply?.view?.attempt ?? null
    if (replyAttempt?.id && replyAttempt.id !== targetAttemptId) return true
    if (curAttempt?.id === targetAttemptId && TERMINAL_ATTEMPT_PHASES.has(curAttempt.phase)) {
      if (!replyAttempt || replyAttempt.phase !== curAttempt.phase) return true
    }
    return false
  }
  return Boolean(curAttempt?.id && (curView?.status !== 'credential-stored' || ACTIVE_ATTEMPT_PHASES.has(curAttempt.phase)))
}

/**
 * Atomically claims automatic browser opening for a single DSH sign-in attempt across all
 * desktop surfaces (Settings and sign-in modal). Explicit "Open sign-in" links bypass this.
 */
export function claimDesktopAttemptAutoOpen(attemptId, rawUrl) {
  const url = authorizeUrlWithTheme(rawUrl)
  if (!url || typeof window === 'undefined') return false
  if (typeof attemptId === 'string' && attemptId !== '') {
    if (accountBus.suppressedAttemptIds.has(attemptId) || accountBus.openedAttemptIds.has(attemptId)) {
      return false
    }
    addBoundedId(accountBus.openedAttemptIds, attemptId)
  }
  window.open?.(url, '_blank', 'noopener,noreferrer')
  return true
}

export function getDesktopAccountState() {
  return accountBus.state
}

/**
 * Subscribes to bidirectional desktop DeepSeek account state updates across
 * the sidebar `AccountLauncher`, `DesktopDeepSeekSignInModal`, and Settings → Account.
 */
export function subscribeDesktopAccountState(listener) {
  if (typeof listener !== 'function') return () => {}
  accountBus.listeners.add(listener)
  return () => { accountBus.listeners.delete(listener) }
}

/**
 * Broadcasts a freshly fetched `engine-account-state` payload across all desktop surfaces.
 */
export function publishDesktopAccountState(reply, meta = {}) {
  if (!reply || typeof reply !== 'object') return
  const prevView = accountBus.state?.view
  const prevAttemptId = prevView?.attempt?.id
  const nextView = reply.view
  const nextAttempt = nextView?.attempt ?? null
  const nextAttemptId = nextAttempt?.id
  const isTerminalAttempt = Boolean(nextAttempt && TERMINAL_ATTEMPT_PHASES.has(nextAttempt.phase))
  const becameSignedIn = nextView?.status === 'credential-stored' && prevView?.status !== 'credential-stored'
  const becameSignedOut = prevView?.status === 'credential-stored' && nextView?.status !== 'credential-stored'
  const attemptCleared = Boolean(prevAttemptId && !nextAttemptId)
  const attemptReplaced = Boolean(prevAttemptId && nextAttemptId && prevAttemptId !== nextAttemptId)
  if (typeof meta?.cancelAttemptId === 'string' && meta.cancelAttemptId !== '') {
    addBoundedId(accountBus.suppressedAttemptIds, meta.cancelAttemptId)
  }
  if (isTerminalAttempt && nextAttemptId) addBoundedId(accountBus.suppressedAttemptIds, nextAttemptId)
  if ((becameSignedIn || attemptCleared || attemptReplaced) && prevAttemptId) {
    addBoundedId(accountBus.suppressedAttemptIds, prevAttemptId)
  }
  if (meta?.mutation === true || becameSignedIn || becameSignedOut) {
    accountBus.mutationEpoch += 1
  }
  accountBus.state = reply
  for (const listener of accountBus.listeners) {
    try { listener(reply, meta) } catch {}
  }
}
