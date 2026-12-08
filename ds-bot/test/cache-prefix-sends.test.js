import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  isSessionPrefixWarm,
  noteSentRequest,
  releaseSentRequests,
  sentRequestFootprint,
  settleSentRequests,
} from '../src/host/cache-prefix.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installUsage } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'

// Every test tracks byte accounting as a delta from the footprint before it ran:
// the module-level evidence is shared, so each test cleans up exactly what it noted.
const request = (provider, model, count) => ({
  provider,
  model,
  messages: Array.from({ length: count }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] })),
})

// One send of `count` messages costs (count + 1) digests plus the record overhead:
// (count + 1) * 48 + 96 bytes as cache-prefix.js tracks them.
const SEND_BYTES = count => (count + 1) * 48 + 96

// The real wiring: installParts feeds answers into the retention evidence,
// installUsage notes each request as the last llm/stream listener and settles the
// sends of ended steps and turns.
function wiredHarness(t) {
  const ctx = fakeContext()
  const home = mkdtempSync(join(tmpdir(), 'dsb-sends-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const releaseListeners = []
  const rt = {
    ctx,
    home,
    config: {},
    warn: () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    isBotSession: () => false,
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    onSessionReleased: (listener) => { releaseListeners.push(listener); return () => {} },
    state: { bots: {}, rooms: {}, agents: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
  }
  installParts(rt)
  installUsage(rt)
  return { ctx, rt, releaseListeners }
}

test('a request whose step or turn ends without an answer reclaims its pending digests', () => {
  const before = sentRequestFootprint()
  noteSentRequest('sends-settle-a', request('p', 'm', 3), { now: 1_000 })
  noteSentRequest('sends-settle-a', request('p', 'm', 4), { now: 2_000 })
  const noted = sentRequestFootprint()
  assert.equal(noted.sends - before.sends, 2)
  assert.ok(noted.bytes - before.bytes >= SEND_BYTES(3) + SEND_BYTES(4))
  // Both requests settled as failures when their turn ended: tracked counts and
  // byte accounting return to what they were, and the empty session entry goes away.
  settleSentRequests('sends-settle-a', 3_000)
  assert.deepEqual(sentRequestFootprint(), before)

  // A send strictly after the cut belongs to a step that is still open: it stays.
  noteSentRequest('sends-settle-b', request('p', 'm', 2), { now: 4_000 })
  noteSentRequest('sends-settle-b', request('p', 'm', 2), { now: 9_000 })
  settleSentRequests('sends-settle-b', 5_000)
  const partial = sentRequestFootprint()
  assert.equal(partial.sends - before.sends, 1)
  assert.equal(partial.bytes - before.bytes, SEND_BYTES(2))
  settleSentRequests('sends-settle-b', 10_000)
  assert.deepEqual(sentRequestFootprint(), before)

  // A settle without a finite time cannot tell what failed, so it drops nothing.
  noteSentRequest('sends-settle-c', request('p', 'm', 1), { now: 6_000 })
  settleSentRequests('sends-settle-c', undefined)
  assert.equal(sentRequestFootprint().sends - before.sends, 1)
  settleSentRequests('sends-settle-c', 6_000)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('releasing a session drops all its pending digests and leaves other sessions intact', () => {
  const before = sentRequestFootprint()
  noteSentRequest('sends-release', request('p', 'm', 5), { now: 1_000 })
  noteSentRequest('sends-release', request('p', 'm', 6), { now: 2_000 })
  noteSentRequest('sends-keep', request('p', 'm', 5), { now: 1_500 })
  releaseSentRequests('sends-release')
  const after = sentRequestFootprint()
  assert.equal(after.sends - before.sends, 1)
  assert.equal(after.bytes - before.bytes, SEND_BYTES(5))
  // Releasing again, or a session that never sent anything, is a no-op.
  releaseSentRequests('sends-release')
  releaseSentRequests('sends-never-noted')
  releaseSentRequests('')
  assert.deepEqual(sentRequestFootprint(), after)
  releaseSentRequests('sends-keep')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the session release and deletion hooks clear pending digests for that session only', (t) => {
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  noteSentRequest('sends-hook-archived', request('p', 'm', 2), { now: 1_000 })
  noteSentRequest('sends-hook-deleted', request('p', 'm', 2), { now: 1_000 })
  noteSentRequest('sends-hook-alive', request('p', 'm', 2), { now: 1_000 })
  assert.ok(releaseListeners.length >= 1, 'usage subscribes to the session release hook')
  for (const listener of releaseListeners) listener('sends-hook-archived', { reason: 'archived' })
  ctx.emit('session-manager/session-deleted', { sessionId: 'sends-hook-deleted' })
  const after = sentRequestFootprint()
  assert.equal(after.sends - before.sends, 1, 'only the live session keeps its send')
  assert.equal(after.bytes - before.bytes, SEND_BYTES(2))
  releaseSentRequests('sends-hook-alive')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the byte budget evicts the oldest pending send and drops oversized requests without throwing', () => {
  const before = sentRequestFootprint()
  const oneCost = SEND_BYTES(4)
  const maxBytes = oneCost * 2 + 1
  // Three sends that together overflow the budget: the oldest one leaves first.
  noteSentRequest('sends-budget-a', request('p', 'm', 4), { now: 1_000, maxBytes })
  noteSentRequest('sends-budget-b', request('p', 'm', 4), { now: 2_000, maxBytes })
  assert.equal(sentRequestFootprint().bytes - before.bytes, oneCost * 2)
  noteSentRequest('sends-budget-c', request('p', 'm', 4), { now: 3_000, maxBytes })
  const evicted = sentRequestFootprint()
  assert.equal(evicted.bytes - before.bytes, oneCost * 2, 'the tracked total stays within the budget')
  assert.equal(evicted.sends - before.sends, 2)
  // The evicted send was the oldest: settling the other two at their own times
  // reclaims everything, while settling the victim's session at its time finds nothing.
  settleSentRequests('sends-budget-a', 1_500)
  assert.equal(sentRequestFootprint().bytes - before.bytes, oneCost * 2)

  // A request whose digests alone exceed the budget is dropped cleanly instead of
  // stored: nothing is noted, nothing throws, and the accounting does not move.
  const resting = sentRequestFootprint()
  const messages = Array.from({ length: 200 }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `message ${index}` }] }))
  assert.doesNotThrow(() => noteSentRequest('sends-budget-big', { provider: 'p', model: 'm', messages }, { now: 4_000, maxBytes }))
  assert.deepEqual(sentRequestFootprint(), resting)

  // Inflation never happens silently: settling everything returns exactly to zero delta.
  settleSentRequests('sends-budget-b', 2_500)
  settleSentRequests('sends-budget-c', 3_500)
  settleSentRequests('sends-budget-big', 4_500)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the per-session send cap and repeated settles never drift the byte accounting negative', () => {
  const before = sentRequestFootprint()
  // 18 sends into a cap of 16: the two oldest are trimmed and their bytes subtracted.
  for (let index = 0; index < 18; index += 1) {
    noteSentRequest('sends-cap', request('p', 'm', 1), { now: 1_000 + index })
  }
  const capped = sentRequestFootprint()
  assert.equal(capped.sends - before.sends, 16)
  assert.equal(capped.bytes - before.bytes, 16 * SEND_BYTES(1))
  // Settling and releasing twice in a row cannot subtract anything twice.
  settleSentRequests('sends-cap', 1_010)
  settleSentRequests('sends-cap', 1_010)
  settleSentRequests('sends-cap', 2_000)
  releaseSentRequests('sends-cap')
  releaseSentRequests('sends-cap')
  assert.deepEqual(sentRequestFootprint(), before)
  assert.ok(sentRequestFootprint().bytes >= 0)
})

test('healthy steps keep their voting evidence while failed turns lose their digests through the real wiring', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const provider = 'sends-wired'
  // One Session whose requests really go through the last llm/stream listener and
  // whose events fire the real session/event listeners, in DSH's log order: the
  // answer before the step/end and turn/end that close its step.
  const events = []
  const session = { id: 'sends-wired-writer', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  const source = { provider, model: 'm' }
  const history = []
  // [minutes, inputTokens] for an answered step, or [minutes, 'fail'] for one that
  // sends its request and then ends without an answer.
  const run = (steps) => {
    for (const [minutes, inputTokens] of steps) {
      t.mock.timers.setTime(t0 + minutes * MIN)
      write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      if (inputTokens !== 'fail') {
        write('assistant/message', { message: { source }, usage: { inputTokens, cacheReadTokens: 0 } })
      }
      write('step/end')
      write('turn/end', { reason: { kind: inputTokens === 'fail' ? 'error' : 'completed' } })
    }
  }
  // Two clean unanswered-miss pairs teach the route its short retention, exactly as
  // the long-standing retention test drives it, now with the step/turn closers a
  // real log writes: the sweep must not eat the evidence those pairs need.
  run([[0, 100_000], [9, 100_400], [19.1, 100_800]])
  // A turn whose request never answers: its send is the pending-digest leak.
  run([[25, 'fail']])
  const footprint = sentRequestFootprint()
  assert.equal(footprint.sends - before.sends, 0, 'answered sends are consumed and the failed one is swept at step end')
  assert.equal(footprint.bytes - before.bytes, 0)
  // Another Session on the route reads the evidence the writer left: two expiries
  // after unchanged prefixes make the route cold 15 minutes past the warm floor.
  const reader = {
    id: 'sends-wired-reader',
    seq: 1,
    eventAt: seq => (seq === 0
      ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source }, usage: { inputTokens: 120_000 } } }
      : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), false, 'voting evidence survived the sweep intact')
})
