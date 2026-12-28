// Desktop-only lazy wrapper for markdown-image.js.
import { Component, createElement as h, Suspense, useEffect, useRef } from 'react'
import { noteClientError } from '../../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
export { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext } from '../markdown-image-context.js'

const MARKDOWN_IMAGE_RE = /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i
const baseLoad = createChunkLoader(() => import('../markdown-image.js'), MARKDOWN_IMAGE_RE)
let lastChunkError = null

const loadMarkdownImage = (attempt = 0) => Promise.resolve()
  .then(() => baseLoad(attempt))
  .then(
    (mod) => { lastChunkError = null; return mod },
    (err) => { lastChunkError = err; throw err },
  )

const LazyMarkdownImage = createRetryableLazy(loadMarkdownImage, mod => mod.MarkdownImage)
const resetMarkdownImage = () => {
  lastChunkError = null
  LazyMarkdownImage.reset()
}

class MarkdownImageChunkBoundary extends Component {
  state = { failed: false, rethrow: null }

  static getDerivedStateFromError(error) {
    if (lastChunkError !== null && error === lastChunkError) {
      return { failed: true, rethrow: null }
    }
    return { failed: false, rethrow: error }
  }

  componentDidCatch(error) {
    if (lastChunkError !== null && error === lastChunkError) {
      noteClientError('markdown-image', error)
      resetMarkdownImage()
    }
  }

  retry = (event) => {
    event?.preventDefault?.()
    event?.stopPropagation?.()
    resetMarkdownImage()
    this.setState({ failed: false, rethrow: null })
  }

  render() {
    if (this.state.rethrow !== null) throw this.state.rethrow
    if (!this.state.failed) return this.props.children
    const label = this.props.alt || t('Image')
    return h('span', { className: 'bt-md-img-fallback', role: 'status' },
      h('span', null, label),
      this.props.inLink
        ? null
        : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: this.retry }, t('Retry')))
  }
}

export function MarkdownImage(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (lastChunkError !== null) resetMarkdownImage()
  }, [])
  if (lastChunkError !== null && !attemptedRef.current) resetMarkdownImage()
  attemptedRef.current = true
  return h(MarkdownImageChunkBoundary, { alt: props?.alt, inLink: Boolean(props?.inLink) },
    h(Suspense, { fallback: h('span', { className: 'bt-md-img-pending', 'data-bt-img-pending': '' }) },
      h(LazyMarkdownImage, props)))
}

MarkdownImage.reset = resetMarkdownImage
