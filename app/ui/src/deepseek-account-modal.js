// DeepSeek account sign-in dialog split from deepseek-account.js so cold start never
// parses modal UI and clipboard helpers until the user opens DeepSeek sign-in.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, CloseIcon, CopyIcon } from '../../../ds-bot/src/client/icons.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import {
  authorizeUrlWithTheme,
  claimDesktopAttemptAutoOpen,
  isDesktopAttemptSuppressed,
  isEligibleAutoOpenView,
  suppressDesktopAttemptAutoOpen,
} from './deepseek-account-bus.js'

const SIGNIN_INIT_POLL_MS = 300
const SIGNIN_POLL_MS = 2000
const IN_FLIGHT_PHASES = new Set(['initializing', 'waiting-browser', 'exchanging', 'committing'])

async function copyTextToClipboard(text) {
  const value = String(text ?? '')
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch { /* fall through to execCommand */ }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = value
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-9999px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  const previous = document.activeElement
  area.focus()
  area.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  area.remove()
  if (typeof HTMLElement !== 'undefined' && previous instanceof HTMLElement) previous.focus()
  return ok
}

export function DesktopDeepSeekSignInModal({ useAccount, refresh, startSignIn, cancelSignIn, complete, useApiKey, leaving = false }) {
  const state = useAccount(value => value)
  const view = state?.view ?? null
  const attempt = view?.attempt ?? null
  const signedIn = view?.status === 'credential-stored'
  const phase = attempt?.phase
  const signingIn = Boolean(attempt && IN_FLIGHT_PHASES.has(phase))
  const committing = phase === 'committing'
  const authorizeUrl = authorizeUrlWithTheme(attempt?.authorizeUrl)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copyState, setCopyState] = useState('')
  const copyTimer = useRef(0)
  const closeRef = useRef(null)
  const mountedRef = useRef(true)
  const leavingRef = useRef(leaving)
  leavingRef.current = leaving
  const intentGenRef = useRef(0)
  const pendingAutoOpenAttemptId = useRef(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      intentGenRef.current += 1
      pendingAutoOpenAttemptId.current = null
      clearTimeout(copyTimer.current)
    }
  }, [])

  const openAuthorizeUrlOnce = useCallback((attemptId, rawUrl) => {
    if (leavingRef.current || !mountedRef.current) return false
    if (pendingAutoOpenAttemptId.current === attemptId) pendingAutoOpenAttemptId.current = null
    return claimDesktopAttemptAutoOpen(attemptId, rawUrl)
  }, [])

  useEffect(() => { setCopyState('') }, [attempt?.id, attempt?.authorizeUrl])

  const dismiss = useCallback(() => {
    if (committing || busy) return
    intentGenRef.current += 1
    pendingAutoOpenAttemptId.current = null
    if (signingIn && attempt?.id) {
      suppressDesktopAttemptAutoOpen(attempt.id)
      void cancelSignIn(attempt.id).catch(() => {})
    }
    complete()
  }, [committing, busy, signingIn, attempt?.id, cancelSignIn, complete])
  useEffect(() => {
    if (leaving) return
    void refresh().catch(() => {})
  }, [refresh, leaving])

  useEffect(() => {
    if (leaving || !signedIn) return
    intentGenRef.current += 1
    pendingAutoOpenAttemptId.current = null
    complete()
  }, [signedIn, complete, leaving])

  useEffect(() => {
    if (leaving) {
      intentGenRef.current += 1
      pendingAutoOpenAttemptId.current = null
      return
    }
    const pendingId = pendingAutoOpenAttemptId.current
    if (!pendingId) return
    if (signedIn || !attempt || attempt.id !== pendingId || isDesktopAttemptSuppressed(attempt.id)) {
      pendingAutoOpenAttemptId.current = null
      return
    }
    if (isEligibleAutoOpenView(view, pendingId)) {
      openAuthorizeUrlOnce(attempt.id, attempt.authorizeUrl)
      return
    }
    if (!signingIn) pendingAutoOpenAttemptId.current = null
  }, [leaving, signedIn, signingIn, busy, view, attempt, openAuthorizeUrlOnce])

  const pollMs = phase === 'initializing' ? SIGNIN_INIT_POLL_MS : SIGNIN_POLL_MS
  useEffect(() => {
    if (leaving || !signingIn) return undefined
    const timer = setInterval(() => {
      void refresh().catch(() => {})
    }, pollMs)
    return () => clearInterval(timer)
  }, [signingIn, pollMs, refresh, leaving])

  const begin = useCallback(async () => {
    if (busy || leavingRef.current) return
    const gen = ++intentGenRef.current
    const isIntentValid = () => mountedRef.current && !leavingRef.current && gen === intentGenRef.current
    setBusy(true)
    setError('')
    pendingAutoOpenAttemptId.current = null
    try {
      const next = await startSignIn({ isIntentValid })
      if (!isIntentValid()) return
      if (next?.stale || next?.superseded) return
      if (next?.available === false) {
        setError(t('Account management is not available on this host.'))
        return
      }
      const nextView = next?.view ?? null
      const nextAttempt = nextView?.attempt ?? null
      if (!nextView || nextView.status === 'credential-stored' || !nextAttempt || isDesktopAttemptSuppressed(nextAttempt.id)) return
      if (isEligibleAutoOpenView(nextView, nextAttempt.id)) {
        openAuthorizeUrlOnce(nextAttempt.id, nextAttempt.authorizeUrl)
      } else if (nextAttempt.id && (nextAttempt.phase === 'initializing' || nextAttempt.phase === 'waiting-browser')) {
        pendingAutoOpenAttemptId.current = nextAttempt.id
      }
    } catch (failure) {
      if (isIntentValid()) {
        setError(hostText(failure?.message ?? String(failure)))
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy, startSignIn, openAuthorizeUrlOnce])

  const cancel = useCallback(async () => {
    if (committing) return
    intentGenRef.current += 1
    pendingAutoOpenAttemptId.current = null
    const attemptId = attempt?.id
    if (attemptId) suppressDesktopAttemptAutoOpen(attemptId)
    if (busy || !attemptId) { complete(); return }
    setBusy(true)
    setError('')
    try {
      await cancelSignIn(attemptId)
    } catch (failure) {
      if (mountedRef.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [attempt?.id, busy, committing, cancelSignIn, complete])

  const copyLink = useCallback(async () => {
    if (!authorizeUrl) return
    const ok = await copyTextToClipboard(authorizeUrl)
    if (!mountedRef.current) return
    setCopyState(ok ? 'copied' : 'failed')
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      if (mountedRef.current) setCopyState('')
    }, 2000)
  }, [authorizeUrl])

  const phaseStatus = phase === 'initializing'
    ? t('Starting sign in…')
    : phase === 'waiting-browser'
      ? t('Continue in your browser')
      : (phase === 'exchanging' || phase === 'committing')
        ? t('Completing sign in…')
        : ''
  const failureMessage = error
    || (phase === 'expired' ? t('Sign in expired. Try again.') : '')
    || (phase === 'failed'
      ? (attempt?.errorCode === 'no-response'
        ? t('Something went wrong. Please check your network connection and try again.')
        : (attempt?.error ? hostText(String(attempt.error)) : t('Could not sign in')))
      : '')
  const copyLabel = copyState === 'copied'
    ? t('Link copied')
    : copyState === 'failed'
      ? t('Copy failed')
      : t('Copy sign-in link')

  return h(Dialog, {
    open: true,
    leaving,
    as: 'section',
    size: 'sm',
    portal: true,
    focusTrap: true,
    initialFocusRef: closeRef,
    label: t('Sign in to DeepSeek'),
    variant: 'modal',
    scrim: 'blur',
    className: 'dsb-signin-dialog',
    onClose: dismiss,
    header: h('div', { className: 'dsb-signin-head' },
      h('h2', { className: 'dsb-signin-title' }, t('Sign in to DeepSeek')),
      h('button', {
        ref: closeRef,
        type: 'button',
        className: 'bt-icon-btn',
        disabled: committing || busy,
        'aria-label': t('Close'),
        title: t('Close'),
        onClick: dismiss,
      }, h(CloseIcon))),
  },
  h('div', { className: 'dsb-signin-body' },
    signingIn
      ? h('p', { className: 'dsb-signin-note', role: 'status' }, phaseStatus || t('Complete sign-in in your browser'))
      : null,
    failureMessage
      ? h('p', { className: 'bt-error', role: 'alert' }, failureMessage)
      : null),
  h('div', { className: 'dsb-signin-foot' },
    typeof useApiKey === 'function'
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: committing || busy, onClick: useApiKey }, t('Enter a DeepSeek API key'))
      : null,
    h('div', { className: 'dsb-signin-actions' },
      signingIn
        ? [
            authorizeUrl ? h('button', { key: 'copy', type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-copy-signin-link': '', onClick: () => { void copyLink() } }, copyState === 'copied' ? h(CheckIcon) : h(CopyIcon), copyLabel) : null,
            authorizeUrl ? h('a', { key: 'open', className: 'bt-soft bt-soft-sm dsb-engine-link', href: authorizeUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in')) : null,
            h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || committing, onClick: () => { void cancel() } }, t('Cancel')),
          ]
        : [
            h('button', { key: 'close', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: dismiss }, t('Cancel')),
            h('button', { key: 'go', type: 'button', className: 'bt-send bt-soft-sm', disabled: busy, onClick: () => { void begin() } }, busy ? t('Waiting for sign-in…') : (failureMessage ? t('Try again') : t('Sign in'))),
          ])))
}
