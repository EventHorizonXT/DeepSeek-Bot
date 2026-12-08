// The inbox: one place for everything across Bots and group chats that waits on the
// user. The host derives the list (src/host/inbox.js) and every surface reads it: the
// sidebar trigger beside New…, this page, the sidebar's marks and the notifications.
// Each waiting item renders directly as one flat, actionable card in a single column
// so the user can triage top-to-bottom without opening a second view or nesting boxes.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { useOptionKeys } from 'deep-view/react'
import { BotAvatar, RoomAvatar } from './mark.js'
import { SPRING_POP, SPRING_SHAPE, SPRING_TRAIL, Segmented, reducedMotion, spring } from './motion.js'
import { Collapse } from './ui/popover.js'
import { useCloseLayer, useEscape } from './overlay-hooks.js'
import { CheckIcon, ChevronRightIcon, CloseIcon } from './icons.js'
import { Elapsed } from './cells.js'
import { ApprovalCard, ComputerAppApprovalCard } from './member-status.js'
import { PendingQuestion } from './questions.js'
import { PendingView } from './widget-cell.js'
import { SecretCard } from './secret-card.js'
import { ConnectorCard, MailSendCard } from './connectors.js'
import { PendingHandoff } from './handoff-card.js'
import { PendingComputerHandoff } from './computer.js'
import { WorkPauseCard } from './work-pause-card.js'
import { ProposalCard } from './learning-card.js'
import { sendsOnEnter } from './enter-key.js'
import { currentPart, previewOf } from './text.js'
import { t } from './i18n.js'
import { INBOX_SECTIONS, inboxSummary, inboxTag } from './inbox-text.js'
import { InboxEntry, InboxIcon, inboxItems, isInboxOnlySecret, secretRequestOf, waitLineOf, waitsOf } from './inbox-summary.js'

export { InboxEntry, InboxIcon, inboxItems, waitLineOf, waitsOf }

const NONE = []
const useNothing = () => undefined
const noop = () => {}
const DEFAULT_OUTCOME = Object.freeze({ tone: 'ok', label: 'Handled' })

function outcomeOf(kind, choice) {
  if (kind === 'approval') {
    if (choice === 'allow') return { tone: 'ok', label: 'Approved once' }
    if (choice === 'always') return { tone: 'ok', label: 'Approved' }
    if (choice === 'reject') return { tone: 'reject', label: 'Rejected' }
  }
  if (kind === 'computer') {
    if (choice === 'once') return { tone: 'ok', label: 'Approved once' }
    if (choice === 'always' || choice === 'full') return { tone: 'ok', label: 'Approved' }
    if (choice === 'deny') return { tone: 'reject', label: 'Rejected' }
  }
  return DEFAULT_OUTCOME
}

// While the inbox covers the chat and stacks multiple items in one view, bare
// document-wide option letters (A/B/C) would be ambiguous across cards or could
// answer a covered chat behind the inbox. Holding two leases on the shared
// useOptionKeys registry keeps its count >= 2 so neither hints nor listeners fire
// (without calling preventDefault on letter keys) until the inbox unmounts.
function OptionKeyGuard() {
  const emptyRef = useRef(null)
  useOptionKeys(1, noop, emptyRef)
  useOptionKeys(1, noop, emptyRef)
  return null
}

// Resolve the live backing payload for an item so header link logic and body rendering
// share one source of truth, and TriageCard can hold the last resolved payload steady
// across async store updates (work/computer updating before roster) and the settle beat.
function resolvePayload(item, bot, roster, hooks) {
  switch (item.kind) {
    case 'approval': return bot ? (hooks.approvals.find(entry => entry.id === item.ref) ?? null) : null
    case 'computer': return bot ? (hooks.asks[item.ref] ?? null) : null
    case 'question': return roster.questions?.[item.sessionId] ?? null
    case 'view': return roster.views?.[item.sessionId] ?? null
    case 'secret': return bot ? (secretRequestOf(roster, item) ?? null) : null
    case 'connector': return bot ? ((roster.connectorRequests?.[item.botId] ?? NONE).find(entry => entry.id === item.ref) ?? null) : null
    case 'mail': return bot ? ((roster.mailRequests?.[item.botId] ?? NONE).find(entry => entry.id === item.ref) ?? null) : null
    case 'handoff': return bot ? ((item.surface === 'computer' ? hooks.computerHolds[item.botId] : hooks.browserHolds[item.botId]) ?? null) : null
    case 'paused': return hooks.paused.find(entry => entry.id === item.ref) ?? null
    case 'room-paused':
    case 'blocked': return true
    case 'learning': return (roster.learning?.[item.botId] ?? NONE).find(entry => entry.id === item.ref) ?? null
    default: return null
  }
}

// A card asked in a group lives in that group's chat, not in the member's own.
function openItem(item, actions) {
  if (item.roomId !== undefined) {
    actions.openSession(item.roomId)
    actions.closeInbox?.()
    if (item.kind === 'approval' || item.kind === 'computer') actions.openApproval?.(item.roomId)
    else if (item.kind === 'goal') actions.openGoal?.(item.roomId)
  } else if (item.botId !== undefined) {
    actions.openSession(item.botId)
    actions.closeInbox?.()
  } else {
    actions.closeInbox?.()
  }
}

