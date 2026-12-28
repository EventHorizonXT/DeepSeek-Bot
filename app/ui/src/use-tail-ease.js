import { useLayoutEffect } from 'react'
import { atTail, createTailEase } from './tail-ease.js'

// `deps` are those of the observer that keeps the scroller at its end, which has to run first.
// `scrollTo` may be new on every render and is left out: a rerun would end the glide.
export function useTailEase(scrollerRef, sessionId, scrollTo, deps) {
  useLayoutEffect(() => {
    const node = scrollerRef.current
    const column = node?.querySelector?.(':scope > .dsb-column')
    if (!column || typeof ResizeObserver !== 'function') return undefined
    const ease = createTailEase(node, top => scrollTo(node, top))
    const onScroll = () => { if (!atTail(node)) ease.release() }
    const observer = new ResizeObserver(ease.sync)
    node.dataset.tailEase = ''
    node.addEventListener('scroll', onScroll, { passive: true })
    observer.observe(column)
    observer.observe(node)
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', onScroll)
      delete node.dataset.tailEase
      ease.clear()
    }
  }, [scrollerRef, sessionId, ...deps])
}
