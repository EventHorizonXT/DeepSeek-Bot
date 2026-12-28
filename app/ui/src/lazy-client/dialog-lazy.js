// Desktop-only lazy wrapper for ds-bot/src/client/ui/dialog.js.
import { Component, createElement as h, Suspense, useEffect, useRef } from 'react'
import { noteClientError } from '../../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const DIALOG_RE = /\/dialog(?:-[^/?#]+)?\.js(?:$|[?#])/i
const baseLoad = createChunkLoader(() => import('../../../../ds-bot/src/client/ui/dialog.js'), DIALOG_RE)
let lastChunkError = null

const loadDialog = (attempt = 0) => Promise.resolve()
  .then(() => baseLoad(attempt))
  .then(
    (mod) => { lastChunkError = null; return mod },
    (err) => { lastChunkError = err; throw err },
  )

const LazyDialog = createRetryableLazy(loadDialog, mod => mod.Dialog)
const resetDialog = () => {
  lastChunkError = null
  LazyDialog.reset()
}

class DialogChunkBoundary extends Component {
  state = { failed: false, rethrow: null }

  static getDerivedStateFromError(error) {
    if (lastChunkError !== null && error === lastChunkError) {
      return { failed: true, rethrow: null }
    }
    return { failed: false, rethrow: error }
  }

  componentDidCatch(error) {
    if (lastChunkError !== null && error === lastChunkError) {
      noteClientError('dialog', error)
      resetDialog()
    }
  }

  componentDidMount() {
    this.syncEscape()
  }

  componentDidUpdate(_prevProps, prevState) {
    if (prevState.failed !== this.state.failed) this.syncEscape()
  }

  componentWillUnmount() {
    globalThis.removeEventListener?.('keydown', this.onKeyDown)
  }

  onKeyDown = (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && this.props.dismiss !== 'none' && typeof this.props.onClose === 'function') {
      event.preventDefault()
      resetDialog()
      this.props.onClose()
    }
  }

  syncEscape() {
    if (this.state.failed) globalThis.addEventListener?.('keydown', this.onKeyDown)
    else globalThis.removeEventListener?.('keydown', this.onKeyDown)
  }

  retry = () => {
    resetDialog()
    this.setState({ failed: false, rethrow: null })
  }

  close = () => {
    resetDialog()
    this.setState({ failed: false, rethrow: null })
    this.props.onClose?.()
  }

  render() {
    if (this.state.rethrow !== null) throw this.state.rethrow
    if (!this.state.failed) return this.props.children
    return h('div', { className: 'dsb-card-error dsb-card-error-compact', role: 'alert', 'aria-label': this.props.label || t('Dialog') },
      h('span', null, t('This view could not be shown.')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry')),
      typeof this.props.onClose === 'function'
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.close }, t('Close'))
        : null)
  }
}

export function Dialog(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (lastChunkError !== null) resetDialog()
  }, [])
  if (props?.open === false && !props?.leaving) {
    attemptedRef.current = false
    return null
  }
  if (lastChunkError !== null && !attemptedRef.current) resetDialog()
  attemptedRef.current = true
  return h(DialogChunkBoundary, { onClose: props?.onClose, dismiss: props?.dismiss, label: props?.label },
    h(Suspense, { fallback: null }, h(LazyDialog, props)))
}

Dialog.reset = resetDialog