function ItemAvatar({ item, bot, room, roster, size = 20 }) {
  if (bot && !(item.kind === 'room-paused' || item.kind === 'goal')) {
    return h(BotAvatar, { bot, size, badge: false, live: false })
  }
  if (room) return h(RoomAvatar, { room, roster, size })
  return h('span', { className: 'bt-ib-noface', style: { width: size, height: size } })
}

// The chat's own card rendered flat inside the single item surface (zero nested chrome).
function ItemBody({ item, bot, payload, locked, summary, roster, actions, hooks, onOutcome }) {
  const [busy, setBusy] = useState(false)
  const inFlightRef = useRef(null)
  // An approval answer rethrows so its card frees the buttons and shows the error;
  // other actions report it. Record the semantic outcome before calling the action
  // because host pull callbacks settle roster synchronously before the promise returns.
  const run = (make, { rethrow = false, outcome } = {}) => {
    if (locked) return undefined
    if (inFlightRef.current) return inFlightRef.current
    setBusy(true)
    if (outcome) onOutcome?.(item.id, outcome)
    const pending = Promise.resolve().then(make)
      .catch((error) => {
        if (outcome) onOutcome?.(item.id, null)
        if (rethrow) throw error
        actions.reportError?.(error, 'inbox')
      })
      .finally(() => { inFlightRef.current = null; setBusy(false) })
    inFlightRef.current = pending
    return pending
  }
  const open = () => openItem(item, actions)
  const compact = (label, onClick, disabled = false) => h('div', { className: 'bt-ib-compact' },
    h('span', { className: 'bt-ib-compact-text' }, summary),
    h('button', { type: 'button', className: 'bt-send bt-ib-btn', disabled: disabled || locked, onClick }, t(label)))
  // Guard synchronous double-clicks on approval buttons (returning the in-flight promise
  // so ApprovalCard keeps its disabled state until settled) and ensure browser/computer
  // takeover dismisses the inbox pane (z 44) before revealing the right panel (z 40).
  const guardedActions = {
    ...actions,
    answerApproval: (id, choice) => run(() => actions.answerApproval(id, choice), { rethrow: true, outcome: outcomeOf('approval', choice) }),
    computerAppAnswer: (id, choice) => run(() => actions.computerAppAnswer(id, choice), { rethrow: true, outcome: outcomeOf('computer', choice) }),
    ...(bot ? {
      openBrowser: (id) => {
        actions.openSession?.(bot.id)
        actions.closeInbox?.()
        return actions.openBrowser?.(id)
      },
      showDetails: (id, tab) => {
        actions.openSession?.(bot.id)
        actions.closeInbox?.()
        return actions.showDetails?.(id, tab)
      },
    } : {}),
  }
  // Keep `readOnly` tied strictly to `roster.readOnly` (not `locked`) so settling an
  // approval never hides its Always-allow button or scope line and shifts card height.
  const readOnly = Boolean(roster?.readOnly)
  switch (item.kind) {
    case 'approval':
      return payload && bot
        ? h(ApprovalCard, { approval: payload, bot, actions: guardedActions, readOnly })
        : compact('Open in chat', open)
    case 'computer':
      return payload && bot
        ? h(ComputerAppApprovalCard, { ask: payload, bot, actions: guardedActions, readOnly })
        : compact('Open in chat', open)
    case 'question':
      return payload ? h(PendingQuestion, { sessionId: item.sessionId, question: payload, actions, inline: true, enterToSend: sendsOnEnter(roster.prefs) }) : compact('Open in chat', open)
    case 'view':
      return payload ? h(PendingView, { sessionId: item.sessionId, view: payload, actions, inline: true }) : compact('Open in chat', open)
    case 'secret':
      return payload && bot ? h(SecretCard, { sessionId: payload.sessionId ?? currentPart(bot), bot, request: payload, roster, actions, inline: true }) : compact('Open in chat', open)
    case 'connector':
      return payload && bot ? h(ConnectorCard, { sessionId: payload.sessionId ?? currentPart(bot), bot, request: payload, roster, actions, inline: true }) : compact('Open in chat', open)
    case 'mail':
      return payload && bot ? h(MailSendCard, { sessionId: payload.sessionId ?? currentPart(bot), bot, request: payload, roster, actions, inline: true }) : compact('Open in chat', open)
    case 'handoff':
      if (!bot || !payload) return compact('Open in chat', open)
      if (item.surface === 'computer') {
        return h(PendingComputerHandoff, { sessionId: item.sessionId ?? currentPart(bot), bot, hold: payload, actions: guardedActions, inline: true })
      }
      return h(PendingHandoff, { sessionId: item.sessionId ?? currentPart(bot), bot, hold: payload, hooks: hooks.browser, actions: guardedActions, inline: true })
    case 'paused':
      return payload ? h(WorkPauseCard, { work: payload, roster, actions, inline: true }) : compact('Open in chat', open)
    case 'room-paused':
      return compact('Continue', () => void run(() => actions.resumeRoomPause(item.roomId)), busy)
    // The chat's own failure card holds every fix (a key, a sign-in, another model).
    case 'blocked':
      return compact('Retry', () => void run(() => actions.resume(item.botId, { sessionId: item.sessionId, roomId: item.roomId })), busy)
    case 'learning':
      return payload ? h(ProposalCard, { proposal: payload, actions, onFailure: () => {}, onResolved: () => {} }) : compact('Open in chat', open)
    default:
      return compact('Open in chat', open)
  }
}

