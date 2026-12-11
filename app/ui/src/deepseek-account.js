// DeepSeek account sign-in bridge for the desktop window's own interface.
// Uses only the host's public `engine-account-*` endpoints and exposes the exact
// `signInEntry` / `canSignIn` / `accountT` contract shared views (`AccountLauncher`,
// `FailureCell`, `ModelChoiceDock`, `DeepSeekSignIn`) expect.
import { language, t } from '../../../ds-bot/src/client/i18n.js'
import { createSource } from '../../../ds-bot/src/client/sources.js'
import {
  accountBus,
  beginSignInStart,
  publishDesktopAccountState,
  subscribeDesktopAccountState,
  suppressAttempt,
  trackAttemptId,
} from './deepseek-account-bus.js'
import { DesktopDeepSeekSignInModal } from './deepseek-account-modal.js'

export { publishDesktopAccountState, subscribeDesktopAccountState }

const ACCOUNT_COPY = {
  signOut: () => t('Sign out'),
  signOutDescription: () => t('Sign out of your DeepSeek account?'),
  signOutRunningDescription: () => t('Some Bots are still working. Signing out will stop them.'),
  signOutUnknownDescription: () => t('Signing out may stop running work.'),
}

const accountPayload = () => ({ locale: language(), timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 })
const loadOpen = () => import('./deepseek-account-open.js')
const loopbackOrigin = () => {
  const origin = typeof window !== 'undefined' ? window.location?.origin : ''
  return typeof origin === 'string' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin) ? origin : undefined
}

export function createDesktopAccountBridge({ call, after, work, refreshModels }) {
  const bridgeId = Symbol('desktop-account-bridge')
  const account = createSource({ available: null, view: null })
  const theme = createSource({ dark: typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true })
  const slots = { state: null, details: null }
  let rev = 0
  const snap = () => account.getSnapshot()
  const bumpRevision = () => { rev += 1; slots.state = null }

  const runFetch = (slot, details, onReply) => {
    if (slots[slot]) return slots[slot]
    const startedAt = rev
    const pending = Promise.resolve(call('engine-account-state', { details, ...accountPayload() }))
      .then(r => (startedAt === rev ? onReply(r) : snap()))
      .catch(snap)
      .finally(() => { if (slots[slot] === pending) slots[slot] = null })
    return (slots[slot] = pending)
  }

  const applyReply = (reply, { broadcast = true, skipDetailsFetch = false, mutation = false, cancelAttemptId } = {}) => {
    if (!reply || typeof reply !== 'object') return snap()
    const next = { available: reply.available !== false, view: reply.view ?? null }
    const prev = snap()
    const changed = prev.available !== next.available || JSON.stringify(prev.view) !== JSON.stringify(next.view)
    const becameIn = prev.view?.status !== 'credential-stored' && next.view?.status === 'credential-stored'
    if (changed) account.set(next)
    if (broadcast && (changed || mutation || cancelAttemptId || accountBus.state === null)) {
      publishDesktopAccountState(reply, { source: bridgeId, ...(mutation ? { mutation: true } : {}), ...(cancelAttemptId ? { cancelAttemptId } : {}) })
    }
    if (becameIn) {
      void Promise.resolve(refreshModels?.()).catch(() => {})
      if (!skipDetailsFetch && !next.view?.profile && !next.view?.balance) {
        void runFetch('details', true, r => applyReply(r, { broadcast: true, skipDetailsFetch: true }))
      }
    }
    return next
  }

  const refresh = () => runFetch('state', false, applyReply)

  const subscribeExternal = () => subscribeDesktopAccountState((reply, meta) => {
    if (meta?.source === bridgeId) return
    bumpRevision()
    applyReply(reply, { broadcast: false })
  })

  const startSignIn = async ({ isIntentValid } = {}) => {
    const startToken = beginSignInStart()
    const origin = loopbackOrigin()
    const [reply, { reconcileBridgeStartReply }] = await Promise.all([
      call('engine-account-signin', { ...(origin ? { callbackOrigin: origin } : {}), loginSource: 'desktop', ...accountPayload() }),
      loadOpen(),
    ])
    return reconcileBridgeStartReply({ startToken, reply, isIntentValid, call, applyReply, refresh, bumpRevision })
  }

  const runMutation = async (endpoint, payload, startEpoch, targetId, applyMeta) => {
    const [reply, { reconcileBridgeMutation }] = await Promise.all([call(endpoint, payload), loadOpen()])
    return reconcileBridgeMutation({ startEpoch, targetId, reply, applyReply, refresh, bumpRevision, applyMeta })
  }

  const cancelSignIn = (attemptId) => {
    suppressAttempt(attemptId)
    trackAttemptId(accountBus.cancelled, attemptId)
    return runMutation('engine-account-cancel', { attemptId }, accountBus.epoch, attemptId, { cancelAttemptId: attemptId })
  }

  const signOut = async () => {
    const reply = await runMutation('engine-account-signout', accountPayload(), ++accountBus.epoch, undefined, { mutation: true })
    void Promise.resolve(refreshModels?.()).catch(() => {})
    return typeof after === 'function' ? after(Promise.resolve(reply)) : reply
  }

  const hasRunningAccountTasks = async () => {
    const s = work?.getSnapshot?.() ?? {}
    return ['bots', 'rooms', 'agents', 'turns'].some(k => Object.keys(s[k] ?? {}).length > 0)
  }

  // Keep one stable entry reference so `useMemo(() => entry.inject(), [entry])` in shared
  // views (`AccountLauncher`, `FailureCell`) never re-subscribes on unrelated re-renders.
  const ops = { hooks: { account, theme }, refresh, startSignIn, cancelSignIn, signOut, hasRunningAccountTasks }
  const entry = { component: DesktopDeepSeekSignInModal, inject: () => ops }

  return {
    account,
    refresh,
    signInEntry: () => (snap().available === false ? null : entry),
    canSignIn: () => snap().available !== false,
    accountT: () => key => (typeof ACCOUNT_COPY[key] === 'function' ? ACCOUNT_COPY[key]() : key),
    subscribeExternal,
  }
}
