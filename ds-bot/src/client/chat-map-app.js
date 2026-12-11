// Thread Map Side App: a restrained, native branching timeline and leftover
// to-do list inside the Bot right sidebar (`BotPanel`).
// Keeps only the essentials: starting goal, precision SVG branch/merge rail,
// click-to-jump transcript navigation, and a minimal follow-up checklist.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { hostText, language, t } from './i18n.js'
import { CheckIcon, CloseIcon, PlusIcon, RefreshIcon } from './icons.js'
import { findMessageRow, highlightMessage } from './message-jump.js'
import { currentPart, turnOutlineOf } from './text.js'
import { Segmented } from './ui/controls.js'
import { applyBranchCollapse, computeFlowGraph, lineageOf } from '../shared/chat-map.js'

const SendDraftIcon = () => h('svg', {
  width: 13, height: 13, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M4.5 10h11M11 5.5L15.5 10 11 14.5' }))

const ShareGroupIcon = () => h('svg', {
  width: 13, height: 13, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
},
  h('circle', { cx: 7.5, cy: 7.5, r: 2.5 }),
  h('path', { d: 'M3.2 15.6c.5-2.2 2.1-3.6 4.3-3.6s3.8 1.4 4.3 3.6' }),
  h('path', { d: 'M13 6.3a2.3 2.3 0 0 1 0 4.2M14.5 12.6c1.1.5 1.9 1.5 2.2 3' }))

function formatTurnLabel(turn, endTurn) {
  if (!Number.isInteger(turn)) return ''
  if (Number.isInteger(endTurn) && endTurn > turn) return `T${turn}–${endTurn}`
  return `T${turn}`
}

function sameText(a, b) {
  const norm = s => String(s ?? '').replace(/…+$/, '').replace(/\s+/g, '').trim().toLowerCase()
  const na = norm(a)
  const nb = norm(b)
  return Boolean(na && nb && na === nb)
}

function formatShortTime(ms) {
  if (!Number.isFinite(ms)) return ''
  try {
    const d = new Date(ms)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } catch { return '' }
}

function laneToneClass(lane) {
  if (lane === 1) return 'bt-cmap-lane-1'
  if (lane >= 2) return 'bt-cmap-lane-2'
  return 'bt-cmap-lane-0'
}

/**
 * Passively tracks which turn is closest to the upper-middle reading line
 * of the active chat transcript while Thread Map is visible.
 */
function useActiveTranscriptTurn(sessionId, enabled) {
  const [activeTurn, setActiveTurn] = useState(null)
  useEffect(() => {
    if (!enabled || !sessionId || typeof document === 'undefined') {
      setActiveTurn(null)
      return undefined
    }
    let frame = 0
    const measure = () => {
      frame = 0
      const scroller = document.querySelector('[data-bt-scroll]')
      if (!scroller) return
      const box = scroller.getBoundingClientRect()
      const focusY = box.top + Math.min(box.height * 0.36, 260)
      const rows = scroller.querySelectorAll('[data-bt-message-turn]')
      let bestTurn = null
      let bestDist = Infinity
      for (const row of rows) {
        const turn = Number(row.getAttribute('data-bt-message-turn'))
        if (!Number.isInteger(turn)) continue
        const r = row.getBoundingClientRect()
        if (r.bottom < box.top || r.top > box.bottom) continue
        const dist = Math.abs(r.top - focusY)
        if (dist < bestDist) {
          bestDist = dist
          bestTurn = turn
        }
      }
      if (bestTurn !== null) setActiveTurn(prev => (prev === bestTurn ? prev : bestTurn))
    }
    const schedule = () => {
      if (!frame && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(measure)
    }
    const onScroll = (event) => {
      if (event?.target instanceof Element && !event.target.hasAttribute('data-bt-scroll')) return
      schedule()
    }
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', schedule)
    }
  }, [sessionId, enabled])
  return activeTurn
}

function FlowRailSvg({ graph, lineage, activeNodeId, inViewNodeId, selectedNodeId }) {
  if (graph.points.length === 0) return null
  const dimming = lineage !== null
  return h('svg', {
    className: 'bt-cmap-rail',
    width: graph.railWidth,
    height: graph.height,
    viewBox: `0 0 ${graph.railWidth} ${graph.height}`,
    'aria-hidden': true,
  },
  graph.edges.map((edge) => {
    const lit = !dimming || lineage.edgeIds.has(edge.id)
    const cls = [
      'bt-cmap-edge',
      `bt-cmap-edge-${edge.kind}`,
      laneToneClass(edge.lane),
      dimming ? (lit ? 'is-lit' : 'is-dim') : '',
    ].filter(Boolean).join(' ')
    return h('path', { key: edge.id, d: edge.d, className: cls })
  }),
  graph.stubs.map((stub) => {
    const lit = !dimming || lineage.nodeIds.has(stub.nodeId)
    const cls = [
      'bt-cmap-stub',
      laneToneClass(stub.lane),
      dimming ? (lit ? 'is-lit' : 'is-dim') : '',
    ].filter(Boolean).join(' ')
    return h('line', { key: stub.id, x1: stub.x, y1: stub.y1, x2: stub.x, y2: stub.y2, className: cls })
  }),
  graph.points.map((pt) => {
    const lit = !dimming || lineage.nodeIds.has(pt.id)
    const isNow = pt.id === inViewNodeId
    const isSelected = pt.id === selectedNodeId || pt.id === activeNodeId
    const isSide = (pt.lane ?? 0) > 0
    const groupCls = [
      'bt-cmap-pt',
      `bt-cmap-pt-${pt.kind}`,
      laneToneClass(pt.lane),
      dimming ? (lit ? 'is-lit' : 'is-dim') : '',
      isNow ? 'is-now' : '',
      isSelected ? 'is-selected' : '',
    ].filter(Boolean).join(' ')
    const focusRing = (isNow || isSelected)
      ? h('circle', { cx: pt.x, cy: pt.y, r: 7, className: 'bt-cmap-pt-ring' })
      : null

    if (pt.kind === 'origin') {
      return h('g', { key: pt.id, className: groupCls },
        focusRing,
        h('circle', { cx: pt.x, cy: pt.y, r: 4, className: 'bt-cmap-pt-origin' }))
    }
    if (pt.kind === 'merge') {
      return h('g', { key: pt.id, className: groupCls },
        focusRing,
        h('circle', { cx: pt.x, cy: pt.y, r: 4.2, className: 'bt-cmap-pt-merge-outer' }),
        h('circle', { cx: pt.x, cy: pt.y, r: 1.7, className: 'bt-cmap-pt-merge-inner' }))
    }
    if (pt.kind === 'decision') {
      return h('g', { key: pt.id, className: groupCls },
        focusRing,
        h('rect', {
          x: pt.x - 3.1,
          y: pt.y - 3.1,
          width: 6.2,
          height: 6.2,
          rx: 1.1,
          transform: `rotate(45 ${pt.x} ${pt.y})`,
          className: 'bt-cmap-pt-decision',
        }))
    }
    if (isSide || pt.kind === 'open' || pt.status === 'open') {
      return h('g', { key: pt.id, className: groupCls },
        focusRing,
        h('circle', { cx: pt.x, cy: pt.y, r: 3.5, className: 'bt-cmap-pt-open' }))
    }
    return h('g', { key: pt.id, className: groupCls },
      focusRing,
      h('circle', { cx: pt.x, cy: pt.y, r: pt.status === 'active' ? 3.5 : 3, className: 'bt-cmap-pt-fill' }))
  }))
}

function FlowNodeRow({
  node,
  mergedBranchLabels,
  isBranchHead,
  branchSize,
  hiddenCount,
  isCollapsed,
  openTodoCount,
  showPartTag,
  dimmed,
  isSelected,
  isInView,
  earlierHint,
  readOnly,
  todoBusy,
  onHover,
  onJump,
  onToggleCollapse,
  onOpenTodosForNode,
  onAskNode,
  onAddTodoFromNode,
  registerAnchor,
}) {
  const turnLabel = formatTurnLabel(node.turn, node.endTurn)
  const timeLabel = formatShortTime(node.time)
  const isSide = (node.lane ?? 0) > 0
  const showSummary = Boolean(node.summary && !sameText(node.title, node.summary))
  const showCollapse = isBranchHead && branchSize > 1
  const hasMeta = Boolean(
    showPartTag
    || node.speaker
    || mergedBranchLabels.length > 0
    || showCollapse
    || openTodoCount > 0,
  )
  const rowCls = [
    'bt-cmap-row',
    laneToneClass(node.lane),
    isSide ? 'is-side' : 'is-main',
    !readOnly ? 'has-acts' : '',
    dimmed ? 'is-dim' : '',
    isSelected ? 'is-selected' : '',
    isInView ? 'is-now' : '',
  ].filter(Boolean).join(' ')

  return h('div', {
    role: 'listitem',
    className: rowCls,
    'data-node-id': node.id,
    'data-kind': node.kind,
    'data-lane': node.lane ?? 0,
    onMouseEnter: () => onHover(node.id),
    onMouseLeave: () => onHover(null),
  },
  h('button', {
    type: 'button',
    className: hasMeta || earlierHint ? 'bt-cmap-row-hit has-meta' : 'bt-cmap-row-hit',
    'aria-current': isSelected || isInView ? 'location' : undefined,
    title: turnLabel ? t('Jump to {turn}', { turn: turnLabel }) : t('Jump to message'),
    onClick: () => onJump(node),
  },
  h('span', { className: 'bt-cmap-row-head' },
    h('span', { className: 'bt-cmap-dot-anchor', ref: el => registerAnchor(node.id, el), 'aria-hidden': true }),
    h('span', { className: 'bt-cmap-row-title' }, node.title),
    turnLabel ? h('span', { className: 'bt-cmap-turn', title: timeLabel || undefined }, turnLabel) : null),
  showSummary ? h('span', { className: 'bt-cmap-row-sum' }, node.summary) : null),

  !readOnly
    ? h('div', { className: 'bt-cmap-row-acts' },
        h('button', {
          type: 'button',
          className: 'bt-cmap-act',
          disabled: todoBusy,
          title: t('Save as to-do'),
          'aria-label': t('Save as to-do'),
          onClick: (event) => { event.stopPropagation(); onAddTodoFromNode(node) },
        }, h(PlusIcon)),
        h('button', {
          type: 'button',
          className: 'bt-cmap-act',
          title: t('Add to chat'),
          'aria-label': t('Add to chat'),
          onClick: (event) => { event.stopPropagation(); onAskNode(node) },
        }, h(SendDraftIcon)))
    : null,

  hasMeta
    ? h('div', { className: 'bt-cmap-row-meta' },
        mergedBranchLabels.length > 0
          ? h('span', { className: 'bt-cmap-meta-text' }, t('Merged {label}', { label: mergedBranchLabels.join(', ') }))
          : null,
        showPartTag ? h('span', { className: 'bt-cmap-meta-text' }, t('Part {n}', { n: (node.partIndex ?? 0) + 1 })) : null,
        node.speaker ? h('span', { className: 'bt-cmap-meta-text' }, node.speaker) : null,
        showCollapse
          ? h('button', {
              type: 'button',
              className: 'bt-cmap-meta-btn',
              'aria-expanded': !isCollapsed,
              onClick: (event) => { event.stopPropagation(); onToggleCollapse(node.branchId) },
            }, isCollapsed
              ? t('+{count} hidden', { count: hiddenCount })
              : t('Fold {count}', { count: branchSize }))
          : null,
        openTodoCount > 0
          ? h('button', {
              type: 'button',
              className: 'bt-cmap-meta-btn bt-cmap-meta-todo',
              onClick: (event) => { event.stopPropagation(); onOpenTodosForNode(node.id) },
            }, openTodoCount === 1 ? t('1 to-do') : t('{count} to-dos', { count: openTodoCount }))
          : null)
    : null,

  earlierHint
    ? h('div', { className: 'bt-cmap-earlier' },
        node.snippet && !sameText(node.title, node.snippet)
          ? h('blockquote', { className: 'bt-cmap-earlier-quote' }, node.snippet)
          : null,
        h('p', { className: 'bt-cmap-earlier-note' }, t('This node is in an earlier part. Scroll up in the chat to load earlier messages.')))
    : null)
}

function TodoRow({ item, isGroup, readOnly, busy, highlighted, onToggle, onRemove, onJump, onAsk, onSyncRoom }) {
  const turnLabel = Number.isInteger(item.turn) ? `T${item.turn}` : ''
  const isShared = item.source === 'room' || Boolean(item.syncedRoomTodoId)
  return h('div', {
    role: 'listitem',
    className: ['bt-cmap-todo', item.done ? 'is-done' : '', highlighted ? 'is-highlight' : ''].filter(Boolean).join(' '),
    'data-todo-id': item.id,
  },
  h('label', { className: 'bt-cmap-todo-check', 'data-checked': item.done || undefined },
    h('input', {
      type: 'checkbox',
      className: 'bt-cmap-cb-in',
      checked: item.done === true,
      disabled: readOnly || busy,
      'aria-label': item.done ? t('Mark incomplete: {text}', { text: item.text }) : t('Mark complete: {text}', { text: item.text }),
      onChange: () => onToggle(item),
    }),
    h('span', { className: 'bt-cmap-cb', 'aria-hidden': true }, item.done ? h(CheckIcon) : null)),
  h('div', { className: 'bt-cmap-todo-body' },
    h('span', { className: 'bt-cmap-todo-text' }, item.text),
    (turnLabel || isShared)
      ? h('div', { className: 'bt-cmap-todo-meta' },
          turnLabel
            ? h('button', {
                type: 'button',
                className: 'bt-cmap-meta-btn',
                title: t('Jump to {turn}', { turn: turnLabel }),
                onClick: () => onJump(item),
              }, turnLabel)
            : null,
          isShared ? h('span', { className: 'bt-cmap-meta-text' }, t('Shared')) : null)
      : null),
  h('div', { className: 'bt-cmap-todo-acts' },
    !readOnly && !item.done
      ? h('button', {
          type: 'button',
          className: 'bt-cmap-act',
          title: t('Add to chat'),
          'aria-label': t('Add to chat'),
          onClick: () => onAsk(item),
        }, h(SendDraftIcon))
      : null,
    !readOnly && isGroup && !isShared
      ? h('button', {
          type: 'button',
          className: 'bt-cmap-act',
          disabled: busy,
          title: t('Add to group to-dos'),
          'aria-label': t('Add to group to-dos'),
          onClick: () => onSyncRoom(item),
        }, h(ShareGroupIcon))
      : null,
    !readOnly
      ? h('button', {
          type: 'button',
          className: 'bt-cmap-act bt-cmap-act-del',
          disabled: busy,
          title: t('Remove to-do'),
          'aria-label': t('Remove to-do'),
          onClick: () => onRemove(item),
        }, h(CloseIcon))
      : null))
}

const noSessions = () => ''
const noStatus = () => false

export function ChatMapView({ subject, roster, actions, visible = true, useSessions = noSessions, useSessionStatus = noStatus }) {
  const bot = roster?.byId?.[subject]
  const room = roster?.roomsById?.[subject]
  const isGroup = room !== undefined
  const scopeId = bot?.id ?? room?.id ?? subject
  const activeSessionId = bot ? currentPart(bot) : (room ? (room.sessionId ?? room.id) : subject)
  const readOnly = Boolean(roster?.readOnly)

  const turnSignal = useSessions((list) => {
    const outline = list ? turnOutlineOf(list, activeSessionId) : null
    const count = Array.isArray(outline) ? outline.length : 0
    const replies = Array.isArray(outline) ? outline.reduce((sum, entry) => sum + (entry?.response ? 1 : 0), 0) : 0
    return `${count}:${replies}`
  })
  const running = useSessionStatus(map => map?.get?.(activeSessionId)?.running === true)
  const roomSeq = room?.seq ?? 0
  const roomTodoSig = isGroup ? (room?.todos ?? []).map(item => `${item.id}:${item.done ? 1 : 0}`).join(',') : ''

  const [tab, setTab] = useState('flow')
  const [range, setRange] = useState('current')
  const [state, setState] = useState({
    loading: true,
    analyzing: false,
    map: null,
    staleCount: 0,
    hasEarlierParts: false,
    partCount: 1,
    error: null,
  })
  const [hoveredNodeId, setHoveredNodeId] = useState(null)
  const [selectedNodeId, setSelectedNodeId] = useState(null)
  const [earlierHintNodeId, setEarlierHintNodeId] = useState(null)
  const [collapsedBranches, setCollapsedBranches] = useState(() => new Set())
  const [todoDraft, setTodoDraft] = useState('')
  const [todoFilterNodeId, setTodoFilterNodeId] = useState(null)
  const [todoPending, setTodoPending] = useState(0)
  const todoBusy = todoPending > 0

  const listRef = useRef(null)
  const anchorRefs = useRef(new Map())
  const [rowCenters, setRowCenters] = useState(() => Object.create(null))
  const mountedRef = useRef(true)
  const reqGenRef = useRef(0)
  const analyzeGenRef = useRef(0)
  const todoGenRef = useRef(0)
  const loadAbortRef = useRef(null)
  const activeKey = `${scopeId ?? ''}\0${activeSessionId ?? ''}\0${range}`
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    setHoveredNodeId(null)
    setSelectedNodeId(null)
    setEarlierHintNodeId(null)
    setTodoFilterNodeId(null)
  }, [activeKey])

  useEffect(() => {
    setCollapsedBranches(new Set())
    setTodoDraft('')
    analyzeGenRef.current += 1
    setRange('current')
    setState(prev => ({ ...prev, loading: true, analyzing: false, error: null }))
  }, [scopeId])

  const loadMap = useCallback(async (targetRange = range, { silent = false } = {}) => {
    if (!scopeId) return
    const targetKey = `${scopeId}\0${activeSessionId ?? ''}\0${targetRange}`
    const gen = ++reqGenRef.current
    loadAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    loadAbortRef.current = controller
    if (!silent) setState(prev => ({ ...prev, loading: prev.map === null || prev.map.scopeId !== scopeId, error: null }))
    try {
      const res = await call('chat-map-read', { sessionId: activeSessionId, range: targetRange }, controller?.signal)
      if (!mountedRef.current || gen !== reqGenRef.current || activeKeyRef.current !== targetKey) return
      if (!silent) {
        setHoveredNodeId(null)
        setSelectedNodeId(null)
        setEarlierHintNodeId(null)
        setTodoFilterNodeId(null)
      }
      setState({
        loading: false,
        analyzing: res?.analyzing === true,
        map: res?.map ?? null,
        staleCount: Number.isFinite(res?.staleCount) ? res.staleCount : 0,
        hasEarlierParts: res?.hasEarlierParts === true,
        partCount: Number.isInteger(res?.partCount) ? res.partCount : 1,
        error: typeof res?.lastError === 'string' && res.lastError ? res.lastError : null,
      })
    } catch (error) {
      if (error?.name === 'AbortError') return
      if (!mountedRef.current || gen !== reqGenRef.current || activeKeyRef.current !== targetKey) return
      setState(prev => ({ ...prev, loading: false, error: hostText(error?.message ?? String(error)) }))
    }
  }, [scopeId, activeSessionId, range])

  const lastImmediateKeyRef = useRef('')
  useEffect(() => {
    if (!visible) return undefined
    const silent = state.map !== null && state.map.scopeId === scopeId && state.map.scopeRange === range && lastImmediateKeyRef.current === activeKey
    lastImmediateKeyRef.current = activeKey
    if (!silent) {
      void loadMap(range, { silent: false })
      return () => { loadAbortRef.current?.abort() }
    }
    const timer = setTimeout(() => { void loadMap(range, { silent: true }) }, 120)
    return () => {
      clearTimeout(timer)
      loadAbortRef.current?.abort()
    }
  }, [visible, activeKey, scopeId, activeSessionId, range, turnSignal, running, roomSeq, roomTodoSig, loadMap])

  const runAnalyze = useCallback(async () => {
    if (readOnly || !activeSessionId) return
    const targetKey = activeKeyRef.current
    const gen = ++reqGenRef.current
    const analyzeGen = ++analyzeGenRef.current
    loadAbortRef.current?.abort()
    setState(prev => ({ ...prev, analyzing: true, error: null }))
    try {
      const res = await call('chat-map-analyze', { sessionId: activeSessionId, range, lang: language() })
      if (!mountedRef.current || activeKeyRef.current !== targetKey || analyzeGen !== analyzeGenRef.current) return
      if (res?.cancelled) {
        setState(prev => ({ ...prev, analyzing: false }))
        return
      }
      reqGenRef.current = Math.max(reqGenRef.current, gen) + 1
      setState({
        loading: false,
        analyzing: false,
        map: res?.map ?? null,
        staleCount: Number.isFinite(res?.staleCount) ? res.staleCount : 0,
        hasEarlierParts: res?.hasEarlierParts === true,
        partCount: Number.isInteger(res?.partCount) ? res.partCount : 1,
        error: null,
      })
    } catch (error) {
      if (!mountedRef.current || activeKeyRef.current !== targetKey || analyzeGen !== analyzeGenRef.current) return
      setState(prev => ({ ...prev, analyzing: false, error: hostText(error?.message ?? String(error)) }))
    }
  }, [readOnly, activeSessionId, range])

  const cancelAnalyze = useCallback(async () => {
    const targetKey = activeKeyRef.current
    const cancelGen = ++analyzeGenRef.current
    try { await call('chat-map-cancel', { sessionId: activeSessionId, range }) } catch { /* ignore */ }
    if (mountedRef.current && activeKeyRef.current === targetKey && cancelGen === analyzeGenRef.current) {
      setState(prev => ({ ...prev, analyzing: false }))
    }
  }, [activeSessionId, range])

  const mutateTodo = useCallback(async (payload) => {
    if (readOnly || !activeSessionId) return false
    const targetKey = activeKeyRef.current
    const todoGen = ++todoGenRef.current
    setTodoPending(count => count + 1)
    try {
      const req = { sessionId: activeSessionId, range, ...payload }
      const res = typeof actions?.chatMapTodo === 'function'
        ? await actions.chatMapTodo(req)
        : await call('chat-map-todo', req)
      if (!mountedRef.current || activeKeyRef.current !== targetKey) return true
      if (todoGen === todoGenRef.current && Array.isArray(res?.todos)) {
        reqGenRef.current += 1
        loadAbortRef.current?.abort()
        setState(prev => (prev.map ? { ...prev, error: null, map: { ...prev.map, todos: res.todos } } : prev))
      }
      return true
    } catch (error) {
      if (mountedRef.current && activeKeyRef.current === targetKey) {
        setState(prev => ({ ...prev, error: hostText(error?.message ?? String(error)) }))
      }
      return false
    } finally {
      if (mountedRef.current) setTodoPending(count => Math.max(0, count - 1))
    }
  }, [readOnly, activeSessionId, range, actions])

  const map = state.map
  const allNodes = Array.isArray(map?.nodes) ? map.nodes : []
  const allBranches = Array.isArray(map?.branches) ? map.branches : []
  const branchById = useMemo(() => new Map(allBranches.map(b => [b.id, b])), [allBranches])
  const allTodos = Array.isArray(map?.todos) ? map.todos : []
  const openTodos = useMemo(() => allTodos.filter(item => !item.done), [allTodos])
  const doneTodos = useMemo(() => allTodos.filter(item => item.done), [allTodos])

  const openTodoCountByNode = useMemo(() => {
    const counts = new Map()
    for (const item of openTodos) {
      if (!item.nodeId) continue
      counts.set(item.nodeId, (counts.get(item.nodeId) ?? 0) + 1)
    }
    return counts
  }, [openTodos])

  const { visibleNodes, hiddenCountByHead, branchSizes } = useMemo(
    () => applyBranchCollapse(allNodes, collapsedBranches),
    [allNodes, collapsedBranches],
  )

  const branchHeadId = useMemo(() => {
    const heads = new Map()
    for (const node of visibleNodes) {
      if (node.branchId && node.branchId !== 'main' && !heads.has(node.branchId)) {
        heads.set(node.branchId, node.id)
      }
    }
    return heads
  }, [visibleNodes])

  const openBranchSet = useMemo(() => new Set(
    allBranches.filter(b => b.id !== 'main' && b.status === 'open').map(b => b.id),
  ), [allBranches])

  const activeTurn = useActiveTranscriptTurn(activeSessionId, visible && tab === 'flow' && allNodes.length > 0)
  const inViewNodeId = useMemo(() => {
    if (!Number.isInteger(activeTurn) || visibleNodes.length === 0) return null
    const exact = visibleNodes.find(node => node.isCurrentPart !== false && Number.isInteger(node.turn)
      && (node.turn === activeTurn || (Number.isInteger(node.endTurn) && activeTurn >= node.turn && activeTurn <= node.endTurn)))
    if (exact) return exact.id
    let closest = null
    for (const node of visibleNodes) {
      if (node.isCurrentPart !== false && Number.isInteger(node.turn) && node.turn <= activeTurn) {
        closest = node.id
      }
    }
    return closest
  }, [activeTurn, visibleNodes])

  const focusRailNodeId = selectedNodeId ?? inViewNodeId
  const prevActiveTurnRef = useRef(activeTurn)
  useEffect(() => {
    const prev = prevActiveTurnRef.current
    prevActiveTurnRef.current = activeTurn
    if (prev !== null && activeTurn !== null && prev !== activeTurn) setSelectedNodeId(null)
  }, [activeTurn])

  const registerAnchor = useCallback((id, el) => {
    if (el) anchorRefs.current.set(id, el)
    else anchorRefs.current.delete(id)
  }, [])

  const measureCenters = useCallback(() => {
    const container = listRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect?.()
    if (!containerRect) return
    const next = Object.create(null)
    let changed = false
    for (const node of visibleNodes) {
      const el = anchorRefs.current.get(node.id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      next[node.id] = Math.round((r.top + r.height / 2 - containerRect.top) * 2) / 2
    }
    setRowCenters((prev) => {
      const prevKeys = Object.keys(prev)
      const nextKeys = Object.keys(next)
      if (prevKeys.length !== nextKeys.length) changed = true
      else {
        for (const k of nextKeys) {
          if (Math.abs((prev[k] ?? -999) - next[k]) >= 0.5) { changed = true; break }
        }
      }
      return changed ? next : prev
    })
  }, [visibleNodes])

  useLayoutEffect(() => {
    if (tab !== 'flow' || !visible) return undefined
    measureCenters()
    const container = listRef.current
    if (!container || typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(() => measureCenters())
    ro.observe(container)
    return () => ro.disconnect()
  }, [tab, visible, measureCenters, earlierHintNodeId, collapsedBranches])

  const graph = useMemo(
    () => computeFlowGraph(visibleNodes, rowCenters, { padLeft: 12, laneGap: 16, openBranches: openBranchSet }),
    [visibleNodes, rowCenters, openBranchSet],
  )

  const lineage = useMemo(
    () => (hoveredNodeId ? lineageOf(visibleNodes, graph.edges, hoveredNodeId) : null),
    [visibleNodes, graph.edges, hoveredNodeId],
  )

  const jumpToAnchor = useCallback((anchor, nodeId = null) => {
    if (!anchor) return
    if (nodeId) setSelectedNodeId(nodeId)
    const targetSession = anchor.sessionId || activeSessionId
    const isCurrent = targetSession === activeSessionId
    const groupSessionIds = isGroup
      ? [...new Set([room?.sessionId, room?.id, ...(room?.ownParts ?? [])].filter(Boolean))]
      : undefined
    const jumpSpec = {
      sessionId: targetSession,
      ...(Number.isInteger(anchor.turn) ? { turn: anchor.turn } : {}),
      ...(anchor.messageId ? { messageId: anchor.messageId } : {}),
      snippet: anchor.snippet ?? '',
      role: anchor.role === 'response' ? 'response' : 'prompt',
      ...(isGroup ? { group: true, sessionIds: groupSessionIds } : {}),
    }

    if (!isCurrent && typeof document !== 'undefined') {
      const mountedRow = findMessageRow(document, jumpSpec)
      if (mountedRow) {
        highlightMessage(mountedRow)
        setEarlierHintNodeId(null)
        return
      }
      const resolvedNodeId = nodeId
        ?? allNodes.find(n => n.sessionId === targetSession && Number.isInteger(anchor.turn) && n.turn === anchor.turn)?.id
        ?? null
      if (resolvedNodeId) {
        setTab('flow')
        setTodoFilterNodeId(null)
        setEarlierHintNodeId(resolvedNodeId)
      } else {
        setState(prev => ({ ...prev, error: t('This node is in an earlier part. Scroll up in the chat to load earlier messages.') }))
      }
      return
    }
    setEarlierHintNodeId(null)
    if (typeof actions?.openSession === 'function') {
      actions.openSession(activeSessionId, {
        ...(Number.isInteger(anchor.turn) ? { turn: anchor.turn } : {}),
        ...(anchor.messageId ? { messageId: anchor.messageId } : {}),
        snippet: anchor.snippet ?? '',
        role: anchor.role === 'response' ? 'response' : 'prompt',
        ...(isGroup ? { group: true, sessionIds: groupSessionIds } : {}),
      })
    }
    if (typeof document !== 'undefined' && document.querySelector('.bt-panel[data-overlay]')) {
      actions?.closeOverlay?.()
    }
  }, [activeSessionId, isGroup, room, actions, allNodes])

  const insertDraft = useCallback((text) => {
    if (!text) return
    actions?.draftInsert?.(activeSessionId, text)
    if (typeof document !== 'undefined' && document.querySelector('.bt-panel[data-overlay]')) {
      actions?.closeOverlay?.()
    }
  }, [actions, activeSessionId])

  const handleAddTodoSubmit = async (event) => {
    event?.preventDefault?.()
    const text = todoDraft.trim()
    if (!text || todoBusy || readOnly) return
    const ok = await mutateTodo({ action: 'add', text })
    if (ok && mountedRef.current) {
      setTodoDraft(prev => (prev.trim() === text ? '' : prev))
    }
  }

  const toggleCollapseBranch = (branchId) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev)
      if (next.has(branchId)) next.delete(branchId)
      else next.add(branchId)
      return next
    })
  }

  const hasNodes = allNodes.length > 0
  const isAi = map?.mode === 'ai'
  const filteredOpenTodos = todoFilterNodeId ? openTodos.filter(item => item.nodeId === todoFilterNodeId) : openTodos
  const filteredDoneTodos = todoFilterNodeId ? doneTodos.filter(item => item.nodeId === todoFilterNodeId) : doneTodos
  const filterNode = todoFilterNodeId ? allNodes.find(n => n.id === todoFilterNodeId) : null

  const todoRowActions = (entry) => ({
    onToggle: () => void mutateTodo({
      action: 'toggle',
      id: entry.id,
      text: entry.text,
      source: entry.source,
      nodeId: entry.nodeId,
      turn: entry.turn,
      anchorSessionId: entry.sessionId,
      messageId: entry.messageId,
      snippet: entry.snippet,
      syncedRoomTodoId: entry.syncedRoomTodoId,
    }),
    onRemove: () => void mutateTodo({
      action: 'remove',
      id: entry.id,
      text: entry.text,
      source: entry.source,
      syncedRoomTodoId: entry.syncedRoomTodoId,
    }),
    onJump: () => jumpToAnchor(entry, entry.nodeId),
    onAsk: () => insertDraft(t('Follow up on: {text}', { text: entry.text })),
    onSyncRoom: () => void mutateTodo({
      action: 'sync-room',
      id: entry.id,
      text: entry.text,
      done: entry.done,
      nodeId: entry.nodeId,
      turn: entry.turn,
      anchorSessionId: entry.sessionId,
      messageId: entry.messageId,
      snippet: entry.snippet,
    }),
  })

  return h('div', { className: 'bt-sapp bt-cmap', 'data-mode': map?.mode ?? 'empty' },
    // Single quiet toolbar reusing canonical Side App primitives.
    h('div', { className: 'bt-sapp-bar bt-cmap-bar' },
      h(Segmented, {
        className: 'bt-sapp-seg',
        label: t('Thread map view'),
        value: tab,
      },
      h('button', {
        key: 'flow',
        type: 'button',
        'aria-pressed': tab === 'flow',
        onClick: () => { setTab('flow'); setTodoFilterNodeId(null) },
      }, t('Flow')),
      h('button', {
        key: 'todos',
        type: 'button',
        'aria-pressed': tab === 'todos',
        onClick: () => setTab('todos'),
      }, t('To-dos'), openTodos.length > 0 ? h('span', { className: 'bt-cmap-tab-num' }, openTodos.length) : null)),
      h('div', { className: 'bt-cmap-bar-end' },
        state.hasEarlierParts
          ? h('button', {
              type: 'button',
              className: 'bt-sapp-device',
              'aria-pressed': range === 'all',
              title: range === 'all' ? t('Showing all parts ({count})', { count: state.partCount }) : t('Showing current part only'),
              onClick: () => setRange(prev => (prev === 'all' ? 'current' : 'all')),
            }, range === 'all' ? t('All parts') : t('This part'))
          : null,
        state.analyzing
          ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm bt-cmap-bar-btn',
              onClick: cancelAnalyze,
            }, t('Cancel'))
          : (!readOnly && hasNodes
              ? (isAi && state.staleCount === 0
                  ? h('button', {
                      type: 'button',
                      className: 'bt-icon-btn',
                      title: t('Re-analyze with AI'),
                      'aria-label': t('Re-analyze with AI'),
                      onClick: runAnalyze,
                    }, h(RefreshIcon))
                  : h('button', {
                      type: 'button',
                      className: 'bt-soft bt-soft-sm bt-cmap-bar-btn',
                      title: isAi ? t('Update map with AI') : t('Analyze branches and to-dos with AI'),
                      onClick: runAnalyze,
                    },
                    isAi ? t('Update') : t('Analyze'),
                    isAi && state.staleCount > 0 ? h('span', { className: 'bt-cmap-tab-num' }, `+${state.staleCount}`) : null))
              : null))),

    // Status row only appears during errors or active AI analysis — completely silent when idle.
    state.error
      ? h('div', { className: 'bt-sapp-status bt-cmap-status', 'data-status': 'error', role: 'alert' },
          h('span', { className: 'bt-cmap-status-msg' }, state.error),
          !readOnly && hasNodes
            ? h('button', { type: 'button', className: 'bt-sapp-retry', onClick: runAnalyze }, t('Retry'))
            : null)
      : state.analyzing
        ? h('div', { className: 'bt-sapp-status bt-cmap-status', role: 'status' },
            h('span', { className: 'bt-shimmer bt-cmap-status-msg' }, t('Analyzing branches and follow-ups…')))
        : null,

    // Main body
    state.loading && !map
      ? h('div', { className: 'bt-cmap-skel', 'aria-busy': true },
          [0, 1, 2, 3].map(idx => h('div', { key: idx, className: 'bt-cmap-skel-row' },
            h('span', { className: 'bt-cmap-skel-dot' }),
            h('span', { className: 'bt-cmap-skel-lines' },
              h('span', { className: 'bt-cmap-skel-bar', style: { width: `${70 - idx * 8}%` } }),
              h('span', { className: 'bt-cmap-skel-bar is-sub', style: { width: `${44 + (idx % 2) * 16}%` } })))))
      : tab === 'flow'
        ? (!hasNodes
            ? h('div', { className: 'bt-sapp-empty' },
                h('div', { className: 'bt-sapp-empty-title' }, t('No timeline yet')),
                h('div', { className: 'bt-sapp-empty-note' }, t('Send a message and Thread map will track the starting goal, side branches, and follow-up to-dos.')))
            : h(Fragment, null,
                // Quiet, borderless pinned starting goal — always visible when scrolling long threads.
                map?.origin
                  ? h('button', {
                      type: 'button',
                      className: 'bt-cmap-goal',
                      title: t('Jump to opening message'),
                      onClick: () => jumpToAnchor(map.origin, map.origin.nodeId),
                    },
                    h('span', { className: 'bt-cmap-goal-top' },
                      h('span', { className: 'bt-cmap-goal-label' }, t('Started with')),
                      Number.isInteger(map.origin.turn) ? h('span', { className: 'bt-cmap-turn' }, `T${map.origin.turn}`) : null),
                    h('span', { className: 'bt-cmap-goal-title' }, map.origin.title))
                  : null,

                h('div', { className: 'bt-cmap-scroll' },
                  h('div', {
                    ref: listRef,
                    className: 'bt-cmap-flow',
                    style: { '--bt-cmap-rail-w': `${graph.railWidth}px` },
                  },
                  h(FlowRailSvg, {
                    graph,
                    lineage,
                    activeNodeId: hoveredNodeId,
                    inViewNodeId: focusRailNodeId,
                    selectedNodeId,
                  }),
                  h('div', { className: 'bt-cmap-list', role: 'list', 'aria-label': t('Conversation timeline') },
                    visibleNodes.map((node) => {
                      const mergeIds = Array.isArray(node.mergeFromBranchIds) && node.mergeFromBranchIds.length > 0
                        ? node.mergeFromBranchIds
                        : (node.mergeFromBranchId ? [node.mergeFromBranchId] : [])
                      const mergedLabels = mergeIds.map(bid => branchById.get(bid)?.label).filter(Boolean)
                      const isHead = node.branchId !== 'main' && branchHeadId.get(node.branchId) === node.id
                      const bSize = branchSizes.get(node.branchId) ?? 1
                      const hiddenCount = hiddenCountByHead.get(node.id) ?? 0
                      const dimmed = lineage !== null && !lineage.nodeIds.has(node.id)
                      return h(FlowNodeRow, {
                        key: node.id,
                        node,
                        mergedBranchLabels: mergedLabels,
                        isBranchHead: isHead,
                        branchSize: bSize,
                        hiddenCount,
                        isCollapsed: collapsedBranches.has(node.branchId),
                        openTodoCount: openTodoCountByNode.get(node.id) ?? 0,
                        showPartTag: range === 'all' && state.hasEarlierParts && node.isCurrentPart === false,
                        dimmed,
                        isSelected: selectedNodeId === node.id,
                        isInView: selectedNodeId === null && inViewNodeId === node.id,
                        earlierHint: earlierHintNodeId === node.id,
                        readOnly,
                        todoBusy,
                        onHover: setHoveredNodeId,
                        onJump: target => jumpToAnchor(target, target.id),
                        onToggleCollapse: toggleCollapseBranch,
                        onOpenTodosForNode: (id) => {
                          setTodoFilterNodeId(id)
                          setTab('todos')
                        },
                        onAskNode: target => insertDraft(t('Follow up on "{title}": ', { title: target.title })),
                        onAddTodoFromNode: target => void mutateTodo({
                          action: 'add',
                          text: target.title,
                          nodeId: target.id,
                          turn: target.turn,
                          anchorSessionId: target.sessionId,
                          messageId: target.messageId,
                          snippet: target.snippet,
                        }),
                        registerAnchor,
                      })
                    }))))))
        : h('div', { className: 'bt-cmap-todos-wrap' },
            !readOnly
              ? h('form', { className: 'bt-cmap-add', onSubmit: handleAddTodoSubmit },
                  h('span', { className: 'bt-cmap-add-ico', 'aria-hidden': true }, h(PlusIcon)),
                  h('input', {
                    type: 'text',
                    className: 'bt-cmap-add-in',
                    value: todoDraft,
                    maxLength: 180,
                    placeholder: t('Add a follow-up to-do…'),
                    'aria-label': t('Add a follow-up to-do'),
                    onChange: event => setTodoDraft(event.target.value),
                  }),
                  todoDraft.trim() !== ''
                    ? h('button', {
                        type: 'submit',
                        className: 'bt-soft bt-soft-sm bt-cmap-bar-btn',
                        disabled: todoBusy,
                        'aria-label': t('Add to-do'),
                      }, t('Add to-do'))
                    : null)
              : null,
            filterNode
              ? h('div', { className: 'bt-cmap-filter' },
                  h('span', { className: 'bt-cmap-filter-label' }, t('Filtered by {title}', { title: filterNode.title })),
                  h('button', {
                    type: 'button',
                    className: 'bt-sapp-retry',
                    onClick: () => setTodoFilterNodeId(null),
                  }, t('Show all')))
              : null,
            h('div', { className: 'bt-cmap-scroll bt-cmap-todo-scroll' },
              filteredOpenTodos.length === 0 && filteredDoneTodos.length === 0
                ? h('div', { className: 'bt-sapp-empty' },
                    h('div', { className: 'bt-sapp-empty-title' }, t('No leftover to-dos')),
                    h('div', { className: 'bt-sapp-empty-note' }, !isAi && hasNodes
                      ? t('Run AI analysis to catch open items buried in replies, or add one above.')
                      : t('Open questions and follow-up tasks from this chat appear here.')))
                : h(Fragment, null,
                    filteredOpenTodos.length > 0
                      ? h('div', { className: 'bt-cmap-todo-sec' },
                          h('div', { className: 'bt-cmap-todo-head' },
                            h('span', { className: 'bt-section-title' }, t('Open')),
                            h('span', { className: 'bt-cmap-todo-num' }, filteredOpenTodos.length)),
                          h('div', { className: 'bt-cmap-todo-list', role: 'list' },
                            filteredOpenTodos.map(item => h(TodoRow, {
                              key: item.id,
                              item,
                              isGroup,
                              readOnly,
                              busy: todoBusy,
                              highlighted: todoFilterNodeId !== null && item.nodeId === todoFilterNodeId,
                              ...todoRowActions(item),
                            }))))
                      : null,
                    filteredDoneTodos.length > 0
                      ? h('div', { className: 'bt-cmap-todo-sec is-done-sec' },
                          h('div', { className: 'bt-cmap-todo-head' },
                            h('span', { className: 'bt-section-title' }, t('Done')),
                            h('span', { className: 'bt-cmap-todo-num' }, filteredDoneTodos.length),
                            !readOnly && !todoFilterNodeId
                              ? h('button', {
                                  type: 'button',
                                  className: 'bt-cmap-clear-btn',
                                  disabled: todoBusy,
                                  onClick: () => void mutateTodo({ action: 'clear-done' }),
                                }, t('Clear done'))
                              : null),
                          h('div', { className: 'bt-cmap-todo-list', role: 'list' },
                            filteredDoneTodos.map(item => h(TodoRow, {
                              key: item.id,
                              item,
                              isGroup,
                              readOnly,
                              busy: todoBusy,
                              highlighted: false,
                              ...todoRowActions(item),
                            }))))
                      : null))))
}
