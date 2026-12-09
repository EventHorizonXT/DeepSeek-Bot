import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import {
  ACTIVITY_EXIT_GRACE_MS,
  ACTIVITY_FADE_MS,
  ACTIVITY_PHRASE_HOLD_MS,
  resolveActivityTransition,
  shouldShowReconnectImmediately,
  type ActivitySnapshot,
  type ActivityTarget,
} from './activity.ts'

const idle: ActivitySnapshot = { entry: null, visible: false, shownAt: 0 }
const botA = { id: 'b-river', name: 'River' }
const botB = { id: 'b-coder', name: 'Coder' }

test('entering from idle displays status immediately without artificial delay', () => {
  const target = { bot: botA, doing: 'Thinking about it', state: 'thinking' }
  const next = resolveActivityTransition(idle, target, 1_000)
  assert.deepEqual(next.snapshot, { entry: target, visible: true, shownAt: 1_000 })
  assert.equal(next.swapAfterMs, null)
  assert.equal(next.hideAfterMs, null)
})

test('rapid phrase changes on the same Bot wait out ACTIVITY_PHRASE_HOLD_MS', () => {
  const first = { bot: botA, doing: 'Thinking about it', state: 'thinking' }
  const current: ActivitySnapshot = { entry: first, visible: true, shownAt: 1_000 }
  const second = { bot: botA, doing: 'Checking memory', state: 'searching' }

  const tooSoon = resolveActivityTransition(current, second, 1_250)
  assert.equal(tooSoon.snapshot.entry?.doing, 'Thinking about it')
  assert.equal(tooSoon.swapAfterMs, ACTIVITY_PHRASE_HOLD_MS - 250)
  assert.equal(tooSoon.hideAfterMs, null)

  const afterHold = resolveActivityTransition(current, second, 1_000 + ACTIVITY_PHRASE_HOLD_MS)
  assert.deepEqual(afterHold.snapshot, { entry: second, visible: true, shownAt: 1_000 + ACTIVITY_PHRASE_HOLD_MS })
  assert.equal(afterHold.swapAfterMs, null)
})

test('switching active group speaker updates immediately without waiting for phrase hold', () => {
  const current: ActivitySnapshot = {
    entry: { bot: botA, doing: 'River · Thinking about it', state: 'thinking' },
    visible: true,
    shownAt: 1_000,
  }
  const speakerB = { bot: botB, doing: 'Coder · Writing a file', state: 'working' }
  const next = resolveActivityTransition(current, speakerB, 1_100)
  assert.deepEqual(next.snapshot, { entry: speakerB, visible: true, shownAt: 1_100 })
  assert.equal(next.swapAfterMs, null)
})

test('dropping to null holds the current row for ACTIVITY_EXIT_GRACE_MS and cancels if work resumes', () => {
  const active = { bot: botA, doing: 'Checking memory', state: 'searching' }
  const current: ActivitySnapshot = { entry: active, visible: true, shownAt: 2_000 }

  const leaving = resolveActivityTransition(current, null, 2_200)
  assert.equal(leaving.snapshot, current)
  assert.equal(leaving.hideAfterMs, ACTIVITY_EXIT_GRACE_MS)

  // Resuming with the same display mid-fade restores visibility without resetting entry.
  const fading: ActivitySnapshot = { entry: active, visible: false, shownAt: 2_000 }
  const resumed = resolveActivityTransition(fading, { ...active }, 2_900)
  assert.equal(resumed.snapshot.visible, true)
  assert.equal(resumed.snapshot.entry?.doing, 'Checking memory')
  assert.equal(resumed.hideAfterMs, null)

  // Already hidden/idle does not reschedule another hide timer.
  const stayedHidden = resolveActivityTransition(fading, null, 2_950)
  assert.equal(stayedHidden.hideAfterMs, null)
  assert.equal(resolveActivityTransition(idle, null, 3_000).hideAfterMs, null)
})

test('same display with updated Bot reference refreshes bot object without resetting shownAt', () => {
  const botARefreshed = { id: 'b-river', name: 'River v2' }
  const current: ActivitySnapshot = {
    entry: { bot: botA, doing: 'Thinking about it', state: 'thinking' },
    visible: true,
    shownAt: 5_000,
  }
  const next = resolveActivityTransition(current, { bot: botARefreshed, doing: 'Thinking about it', state: 'thinking' }, 5_400)
  assert.equal(next.snapshot.entry?.bot, botARefreshed)
  assert.equal(next.snapshot.shownAt, 5_000)
})

test('header reconnect banner shows immediately only for account auth errors', () => {
  assert.equal(shouldShowReconnectImmediately({ hasTeam: true, online: false, hasAuthError: true }), true)
  assert.equal(shouldShowReconnectImmediately({ hasTeam: true, online: false, hasAuthError: false }), false)
  assert.equal(shouldShowReconnectImmediately({ hasTeam: true, online: true, hasAuthError: true }), false)
  assert.equal(shouldShowReconnectImmediately({ hasTeam: false, online: false, hasAuthError: true }), false)
})

