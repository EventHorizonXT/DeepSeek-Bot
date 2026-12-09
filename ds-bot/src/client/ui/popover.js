// Canonical anchored popover / menu carrier (`PopoverMenu`, `useAnchoredMenu`,
// `useInlineMenu`, `Collapse`, `HoverTip`, `useHoverIntent`, `createHoverGroup`,
// `useScrollFade`).
//
// Consolidates viewport-aware anchor placement, portal rendering, spring exit linger,
// Escape priority, outside-click dismissal, keyboard menu stepping, intent-aware hover
// timing (warm-up + bridge grace), and scroll-edge fade masks into one module.
import { createElement as h, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SPRING_SHAPE, SPRING_TAP, noHover, stepMenuFocus, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { registerPopupOwner } from '../popup-ownership.js'

export const MENU_EXIT_MS = 120
export const TIP_EXIT_MS = 100

// Intent-aware hover delays: filter accidental pointer pass-through on first entry,
// switch immediately (0ms) while moving inside a warmed group, and cool back down
// after leaving the group. Leave delays bridge small gaps into interactive popovers.
export const HOVER_TIMING = Object.freeze({
  LIGHT_OPEN_MS: 380,
  CARD_OPEN_MS: 450,
  PREVIEW_OPEN_MS: 720,
  WARM_RESET_MS: 400,
  BRIDGE_LEAVE_MS: 200,
  CARD_LEAVE_MS: 280,
})

// Shared state for a group of peer hover targets (toolbar buttons, list rows).
// Once any member opens, sibling targets open with 0ms delay and claim focus from the
// previous member; leaving every member resets warmth after `resetMs`.
export function createHoverGroup(resetMs = HOVER_TIMING.WARM_RESET_MS) {
  let warm = false
  let coolTimer = null
  let active = null

  const clearCool = () => {
    if (coolTimer !== null) { clearTimeout(coolTimer); coolTimer = null }
  }

  return {
    isWarm: () => warm,
    claim(member) {
      clearCool()
      warm = true
      if (active && active !== member) {
        const previous = active
        active = member
        previous.yield?.()
      } else {
        active = member
      }
    },
    release(member, { cool = true } = {}) {
      if (active === member) active = null
      if (!cool) {
        clearCool()
        warm = false
        return
      }
      if (active !== null) return
      clearCool()
      coolTimer = setTimeout(() => {
        coolTimer = null
        if (active === null) warm = false
      }, resetMs)
    },
    reset() {
      clearCool()
      warm = false
      if (active) {
        const previous = active
        active = null
        previous.yield?.()
      }
    },
  }
}

// Intent-aware hover timer with group warm-up, single-active sibling handoff, and
// leave grace for interactive popovers. Returns handlers for trigger & popup surfaces.
export function useHoverIntent({
  group = null,
  openDelay = HOVER_TIMING.LIGHT_OPEN_MS,
  closeDelay = 0,
  disabled = false,
  onOpen,
  onClose,
} = {}) {
  const openTimer = useRef(null)
  const closeTimer = useRef(null)
  const isOpenRef = useRef(false)
  const mounted = useRef(true)
  const callbacks = useRef({ onOpen, onClose })
  callbacks.current = { onOpen, onClose }

  const clearOpen = () => {
    if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null }
  }
  const clearClose = () => {
    if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null }
  }

  const member = useRef(null)
  if (member.current === null) {
    member.current = {
      yield() {
        clearOpen()
        clearClose()
        if (!isOpenRef.current) return
        isOpenRef.current = false
        if (mounted.current) callbacks.current.onClose?.('yield')
      },
    }
  }

  const openNow = useCallback((reason = 'hover') => {
    clearOpen()
    clearClose()
    if (isOpenRef.current) return
    isOpenRef.current = true
    group?.claim(member.current)
    callbacks.current.onOpen?.(reason)
  }, [group])

  const closeNow = useCallback((reason = 'leave', { cool = true } = {}) => {
    clearOpen()
    clearClose()
    const wasOpen = isOpenRef.current
    isOpenRef.current = false
    group?.release(member.current, { cool })
    if (wasOpen) callbacks.current.onClose?.(reason)
  }, [group])

  const scheduleOpen = useCallback((immediate = false) => {
    if (disabled || (typeof window !== 'undefined' && noHover())) return
    clearClose()
    if (isOpenRef.current) return
    if (immediate || openDelay <= 0 || group?.isWarm()) {
      openNow('hover')
      return
    }
    if (openTimer.current !== null) return
    openTimer.current = setTimeout(() => {
      openTimer.current = null
      if (mounted.current) openNow('hover')
    }, openDelay)
  }, [disabled, openDelay, group, openNow])

  const scheduleClose = useCallback((delay = closeDelay) => {
    clearOpen()
    if (!isOpenRef.current) return
    if (delay <= 0) {
      closeNow('leave')
      return
    }
    if (closeTimer.current !== null) return
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      if (mounted.current) closeNow('leave')
    }, delay)
  }, [closeDelay, closeNow])

  const cancelClose = useCallback(() => {
    clearClose()
  }, [])

  useEffect(() => {
    if (disabled && (isOpenRef.current || openTimer.current !== null)) closeNow('disabled', { cool: false })
  }, [disabled, closeNow])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearOpen()
      clearClose()
      if (isOpenRef.current) {
        isOpenRef.current = false
        group?.release(member.current, { cool: true })
      }
    }
  }, [group])

  return {
    scheduleOpen,
    scheduleClose,
    cancelClose,
    openNow,
    closeNow,
    isOpen: () => isOpenRef.current,
  }
}