function TriageCard({ item, leavePhase, outcome, onOutcome, entering, roster, actions, hooks, itemRef }) {
  const bot = item.botId === undefined ? undefined : roster.byId?.[item.botId]
  const room = item.roomId === undefined ? undefined : roster.roomsById?.[item.roomId]
  const who = [bot?.name, room?.name].filter(Boolean).join(' · ')
  const summary = inboxSummary(item, t, id => roster.byId?.[id]?.name)
  const livePayload = resolvePayload(item, bot, roster, hooks)
  const cachedRef = useRef({ id: null, value: null })
  if (livePayload !== null) cachedRef.current = { id: item.id, value: livePayload }
  const payload = livePayload ?? (cachedRef.current.id === item.id ? cachedRef.current.value : null)
  const stale = livePayload === null && payload !== null
  const gone = leavePhase !== null
  const exiting = leavePhase === 'exiting'
  const settled = gone || (stale && outcome !== undefined)
  const locked = settled || stale
  const detailRef = useRef(null)
  useEffect(() => {
    const node = detailRef.current
    if (node && 'inert' in node) node.inert = locked
  }, [locked])
  const shownOutcome = outcome ?? DEFAULT_OUTCOME
  const showOpenLink = !locked && !isInboxOnlySecret(roster, item) && livePayload !== null
  return h('div', {
    className: 'bt-ib-slot',
    'data-exiting': exiting || undefined,
    'data-entering': entering || undefined,
  },
  h('div', { className: 'bt-ib-slot-in' },
    h('article', {
      ref: itemRef,
      tabIndex: locked ? undefined : -1,
      className: 'bt-ib-row',
      'data-item-id': item.id,
      'data-gone': gone || undefined,
      'data-settled': settled || undefined,
      'data-exiting': exiting || undefined,
      'data-tone': settled ? shownOutcome.tone : undefined,
    },
    h('div', { className: 'bt-ib-bar' },
      h('span', { className: 'bt-ib-who' },
        h(ItemAvatar, { item, bot, room, roster, size: 20 }),
        who ? h('span', { className: 'bt-ib-name' }, who) : null,
        who ? h('span', { className: 'bt-ib-sep', 'aria-hidden': true }, '·') : null,
        h('span', { className: 'bt-ib-kind', 'data-group': item.group }, t(inboxTag(item))),
        !settled && item.at > 0 ? h('span', { className: 'bt-ib-sep', 'aria-hidden': true }, '·') : null,
        !settled && item.at > 0 ? h(Elapsed, { at: item.at, className: 'bt-ib-time', dot: false }) : null),
      settled
        ? h('span', { className: 'bt-ib-ok', role: 'status', 'data-tone': shownOutcome.tone },
            shownOutcome.tone === 'reject' ? h(CloseIcon) : h(CheckIcon),
            t(shownOutcome.label))
        : showOpenLink
          ? h('button', { type: 'button', className: 'bt-ib-link', onClick: () => openItem(item, actions) },
              t('Open in chat'), h(ChevronRightIcon))
          : null),
    h('div', { ref: detailRef, className: 'bt-ib-detail', 'data-locked': locked || undefined, 'aria-hidden': locked || undefined },
      h(ItemBody, { item, bot, payload, locked, summary, roster, actions, hooks, onOutcome })))))
}