function mountStableActivityHarness() {
  const src = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  const start = src.indexOf('function useStableActivity(')
  const end = src.indexOf('\nconst type = {', start)
  assert.ok(start !== -1 && end > start, 'useStableActivity snippet located in Chat.tsx')
  const js = ts.transpileModule(src.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  let now = 10_000
  let nextId = 1
  const timers = new Map<number, { due: number; fn: () => void }>()
  let stateInit = false
  let stateValue: ActivitySnapshot = { entry: null, visible: false, shownAt: 0 }
  const refs: Array<{ current: unknown }> = []
  let refCursor = 0
  let lastDeps: unknown[] | undefined
  let cleanup: (() => void) | undefined

  const hook = runInNewContext(`(() => {\n${js}\nreturn useStableActivity;\n})()`, {
    Date: { now: () => now },
    ACTIVITY_FADE_MS,
    resolveActivityTransition,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++
      timers.set(id, { due: now + Math.max(0, ms), fn })
      return id
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
    useState(init: () => ActivitySnapshot) {
      if (!stateInit) {
        stateValue = init()
        stateInit = true
      }
      return [stateValue, (next: ActivitySnapshot) => { stateValue = next }]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (refs[idx] === undefined) refs[idx] = { current: init }
      return refs[idx]
    },
    useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
      const changed = lastDeps === undefined || deps.length !== lastDeps.length || deps.some((d, i) => !Object.is(d, lastDeps![i]))
      if (!changed) return
      cleanup?.()
      cleanup = undefined
      lastDeps = deps
      cleanup = effect()
    },
  }) as (target: ActivityTarget | null, chatKey: string) => ActivitySnapshot

  const render = (target: ActivityTarget | null, chatKey: string) => {
    refCursor = 0
    return hook(target, chatKey)
  }
  const advance = (ms: number) => {
    const targetTime = now + ms
    while (true) {
      let earliest: [number, { due: number; fn: () => void }] | undefined
      for (const entry of timers.entries()) {
        if (entry[1].due <= targetTime && (earliest === undefined || entry[1].due < earliest[1].due)) {
          earliest = entry
        }
      }
      if (earliest === undefined) break
      timers.delete(earliest[0])
      now = earliest[1].due
      earliest[1].fn()
    }
    now = targetTime
  }
  const unmount = () => {
    cleanup?.()
    cleanup = undefined
  }
  return { render, advance, unmount, snapshot: () => ({ ...stateValue }), activeTimers: () => timers.size }
}

test('useStableActivity cancels timers across target -> null -> target, chat switches, and unmount', () => {
  const h = mountStableActivityHarness()
  const thinking = { bot: botA, doing: 'Thinking about it', state: 'thinking' }
  const searching = { bot: botA, doing: 'Checking memory', state: 'searching' }

  // Initial active target shows immediately.
  h.render(thinking, 'bot:b-river')
  assert.equal(h.snapshot().visible, true)
  assert.equal(h.snapshot().entry?.doing, 'Thinking about it')
  assert.equal(h.activeTimers(), 0)

  // Brief target -> null -> target during exit grace cancels hideTimer.
  h.render(null, 'bot:b-river')
  assert.equal(h.activeTimers(), 1)
  h.advance(ACTIVITY_EXIT_GRACE_MS - 100)
  assert.equal(h.snapshot().visible, true)
  h.render(thinking, 'bot:b-river')
  assert.equal(h.activeTimers(), 0)
  h.advance(ACTIVITY_EXIT_GRACE_MS + ACTIVITY_FADE_MS + 100)
  assert.equal(h.snapshot().visible, true)
  assert.equal(h.snapshot().entry?.doing, 'Thinking about it')

  // target -> null enters fade after exit grace; resuming mid-fade cancels unmountTimer.
  h.render(null, 'bot:b-river')
  h.advance(ACTIVITY_EXIT_GRACE_MS)
  assert.equal(h.snapshot().visible, false)
  assert.notEqual(h.snapshot().entry, null, 'entry stays mounted during fade-out')
  assert.equal(h.activeTimers(), 1)
  h.advance(Math.floor(ACTIVITY_FADE_MS / 2))
  h.render({ ...thinking }, 'bot:b-river')
  assert.equal(h.snapshot().visible, true)
  assert.equal(h.activeTimers(), 0)

  // Full fade-out clears entry and leaves zero active timers.
  h.render(null, 'bot:b-river')
  h.advance(ACTIVITY_EXIT_GRACE_MS + ACTIVITY_FADE_MS + 25)
  assert.deepEqual(h.snapshot(), { entry: null, visible: false, shownAt: 0 })
  assert.equal(h.activeTimers(), 0)

  // Switching chatKey clears any pending phrase-hold swapTimer and resets immediately.
  h.render(thinking, 'bot:b-river')
  h.advance(100)
  h.render(searching, 'bot:b-river')
  assert.equal(h.snapshot().entry?.doing, 'Thinking about it')
  assert.equal(h.activeTimers(), 1)
  h.render(null, 'bot:b-coder')
  assert.deepEqual(h.snapshot(), { entry: null, visible: false, shownAt: 0 })
  assert.equal(h.activeTimers(), 0)

  // Unmount cancels in-flight hide timer.
  h.render(thinking, 'bot:b-coder')
  h.render(null, 'bot:b-coder')
  assert.equal(h.activeTimers(), 1)
  h.unmount()
  assert.equal(h.activeTimers(), 0)
})
