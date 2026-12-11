// DeepSeek account sign-in bridge for the desktop window's own interface.
// Uses only the host's public `engine-account-*` endpoints and exposes the exact
// `signInEntry` / `canSignIn` / `accountT` contract shared views (`AccountLauncher`,
// `FailureCell`, `ModelChoiceDock`, `DeepSeekSignIn`) expect.
import { language, t } from '../../../ds-bot/src/client/i18n.js'
import { createSource } from '../../../ds-bot/src/client/sources.js'
import {
  accountBus,
  beginSignInStart,
  getDesktopAccountState,
  isActivePhase,
  isMutationObsolete,
  isStartObsolete,
  publishDesktopAccountState,
  subscribeDesktopAccountState,
  suppressAttempt,
  trackAttemptId,
} from './deepseek-account-bus.js'
import { DesktopDeepSeekSignInModal } from './deepseek-account-modal.js'

export {
  publishDesktopAccountState,
  subscribeDesktopAccountState,
}

const ACCOUNT_COPY = {
  signOut: () => t('Sign out'),
  signOutDescription: () => t('Sign out of your DeepSeek account?'),
  signOutRunningDescription: () => t('Some Bots are still working. Signing out will stop them.'),
  signOutUnknownDescription: () => t('Signing out may stop running work.'),
}

function accountPayload() {
  return {
    locale: language(),
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

function loopbackOrigin() {
  if (typeof window === 'undefined' || typeof window.location?.origin !== 'string') return undefined
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(window.location.origin)
    ? window.location.origin
    : undefined
}

export function createDesktopAccountBridge({ call, after, work, refreshModels }) {
  const bridgeId = Symbol('desktop-account-bridge')
  const account = createSource({ available: null, view: null })
  const theme = createSource({ dark: typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true })
  let inflight = null
  let detailsInflight = null
  let mutationRevision = 0

  const fetchDetails = () => {
    if (detailsInflight) return detailsInflight
    const startedAt = mutationRevision
    detailsInflight = Promise.resolve(call('engine-account-state', { details: true, ...accountPayload() }))
      .then((detailed) => (startedAt === mutationRevision ? applyReply(detailed, { broadcast: true, skipDetailsFetch: true }) : account.getSnapshot()))
      .catch(() => account.getSnapshot())
      .finally(() => { detailsInflight = null })
    return detailsInflight
  }

  const applyReply = (reply, { broadcast = true, skipDetailsFetch = false, mutation = false, cancelAttemptId } = {}) => {
    if (!reply || typeof reply !== 'object') return account.getSnapshot()
    const next = {
      available: reply.available !== false,
      view: reply.view ?? null,
    }
    const prev = account.getSnapshot()
    const changed = prev.available !== next.available || JSON.stringify(prev.view) !== JSON.stringify(next.view)
    const becameSignedIn = prev.view?.status !== 'credential-stored' && next.view?.status === 'credential-stored'
    if (changed) account.set(next)
    if (broadcast && (changed || mutation || cancelAttemptId || getDesktopAccountState() === null)) {
      publishDesktopAccountState(reply, {
        source: bridgeId,
        ...(mutation ? { mutation: true } : {}),
        ...(cancelAttemptId ? { cancelAttemptId } : {}),
      })
    }
    if (becameSignedIn) {
      void Promise.resolve(refreshModels?.()).catch(() => {})
      if (!skipDetailsFetch && !next.view?.profile && !next.view?.balance) {
        void fetchDetails()
      }
    }
    return next
  }

  const subscribeExternal = () => subscribeDesktopAccountState((reply, meta) => {
    if (meta?.source === bridgeId) return
    mutationRevision += 1
    inflight = null
    applyReply(reply, { broadcast: false })
  })

  const refresh = () => {
    if (inflight) return inflight
    const startedAt = mutationRevision
    const pending = Promise.resolve(call('engine-account-state', { details: false, ...accountPayload() }))
      .then((reply) => (startedAt === mutationRevision ? applyReply(reply) : account.getSnapshot()))
      .catch(() => account.getSnapshot())
      .finally(() => { if (inflight === pending) inflight = null })
    inflight = pending
    return pending
  }

  const startSignIn = async ({ isIntentValid } = {}) => {
    const startToken = beginSignInStart()
    const origin = loopbackOrigin()
    const reply = await call('engine-account-signin', {
      ...(origin ? { callbackOrigin: origin } : {}),
      loginSource: 'desktop',
      ...accountPayload(),
    })
    const replyView = reply?.view ?? null
    const replyAttempt = replyView?.attempt ?? null
    const replyAttemptId = replyAttempt?.id ?? null
    const curAttemptId = getDesktopAccountState()?.view?.attempt?.id ?? null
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
        mutationRevision += 1
        inflight = null
        void refresh()
      }
      return { ...reply, stale: true }
    }
    mutationRevision += 1
    inflight = null
    applyReply(reply)
    return reply
  }

  const cancelSignIn = async (attemptId) => {
    suppressAttempt(attemptId)
    trackAttemptId(accountBus.cancelled, attemptId)
    const startEpoch = accountBus.epoch
    const reply = await call('engine-account-cancel', { attemptId })
    mutationRevision += 1
    inflight = null
    if (!isMutationObsolete(startEpoch, attemptId, reply)) {
      applyReply(reply, { cancelAttemptId: attemptId })
    } else {
      void refresh()
    }
    return reply
  }

  const signOut = async () => {
    const startEpoch = ++accountBus.epoch
    const reply = await call('engine-account-signout', accountPayload())
    mutationRevision += 1
    inflight = null
    if (!isMutationObsolete(startEpoch)) {
      applyReply(reply, { mutation: true })
    } else {
      void refresh()
    }
    void Promise.resolve(refreshModels?.()).catch(() => {})
    return typeof after === 'function' ? after(Promise.resolve(reply)) : reply
  }

  const hasRunningAccountTasks = async () => {
    const snap = work?.getSnapshot?.() ?? {}
    if (Object.keys(snap.bots ?? {}).length > 0) return true
    if (Object.keys(snap.rooms ?? {}).length > 0) return true
    if (Object.keys(snap.agents ?? {}).length > 0) return true
    if (Object.keys(snap.turns ?? {}).length > 0) return true
    return false
  }

  // Keep one stable entry reference so `useMemo(() => entry.inject(), [entry])` in shared
  // views (`AccountLauncher`, `FailureCell`) never re-subscribes on unrelated re-renders.
  const ops = {
    hooks: { account, theme },
    refresh,
    startSignIn,
    cancelSignIn,
    signOut,
    hasRunningAccountTasks,
  }
  const entry = {
    component: DesktopDeepSeekSignInModal,
    inject: () => ops,
  }

  const accountT = () => key => (typeof ACCOUNT_COPY[key] === 'function' ? ACCOUNT_COPY[key]() : key)

  return {
    account,
    refresh,
    signInEntry: () => (account.getSnapshot().available === false ? null : entry),
    canSignIn: () => account.getSnapshot().available !== false,
    accountT,
    subscribeExternal,
  }
}