// Measures whether a scroll box has hidden overflow at its start/end edges and returns
// the fade token ('top'|'bottom'|'both' for y; 'start'|'end'|'both' for x; '' if none).
export function measureScrollFade(el, axis = 'y', threshold = 2) {
  if (!el) return ''
  if (axis === 'x') {
    const max = (el.scrollWidth ?? 0) - (el.clientWidth ?? 0)
    if (max <= threshold) return ''
    const pos = Math.abs(el.scrollLeft ?? 0)
    const start = pos > threshold
    const end = pos < max - threshold
    return start && end ? 'both' : start ? 'start' : end ? 'end' : ''
  }
  const max = (el.scrollHeight ?? 0) - (el.clientHeight ?? 0)
  if (max <= threshold) return ''
  const top = (el.scrollTop ?? 0) > threshold
  const bottom = (el.scrollTop ?? 0) < max - threshold
  return top && bottom ? 'both' : top ? 'top' : bottom ? 'bottom' : ''
}

// Keeps `data-fade` (vertical) or `data-fade-x` (horizontal) synced on a scrollable element
// so CSS can apply edge fade masks only where clipped content exists.
export function useScrollFade(ref, { axis = 'y', active = true, threshold = 2 } = {}) {
  useLayoutEffect(() => {
    if (!active) return undefined
    const el = ref?.current
    if (!el) return undefined
    const attr = axis === 'x' ? 'data-fade-x' : 'data-fade'
    const sync = () => {
      const next = measureScrollFade(el, axis, threshold)
      if (next) el.setAttribute?.(attr, next)
      else el.removeAttribute?.(attr)
    }
    sync()
    el.addEventListener?.('scroll', sync, { passive: true })
    let observer = null
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(sync)
      observer.observe(el)
      for (const child of el.children ?? []) observer.observe(child)
    }
    return () => {
      el.removeEventListener?.('scroll', sync)
      observer?.disconnect()
    }
  }, [ref, axis, active, threshold])
}

// Places a compact tooltip above or below its trigger within the viewport safe zone.
export function measureTipPlace(rect, side = 'top') {
  if (!rect || (rect.width === 0 && rect.height === 0) || typeof window === 'undefined') return null
  const margin = 12
  const gap = 6
  const vw = window.innerWidth
  const vh = viewBottom()
  const cx = Math.max(margin + 40, Math.min(rect.left + rect.width / 2, vw - margin - 40))
  const preferTop = side !== 'bottom'
  const above = rect.top - margin - gap
  const below = vh - rect.bottom - margin - gap
  const placeTop = preferTop ? (above >= 34 || above >= below) : !(below >= 34 || below >= above)
  return placeTop
    ? { left: Math.round(cx), bottom: Math.round(window.innerHeight - rect.top + gap), side: 'top' }
    : { left: Math.round(cx), top: Math.round(rect.bottom + gap), side: 'bottom' }
}

