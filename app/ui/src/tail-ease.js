import { useLayoutEffect } from 'react'
import { reducedEffects, reducedMotion } from '../../../ds-bot/src/client/motion.js'
import { liveSprings } from '../../../ds-bot/src/client/springs.js'
import { SPRINGS } from '../../../ds-bot/src/shared/motion-springs.js'

const atTail = node => node.scrollHeight - node.clientHeight - node.scrollTop <= 1

// Where the first message that starts inside the view stands, and the one before it, for when
// the first is the card that goes. Everything that changes at the tail moves them, and a
// height corrected further up does not.
function placesOf(flow, top, drawn) {
  const places = []
  for (let child = flow.lastElementChild; child; child = child.previousElementSibling) {
    const rect = child.getBoundingClientRect()
    if (rect.height === 0) continue
    if (rect.top - drawn >= top) places.length = 0
    places.push({ child, top: rect.top - drawn })
    if (rect.top - drawn < top) break
  }
  return places
}

// A chat that follows its end is put there at once whenever something at the tail changes
// height, so a card that folds while the next rows come in would throw the page up and down.
// The page is drawn where it was instead, and one spring takes it to its place, however many
// changes arrive on the way.
export function createTailEase(node) {
  let flow = null
  let places = []
  let height = 0
  let drawn = 0
  const draw = (y) => {
    const ratio = globalThis.devicePixelRatio || 1
    drawn = Math.round(y * ratio) / ratio
    flow.style.translate = drawn === 0 ? '' : `0 ${drawn}px`
    // Drawn low, the flow would add to the scroll range it is measured against.
    if (flow.parentElement) flow.parentElement.style.overflowY = drawn > 0 ? 'clip' : ''
  }
  const springs = liveSprings(({ y }) => { if (flow) draw(y) })
  const forget = () => { places = [] }
  const clear = () => {
    springs.reset()
    if (flow && drawn !== 0) draw(0)
    forget()
  }
  // Runs after the scroller was put back at its end, before the frame is painted.
  const sync = () => {
    const now = node.querySelector('[data-bt-flow]')
    if (now !== flow) { clear(); flow = now }
    if (!flow || node.clientHeight === 0 || node.scrollHeight <= node.clientHeight || !atTail(node)) { forget(); return }
    const seen = places.find(({ child }) => child.parentElement === flow && child.getBoundingClientRect().height > 0)
    if (seen && height === node.clientHeight) {
      const by = seen.top - (seen.child.getBoundingClientRect().top - drawn)
      if (Math.abs(by) > height) clear()
      else if (Math.abs(by) > 0.5 && !reducedMotion() && !reducedEffects()) {
        const y = (springs.current()?.y ?? 0) + by
        springs.shift('y', by, y > 0 ? SPRINGS.follow : SPRINGS.sink)
        draw(springs.current().y)
      }
    }
    height = node.clientHeight
    places = placesOf(flow, node.getBoundingClientRect().top, drawn)
  }
  return { sync, forget, clear }
}

// `deps` are those of the observer that keeps the scroller at its end, which has to run first.
export function useTailEase(scrollerRef, sessionId, deps) {
  useLayoutEffect(() => {
    const node = scrollerRef.current
    const column = node?.querySelector?.(':scope > .dsb-column')
    if (!column || typeof ResizeObserver !== 'function') return undefined
    const ease = createTailEase(node)
    // The reader moved the page: what it shows next is no change at the tail.
    const onScroll = () => { if (!atTail(node)) ease.forget() }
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