// An answered item holds its full height briefly with a clear status pill so the next
// card never jumps right under the pointer, then collapses smoothly in one single glide.
const SETTLE_MS = 480
const REDUCED_SETTLE_MS = 320
const EXIT_MS = SPRING_TRAIL.duration
const EXIT_BUFFER_MS = 28
function useLeaving(items, onRemoved) {
  const [gone, setGone] = useState(() => new Map())
  const last = useRef(items)
  const tokenRef = useRef(0)
  // Track live leaving tokens outside React state updaters so React 18/19 automatic
  // batching (which defers setState callbacks inside setTimeout) never skips phase 2.
  const activeTokens = useRef(new Map())
  const timers = useRef(new Map())
  const onRemovedRef = useRef(onRemoved)
  onRemovedRef.current = onRemoved
  const clearFor = (id) => {
    const active = timers.current.get(id)
    if (!active) return
    clearTimeout(active)
    timers.current.delete(id)
  }
  useEffect(() => () => {
    for (const timer of timers.current.values()) clearTimeout(timer)
    timers.current.clear()
    activeTokens.current.clear()
  }, [])
  const ids = new Set(items.map(item => item.id))
  const leftNow = last.current.filter(item => !ids.has(item.id))
  const effective = (() => {
    const back = [...gone.keys()].filter(id => ids.has(id))
    if (back.length === 0 && leftNow.length === 0) return gone
    const next = new Map(gone)
    for (const id of back) next.delete(id)
    for (const item of leftNow) next.set(item.id, { item, phase: 'settled', token: 0 })
    return next
  })()
  useEffect(() => {
    const currentIds = new Set(items.map(item => item.id))
    const left = last.current.filter(item => !currentIds.has(item.id))
    last.current = items
    const restored = [...activeTokens.current.keys()].filter(id => currentIds.has(id))
    for (const id of restored) {
      clearFor(id)
      activeTokens.current.delete(id)
    }
    const entries = left.map((item) => {
      const token = ++tokenRef.current
      clearFor(item.id)
      activeTokens.current.set(item.id, token)
      return { item, phase: 'settled', token }
    })
    if (restored.length > 0 || entries.length > 0) {
      // One that is back (its answer failed or was re-raised) is not leaving any more.
      setGone((current) => {
        const next = new Map(current)
        for (const id of restored) next.delete(id)
        for (const entry of entries) next.set(entry.item.id, entry)
        return next
      })
    }
    for (const id of restored) onRemovedRef.current?.(id)
    if (entries.length === 0) return
    const quiet = reducedMotion()
    const settleDelay = quiet ? REDUCED_SETTLE_MS : SETTLE_MS
    const remove = (entry) => {
      if (activeTokens.current.get(entry.item.id) !== entry.token) return
      activeTokens.current.delete(entry.item.id)
      timers.current.delete(entry.item.id)
      setGone((current) => {
        if (current.get(entry.item.id)?.token !== entry.token) return current
        const next = new Map(current)
        next.delete(entry.item.id)
        return next
      })
      onRemovedRef.current?.(entry.item.id)
    }
    for (const entry of entries) {
      const timer = setTimeout(() => {
        if (activeTokens.current.get(entry.item.id) !== entry.token) return
        if (quiet || reducedMotion()) { remove(entry); return }
        setGone((current) => {
          if (current.get(entry.item.id)?.token !== entry.token) return current
          const next = new Map(current)
          next.set(entry.item.id, { ...entry, phase: 'exiting' })
          return next
        })
        timers.current.set(entry.item.id, setTimeout(() => remove(entry), EXIT_MS + EXIT_BUFFER_MS))
      }, settleDelay)
      timers.current.set(entry.item.id, timer)
    }
  }, [items])
  return effective
}

function Empty({ text, soft = false }) {
  return h('div', { className: 'bt-ib-empty', 'data-soft': soft || undefined },
    h('span', { className: 'bt-ib-empty-mark', 'aria-hidden': true }, h(InboxIcon, { size: 22 })),
    h('span', { className: 'bt-ib-empty-text' }, text))
}

/**
 * The inbox page over the conversation column. Waiting for you: a single-column batch
 * triage list where every item is directly actionable with one click and zero nested
 * boxes. New replies: unread conversations; clicking opens the chat.
 */