// Lightweight intent-aware tooltip sharing warm-up state across peer buttons.
// On touch devices (`noHover()`), renders children unchanged without creating a floating bubble.
export function HoverTip({
  label,
  group = null,
  side = 'top',
  openDelay = HOVER_TIMING.LIGHT_OPEN_MS,
  disabled = false,
  className = '',
  children,
}) {
  const tipId = useId()
  const wrap = useRef(null)
  const yielded = useRef(false)
  const [place, setPlace] = useState(null)
  const [shownPlace, leaving] = useLinger(place, TIP_EXIT_MS)
  const active = Boolean(label) && !disabled
  const tick = useViewport(place !== null)

  const openTip = useCallback(() => {
    yielded.current = false
    const rect = wrap.current?.getBoundingClientRect?.()
    const next = measureTipPlace(rect, side)
    if (next) setPlace(next)
  }, [side])

  const closeTip = useCallback((reason) => {
    yielded.current = reason === 'yield'
    setPlace(null)
  }, [])

  const hover = useHoverIntent({
    group,
    openDelay,
    closeDelay: 0,
    disabled: !active,
    onOpen: openTip,
    onClose: closeTip,
  })

  useLayoutEffect(() => {
    if (place === null) return
    const rect = wrap.current?.getBoundingClientRect?.()
    const next = measureTipPlace(rect, side)
    if (next && (next.left !== place.left || next.top !== place.top || next.bottom !== place.bottom || next.side !== place.side)) {
      setPlace(next)
    }
  }, [tick, side])

  useEffect(() => {
    if (place === null || typeof window === 'undefined') return undefined
    const hide = () => hover.closeNow('dismiss', { cool: false })
    const onKey = (event) => { if (event.key === 'Escape') hide() }
    window.addEventListener('scroll', hide, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [place, hover])

  const portal = shownPlace && !(leaving && yielded.current) && active && typeof document !== 'undefined' && document.body
    ? createPortal(h('div', {
      id: tipId,
      role: 'tooltip',
      className: 'bt-hover-tip',
      'data-side': shownPlace.side,
      'data-leaving': leaving ? '' : undefined,
      style: {
        left: shownPlace.left,
        ...(shownPlace.top !== undefined ? { top: shownPlace.top } : { bottom: shownPlace.bottom }),
      },
    }, label), document.body)
    : null

  return h('span', {
    ref: wrap,
    className: className ? `bt-tip-wrap ${className}` : 'bt-tip-wrap',
    'aria-describedby': place !== null && active ? tipId : undefined,
    onMouseEnter: () => hover.scheduleOpen(false),
    onMouseLeave: () => hover.scheduleClose(0),
    onMouseDown: () => hover.closeNow('press', { cool: false }),
    onFocus: (event) => {
      if (event?.target?.matches?.(':focus-visible')) hover.openNow('focus')
    },
    onBlur: () => hover.closeNow('blur', { cool: false }),
  }, children, portal)
}

// A menu that opens under its trigger, or above when the window has no room below.
// A click outside, Escape, or scrolling the page or a trigger ancestor closes it.
export function useAnchoredMenu(minWidth = 240, align = 'right', onDismiss) {
  const [anchor, setAnchor] = useState(null)
  const [place, setPlace] = useState(null)
  const [shownPlace, leaving] = useLinger(place, MENU_EXIT_MS)
  const button = useRef(null)
  const menu = useRef(null)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  useLayoutEffect(() => registerPopupOwner(button, menu), [button, menu])
  const tick = useViewport(anchor !== null || Boolean(shownPlace))
  const close = () => { setAnchor(null); setPlace(null) }
  const dismiss = (reason) => {
    close()
    dismissRef.current?.(reason)
  }
  useEffect(() => {
    if (place === null) return undefined
    const onDown = (event) => {
      if (menu.current?.contains(event.target) || button.current?.contains(event.target)) return
      dismiss('outside')
    }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    const onScroll = ({ target }) => {
      if (target !== document && !(target instanceof Element)) return
      if (menu.current?.contains(target)) return
      if (target === document || target === document.scrollingElement || target.contains(button.current)) dismiss('scroll')
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [place])
  useEscape(() => { dismiss('escape'); button.current?.focus() }, place !== null, { priority: ESCAPE_PRIORITY.MENU })
  const open = () => setAnchor({})
  useLayoutEffect(() => {
    if (anchor === null || !button.current) return
    const rect = button.current.getBoundingClientRect()
    const width = Math.min(Math.max(minWidth, rect.width), window.innerWidth - 16)
    const rawLeft = align === 'left' ? rect.left : rect.right - width
    const left = Math.max(8, Math.min(rawLeft, window.innerWidth - width - 8))
    const below = viewBottom() - rect.bottom
    const originX = align === 'left' ? 'left' : 'right'
    setPlace(below >= 260 || below >= rect.top
      ? { left, width, top: rect.bottom + 4, maxHeight: below - 16, '--bt-origin': `top ${originX}` }
      : { left, width, bottom: viewBottom() - rect.top + 4, maxHeight: rect.top - 16, '--bt-origin': `bottom ${originX}` })
  }, [anchor, tick, minWidth, align])
  return { isOpen: place !== null, shownPlace, leaving, button, menu, open, close }
}

// The same menu opened in the flow under its trigger, so what follows it moves with it.
export function useInlineMenu() {
  const [isOpen, setOpen] = useState(false)
  const root = useRef(null)
  const button = useRef(null)
  const menu = useRef(null)
  const close = () => setOpen(false)
  useEffect(() => {
    if (!isOpen) return undefined
    const onDown = (event) => { if (!root.current?.contains(event.target)) close() }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [isOpen])
  useEscape(() => { close(); button.current?.focus() }, isOpen, { priority: ESCAPE_PRIORITY.MENU })
  return { isOpen, root, button, menu, open: () => setOpen(true), close }
}

// Content that grows from nothing and shrinks back to nothing in the flow on SPRING_SHAPE.
export function Collapse({ open, children }) {
  const [shown] = useLinger(open, SPRING_SHAPE.duration)
  const [expanded, setExpanded] = useState(open)
  const box = useRef(null)
  const last = useRef(children)
  if (open) last.current = children
  useLayoutEffect(() => {
    if (open) void box.current?.offsetHeight
    setExpanded(open)
  }, [open])
  if (!shown) return null
  return h('div', { ref: box, className: 'bt-collapse', 'data-open': expanded || undefined },
    h('div', { className: 'bt-collapse-in' }, open ? children : last.current))
}

// Declarative portal popover menu backed by `useAnchoredMenu`, with scroll-edge fades
// when capped height clips overflow items.
export function PopoverMenu({
  menuRef,
  place,
  leaving = false,
  label,
  role = 'menu',
  className = '',
  style = null,
  children,
}) {
  const scrollRef = useRef(null)
  useScrollFade(scrollRef, { axis: 'y', active: Boolean(place) && !leaving })
  if (!place || typeof document === 'undefined') return null
  const up = place.bottom !== undefined
  const classes = ['bt-menu', up ? 'bt-menu-up' : '', className].filter(Boolean).join(' ')
  return createPortal(h('div', {
    ref: menuRef,
    className: classes,
    role,
    'aria-label': label,
    'data-leaving': leaving ? '' : undefined,
    style: style ? { ...place, ...style } : place,
  }, h('div', { ref: scrollRef, className: 'bt-menu-scroll', role: 'none' }, children)), document.body)
}

export const POPOVER_CSS = `
:where(.bt-tip-wrap){display:inline-flex;align-items:center}
:where(.bt-menu:has(>.bt-menu-scroll)){padding:0;overflow:hidden}
:where(.bt-menu-scroll){flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:6px;display:flex;flex-direction:column;gap:2px;box-sizing:border-box}
:where(.bt-hover-tip){position:fixed;z-index:70;pointer-events:none;max-width:min(240px,calc(100vw - 24px));padding:4px 8px;border-radius:6px;background:var(--bt-card);border:.5px solid var(--bt-line-2);box-shadow:var(--bt-glass-shadow);color:var(--bt-ink);font-family:var(--bt-font);font-size:12px;line-height:16px;font-weight:450;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transform:translateX(-50%);transform-origin:bottom center;animation:bt-tip-in ${SPRING_TAP.duration}ms ${SPRING_TAP.easing},bt-veil-in .12s ease-out}
:where(.bt-hover-tip[data-side=bottom]){transform-origin:top center;animation-name:bt-tip-in-down,bt-veil-in}
:where(.bt-hover-tip[data-leaving]){animation:bt-tip-out .1s ease-out forwards}
@keyframes bt-tip-in{from{opacity:0;translate:0 3px;scale:.95}}
@keyframes bt-tip-in-down{from{opacity:0;translate:0 -3px;scale:.95}}
@keyframes bt-tip-out{to{opacity:0;scale:.96}}
@media (prefers-reduced-motion:reduce){:where(.bt-hover-tip){animation:bt-fade .08s ease-out}:where(.bt-hover-tip[data-leaving]){animation:none;opacity:0}}
`