export function InboxPane({ paneLeft, modal, roster, actions, useSessions, useWork, useComputer, useSessionStatus, useBotCompletions, useBrowserHolds, useBrowserTabs, useBrowserPages }) {
  const [tab, setTab] = useState('wait')
  const [who, setWho] = useState('all')
  const paneRef = useRef(null)
  const refs = useRef(new Map())
  const outcomesRef = useRef(new Map())
  const bornLiveRef = useRef(new Set())
  const seenRef = useRef(null)
  const onOutcome = useCallback((id, outcome) => {
    if (outcome) outcomesRef.current.set(id, outcome)
    else outcomesRef.current.delete(id)
  }, [])
  const onRemoved = useCallback((id) => {
    outcomesRef.current.delete(id)
    bornLiveRef.current.delete(id)
    seenRef.current?.ids.delete(id)
  }, [])

  useEffect(() => {
    const opener = typeof document !== 'undefined' ? document.activeElement : null
    paneRef.current?.focus?.({ preventScroll: true })
    return () => {
      if (typeof document === 'undefined' || !opener || typeof opener.focus !== 'function' || opener.isConnected === false) return
      const active = document.activeElement
      if (!active || active === document.body || paneRef.current?.contains?.(active)) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])

  const items = inboxItems(roster)
  const gone = useLeaving(items, onRemoved)
  const approvals = (useWork ?? useNothing)(work => work?.approvals) ?? NONE
  const paused = (useWork ?? useNothing)(work => work?.paused) ?? NONE
  const asks = (useComputer ?? useNothing)(computer => computer?.asks) ?? {}
  const computerHolds = (useComputer ?? useNothing)(computer => computer?.holds) ?? {}
  const browserHolds = (useBrowserHolds ?? useNothing)(holds => holds) ?? {}
  const hooks = { approvals, paused, asks, computerHolds, browserHolds, browser: { useBrowserTabs, useBrowserPages } }

  const visible = [...items, ...[...gone.values()].map(entry => entry.item)]
    .filter((item, index, all) => all.findIndex(other => other.id === item.id) === index)
  const sources = []
  for (const item of visible) {
    for (const id of [item.roomId, item.roomId === undefined ? item.botId : undefined]) {
      if (id !== undefined && !sources.includes(id)) sources.push(id)
    }
  }
  // Reset a depleted filter synchronously during render so the empty state never flashes
  // for one frame before the effect restores `who` to 'all'.
  const activeWho = who !== 'all' && !sources.includes(who) ? 'all' : who
  const shown = visible.filter(item => activeWho === 'all' || item.botId === activeWho || item.roomId === activeWho)
  const scopeKey = `${tab}:${activeWho}`
  if (seenRef.current === null || seenRef.current.scope !== scopeKey) {
    seenRef.current = { scope: scopeKey, ids: new Set(items.map(item => item.id)) }
    bornLiveRef.current.clear()
  }
  const freshIds = items.filter(item => !seenRef.current.ids.has(item.id)).map(item => item.id)
  const freshKey = freshIds.join('|')
  useEffect(() => {
    for (const id of freshIds) {
      seenRef.current.ids.add(id)
      bornLiveRef.current.add(id)
    }
  }, [scopeKey, freshKey])
  const nameOf = id => roster.byId?.[id]?.name ?? roster.roomsById?.[id]?.name ?? ''
  useEffect(() => { if (who !== 'all' && !sources.includes(who)) setWho('all') }, [sources.join('|')])
  useEscape(() => actions.closeInbox?.())
  useCloseLayer(() => actions.closeInbox?.())

  // Conversations with replies not read yet: a Bot's own chat, or a group chat. A Bot's
  // chat reads the window's completions (bot-completions.js leaves out exchanges the user
  // does not see) where it has them, else the Session's own status.
  const completedBots = (useBotCompletions ?? useNothing)(map => Object.keys(map ?? {}).filter(id => map[id] === true).sort().join('|'))
  const statusBots = (useSessionStatus ?? useNothing)(map => (roster.bots ?? []).map(bot => currentPart(bot)).filter(id => map?.get?.(id)?.completionUnread === true).join('|'))
  const botUnread = (useBotCompletions ? completedBots : statusBots) ?? ''
  const roomUnread = (useSessionStatus ?? useNothing)(map => (roster.rooms ?? []).filter(room => map?.get?.(room.sessionId ?? room.id)?.completionUnread === true).map(room => room.id).join('|')) ?? ''
  const unreadParts = new Set(botUnread.split('|').filter(Boolean))
  const unreadRoomIds = roomUnread.split('|').filter(Boolean)
  const roomMetaKey = (useSessions ?? useNothing)(list => unreadRoomIds.map((id) => {
    const room = roster.roomsById?.[id]
    if (!room) return ''
    const part = room.sessionId ?? room.id
    return `${id}\u0000${list?.byId?.[part]?.updatedAt ?? 0}\u0000${previewOf(list, part)}`
  }).join('\u0001')) ?? ''
  const roomMeta = new Map(roomMetaKey ? roomMetaKey.split('\u0001').filter(Boolean).map((entry) => {
    const [id, at, preview] = entry.split('\u0000')
    return [id, { at: Number(at) || 0, preview: preview ?? '' }]
  }) : [])
  const replies = [
    ...(roster.bots ?? []).filter(bot => unreadParts.has(currentPart(bot))).map(bot => ({ id: bot.id, bot, at: bot.lastAt ?? 0, preview: bot.preview })),
    ...unreadRoomIds.map(id => roster.roomsById?.[id]).filter(Boolean).map((room) => {
      const meta = roomMeta.get(room.id)
      return { id: room.id, room, at: room.lastAt || meta?.at || 0, preview: room.preview || meta?.preview || '' }
    }),
  ].sort((a, b) => b.at - a.at)

  const sections = INBOX_SECTIONS.map(([group, title]) => {
    const rows = shown.filter(item => item.group === group).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    return { group, title, rows }
  }).filter(section => section.rows.length > 0)

  const orderedRows = sections.flatMap(section => section.rows)
  const goneKey = [...gone.entries()].map(([id, entry]) => `${id}:${entry.phase}`).join('|')
  // Keep focus inside the inbox when the focused card settles (and turns inert), moving
  // cleanly to the next waiting card without jumping the scroll position.
  useEffect(() => {
    if (tab !== 'wait' || typeof document === 'undefined') return
    const active = document.activeElement
    if (!active || active === document.body || active === paneRef.current) return
    const settledIndex = orderedRows.findIndex((item) => {
      if (!gone.has(item.id)) return false
      const node = refs.current.get(item.id)
      return node === active || Boolean(node?.contains?.(active))
    })
    if (settledIndex === -1) return
    const after = orderedRows.slice(settledIndex + 1).find(item => !gone.has(item.id))
    const before = orderedRows.slice(0, settledIndex).reverse().find(item => !gone.has(item.id))
    const target = (after ?? before) ? refs.current.get((after ?? before).id) : paneRef.current
    target?.focus?.({ preventScroll: true })
  }, [tab, goneKey])

  // ↑ ↓ step focus across cards or replies without stealing keys handled by inner
  // widgets (charts, menus, sliders, radiogroups, form inputs).
  const onKey = (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step === undefined || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (typeof Element !== 'undefined' && event.target instanceof Element
      && event.target.closest('input,textarea,select,[contenteditable=true],[role=menu],[role=listbox],[role=slider],[role=radiogroup]')) return
    const ids = tab === 'wait'
      ? sections.flatMap(section => section.rows).filter(item => !gone.has(item.id)).map(item => item.id)
      : replies.map(entry => `reply:${entry.id}`)
    if (ids.length === 0) return
    event.preventDefault()
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const at = ids.findIndex((id) => {
      const node = refs.current.get(id)
      return node === active || Boolean(active && node?.contains?.(active))
    })
    const next = ids[at === -1 ? 0 : Math.max(0, Math.min(ids.length - 1, at + step))]
    const target = refs.current.get(next)
    target?.focus?.({ preventScroll: false })
    target?.scrollIntoView?.({ block: 'nearest' })
  }

  const count = items.length
  const showPills = tab === 'wait' && sources.length > 1
  const hadItemsRef = useRef(shown.length > 0)
  const becameEmpty = tab === 'wait' && shown.length === 0 && hadItemsRef.current
  useEffect(() => { if (tab === 'wait') hadItemsRef.current = shown.length > 0 }, [tab, shown.length])

  return h('div', { className: 'bt-pane bt-ib-pane', style: { left: paneLeft } },
    h(OptionKeyGuard),
    h('div', { ref: paneRef, tabIndex: -1, className: 'bt-ib-page', role: 'dialog', 'aria-modal': modal || undefined, 'aria-label': t('Inbox'), onKeyDown: onKey },
      h('header', { className: 'bt-ib-top', 'data-window-drag': true },
        h('div', { className: 'bt-ib-top-in' },
          h('div', { className: 'bt-ib-head-row' },
            h('div', { className: 'bt-ib-head-left' },
              h('h1', null, t('Inbox')),
              h(Segmented, { label: t('Inbox'), value: tab, className: 'bt-ib-seg' },
                h('button', { type: 'button', 'aria-pressed': tab === 'wait', onClick: () => setTab('wait') },
                  t('Waiting for you'), count > 0 ? h('span', { className: 'bt-ib-tab-n' }, String(count)) : null),
                h('button', { type: 'button', 'aria-pressed': tab === 'replies', onClick: () => setTab('replies') },
                  t('New replies'), replies.length > 0 ? h('span', { className: 'bt-ib-tab-n' }, String(replies.length)) : null))),
            h('button', { type: 'button', className: 'bt-icon-btn bt-ib-close', 'aria-label': t('Close'), title: t('Close'), onClick: () => actions.closeInbox?.() }, h(CloseIcon))),
          h(Collapse, { open: showPills },
            h('div', { className: 'bt-ib-pills', role: 'group', 'aria-label': t('Filter by Bot or group chat'), 'aria-hidden': !showPills || undefined },
              h('button', {
                type: 'button', className: 'bt-ib-pill', 'aria-pressed': activeWho === 'all', tabIndex: showPills ? undefined : -1,
                onClick: () => setWho('all'),
              }, t('All')),
              sources.map((id) => {
                const sourceBot = roster.byId?.[id]
                const sourceRoom = roster.roomsById?.[id]
                return h('button', {
                  key: id, type: 'button', className: 'bt-ib-pill', 'aria-pressed': activeWho === id, tabIndex: showPills ? undefined : -1,
                  onClick: () => setWho(current => (current === id ? 'all' : id)),
                },
                sourceBot ? h(BotAvatar, { bot: sourceBot, size: 16, badge: false, live: false })
                  : sourceRoom ? h(RoomAvatar, { room: sourceRoom, roster, size: 16 }) : null,
                h('span', null, nameOf(id)))
              }))))),
      h('div', { className: 'bt-ib-scroll' },
        h('div', { key: scopeKey, className: 'bt-ib-stage' },
          tab === 'wait'
            ? (shown.length === 0
                ? h(Empty, { text: t('Nothing waits for you'), soft: becameEmpty })
                : h('div', { className: 'bt-ib-sections' }, sections.map(({ group, title, rows }) => {
                    const left = rows.filter(item => !gone.has(item.id)).length
                    const sectionExiting = rows.length > 0 && rows.every(item => gone.get(item.id)?.phase === 'exiting')
                    return h('div', { key: group, className: 'bt-ib-sec-slot', 'data-exiting': sectionExiting || undefined },
                      h('section', { className: 'bt-ib-sec', 'data-exiting': sectionExiting || undefined },
                        h('div', { className: 'bt-ib-sec-head-slot', 'data-exiting': sectionExiting || undefined },
                          h('div', { className: 'bt-ib-sec-head-in' },
                            h('h3', null,
                              h('span', { className: 'bt-ib-dot', 'data-group': group, 'aria-hidden': true }),
                              t(title),
                              left > 0 ? h('span', { className: 'bt-ib-sec-n' }, String(left)) : null))),
                        h('div', { className: 'bt-ib-list' }, rows.map(item => h(TriageCard, {
                          key: item.id,
                          item,
                          leavePhase: gone.get(item.id)?.phase ?? null,
                          outcome: outcomesRef.current.get(item.id),
                          onOutcome,
                          entering: bornLiveRef.current.has(item.id) || freshIds.includes(item.id),
                          roster,
                          actions,
                          hooks,
                          itemRef: (node) => { if (node) refs.current.set(item.id, node); else refs.current.delete(item.id) },
                        })))))
                  })))
            : (replies.length === 0
                ? h(Empty, { text: t('No new replies') })
                : h('div', { className: 'bt-ib-replies' }, replies.map(entry => h('button', {
                    key: entry.id,
                    ref: (node) => { const key = `reply:${entry.id}`; if (node) refs.current.set(key, node); else refs.current.delete(key) },
                    type: 'button',
                    className: 'bt-ib-row bt-ib-reply-row',
                    'data-item-id': `reply:${entry.id}`,
                    onClick: () => { actions.openSession(entry.id); actions.closeInbox?.() },
                  },
                  entry.bot ? h(BotAvatar, { bot: entry.bot, size: 36, badge: false, live: false }) : h(RoomAvatar, { room: entry.room, roster, size: 36 }),
                  h('span', { className: 'bt-ib-copy' },
                    h('span', { className: 'bt-ib-reply-head' },
                      h('span', { className: 'bt-ib-reply-top' },
                        h('span', { className: 'bt-ib-unread-dot', 'aria-hidden': true }),
                        h('span', { className: 'bt-ib-name' }, (entry.bot ?? entry.room).name)),
                      entry.at > 0 ? h(Elapsed, { at: entry.at, className: 'bt-ib-time', dot: false }) : null),
                    entry.preview ? h('span', { className: 'bt-ib-preview' }, entry.preview) : null),
                  h('span', { className: 'bt-ib-go', 'aria-hidden': true }, h(ChevronRightIcon))))))))))
}

export const INBOX_CSS = `
.bt-ib-trigger{position:relative}
.bt-ib-trigger[data-has]{color:var(--bt-ink)}
.bt-side-top .bt-ib-trigger[aria-current=page],.bt-leftcol-foot-rail .bt-ib-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-ib-badge{position:absolute;top:-1px;right:-2px;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:999px;corner-shape:round;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:10px;line-height:15px;font-weight:600;text-align:center;font-variant-numeric:tabular-nums;box-shadow:0 0 0 1.5px var(--bt-sidebar);pointer-events:none}
.bt-ib-trigger[data-rail] .bt-ib-badge{top:-3px;right:-3px;min-width:16px;height:16px;line-height:16px}
.bt-ib-pane{z-index:44}
.bt-ib-page{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font);animation:bt-ib-fade .14s ease-out}
.bt-ib-page:focus{outline:none}
.bt-ib-top{flex:none;padding:14px 28px 12px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-ib-top-in{display:flex;flex-direction:column;max-width:680px;margin:0 auto}
.bt-ib-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-ib-head-left{display:flex;align-items:center;gap:16px;min-width:0;flex-wrap:wrap}
.bt-ib-top h1{margin:0;font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.bt-ib-close{flex:none;color:var(--bt-ink-2)}
.bt-ib-seg{flex:none}
.bt-ib-seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;font-size:13px;white-space:nowrap}
.bt-ib-tab-n{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ib-seg button[aria-pressed=true] .bt-ib-tab-n{color:var(--bt-ink-2)}
.bt-ib-pills{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;padding:10px 3px 3px;margin:0 -3px -3px;box-sizing:border-box}
.bt-ib-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border:0;border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-pill:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-pill[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-ib-pill:focus-visible,.bt-ib-row:focus-visible,.bt-ib-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-ib-scroll{flex:1;min-height:0;overflow-y:auto;overflow-anchor:none;padding:20px 28px 40px;display:flex;flex-direction:column;box-sizing:border-box}
.bt-ib-stage{width:100%;max-width:680px;margin:0 auto;box-sizing:border-box;animation:bt-ib-stage-in .16s ease-out backwards}
.bt-ib-sections{display:flex;flex-direction:column;margin-bottom:-24px}
.bt-ib-sec-slot{padding-bottom:24px;transition:${spring(SPRING_TRAIL, 'padding-bottom')}}
.bt-ib-sec-slot[data-exiting]{padding-bottom:0;pointer-events:none}
.bt-ib-sec{display:flex;flex-direction:column}
.bt-ib-sec-head-slot{display:grid;grid-template-rows:1fr;transition:${spring(SPRING_TRAIL, 'grid-template-rows')},opacity .2s ease-out}
.bt-ib-sec-head-slot[data-exiting]{grid-template-rows:0fr;opacity:0}
.bt-ib-sec-head-in{min-height:0;overflow:hidden}
.bt-ib-sec h3{display:flex;align-items:center;gap:7px;margin:0 0 10px;padding:0 2px;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-ib-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--bt-ink-3)}
.bt-ib-dot[data-group=decide]{background:var(--bt-star)}
.bt-ib-dot[data-group=fix]{background:var(--bt-danger)}
.bt-ib-dot[data-group=suggest]{background:var(--bt-accent)}
.bt-ib-sec-n{color:var(--bt-ink-3);font-weight:500;font-variant-numeric:tabular-nums}
.bt-ib-list{display:flex;flex-direction:column;margin:-3px -4px -7px;transition:${spring(SPRING_TRAIL, 'margin-top', 'margin-bottom')}}
.bt-ib-sec[data-exiting]>.bt-ib-list{margin-top:0;margin-bottom:0}
.bt-ib-slot{display:grid;grid-template-rows:1fr;transition:${spring(SPRING_TRAIL, 'grid-template-rows')}}
.bt-ib-slot[data-exiting]{grid-template-rows:0fr;pointer-events:none}
.bt-ib-slot[data-entering]{animation:bt-ib-enter ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-ib-fade .2s ease-out backwards}
.bt-ib-slot-in{min-height:0;overflow:hidden}
.bt-ib-slot-in>.bt-ib-row{margin:3px 4px 7px}
.bt-ib-row{border-radius:12px;background:var(--bt-card);border:1px solid var(--bt-line);box-sizing:border-box;transform-origin:50% 0%;transition:border-color .18s ease,opacity .22s ease-out,${spring(SPRING_TRAIL, 'translate', 'scale')}}
.bt-ib-row:hover:not([data-settled]){border-color:var(--bt-line-2)}
.bt-ib-row[data-settled][data-tone=ok]{border-color:color-mix(in srgb,var(--bt-green) 36%,var(--bt-line))}
.bt-ib-row[data-settled][data-tone=reject]{border-color:color-mix(in srgb,var(--bt-danger) 28%,var(--bt-line))}
.bt-ib-row[data-exiting]{opacity:0;translate:0 -8px;scale:.986}
.bt-ib-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:38px;padding:7px 12px 7px 14px;border-bottom:1px solid var(--bt-line);border-radius:12px 12px 0 0;box-sizing:border-box;transition:background-color .18s ease,border-color .18s ease}
.bt-ib-row[data-settled][data-tone=ok]>.bt-ib-bar{background:color-mix(in srgb,var(--bt-green) 7%,transparent);border-bottom-color:color-mix(in srgb,var(--bt-green) 16%,var(--bt-line))}
.bt-ib-row[data-settled][data-tone=reject]>.bt-ib-bar{background:color-mix(in srgb,var(--bt-danger) 6%,transparent);border-bottom-color:color-mix(in srgb,var(--bt-danger) 14%,var(--bt-line))}
.bt-ib-who{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-2);transition:opacity .18s ease}
.bt-ib-row[data-settled]>.bt-ib-bar .bt-ib-who{opacity:.72}
.bt-ib-noface{flex:none}
.bt-ib-name{min-width:0;font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ib-sep{flex:none;color:var(--bt-ink-3)}
.bt-ib-kind{flex:none;font-weight:500;color:var(--bt-ink-2)}
.bt-ib-kind[data-group=decide]{color:var(--bt-warn)}
.bt-ib-kind[data-group=fix]{color:var(--bt-danger)}
.bt-ib-kind[data-group=suggest]{color:var(--bt-accent)}
.bt-ib-time{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ib-ok{flex:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px 0 6px;border-radius:999px;background:color-mix(in srgb,var(--bt-green) 12%,transparent);font-size:12px;line-height:16px;color:var(--bt-green);font-weight:500;white-space:nowrap;box-sizing:border-box;animation:bt-ib-ok-in .18s ease-out backwards}
.bt-ib-ok[data-tone=reject]{background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger)}
.bt-ib-ok svg{flex:none;width:14px;height:14px;animation:bt-check-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
.bt-ib-link{flex:none;display:inline-flex;align-items:center;gap:2px;height:24px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ib-link:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ib-detail{padding:14px 16px;transition:opacity .18s ease}
.bt-ib-detail[data-locked]{pointer-events:none;user-select:none}
.bt-ib-row[data-settled]>.bt-ib-detail{opacity:.42}
.bt-ib-page .bt-ib-detail .bt-q-inline{margin:0;max-width:none;width:100%;order:0}
.bt-ib-page .bt-ib-detail .bt-q{margin:0;max-width:none;width:100%;order:0;padding:0;border:0;border-radius:0;background:none;box-shadow:none;animation:none}
.bt-ib-page .bt-ib-detail .bt-q-submit,.bt-ib-page .bt-ib-detail .dv-q-submit{animation:none}
.bt-ib-compact{display:flex;align-items:center;justify-content:space-between;gap:12px}
.bt-ib-compact-text{min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink)}
.bt-ib-btn{flex:none;height:30px;padding:0 14px;font-size:13px;font-weight:500}
.bt-ib-replies{display:flex;flex-direction:column;gap:4px}
.bt-ib-reply-row{width:100%;display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:10px;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-ib-reply-row:hover{background:var(--bt-hover)}
.bt-ib-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.bt-ib-reply-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.bt-ib-reply-top{display:inline-flex;align-items:center;gap:7px;min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink)}
.bt-ib-unread-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;background:var(--bt-accent)}
.bt-ib-preview{font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.bt-ib-go{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--bt-ink-3);transition:color .12s ease}
.bt-ib-reply-row:hover .bt-ib-go{color:var(--bt-ink-2)}
.bt-ib-empty{display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:108px!important;text-align:center}
.bt-ib-empty[data-soft]{animation:bt-ib-enter ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-ib-fade .24s ease-out backwards}
.bt-ib-empty-mark{width:48px;height:48px;border-radius:50%;corner-shape:round;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink-3)}
.bt-ib-empty-text{font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink-2)}
@keyframes bt-ib-fade{from{opacity:0}}
@keyframes bt-ib-stage-in{from{opacity:0;translate:0 4px}}
@keyframes bt-ib-enter{from{translate:0 8px}}
@keyframes bt-ib-ok-in{from{opacity:0;translate:4px 0}}
@media (prefers-reduced-motion:reduce){.bt-ib-page,.bt-ib-stage,.bt-ib-slot[data-entering],.bt-ib-ok,.bt-ib-ok svg,.bt-ib-empty[data-soft]{animation:none}.bt-ib-pill,.bt-ib-sec-slot,.bt-ib-sec-head-slot,.bt-ib-list,.bt-ib-slot,.bt-ib-row,.bt-ib-bar,.bt-ib-who,.bt-ib-detail,.bt-ib-reply-row,.bt-ib-link,.bt-ib-go{transition:none}}
`
