import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  isSessionPrefixWarm,
  noteSentRequest,
  observeCacheRetention,
  releaseSentRequests,
  sentRequestFootprint,
  settleSentRequests,
} from '../src/host/cache-prefix.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installUsage } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'

// Tracked byte costs, mirroring cache-prefix.js: one flat Uint8Array of packed
// 12-byte digests per send (position i covers the first i messages, so a request
// of `count` messages stores count + 1 digests), plus the fixed per-record,
// per-entry, and per-baseline overheads.
const SEND_BYTES = count => (count + 1) * 12 + 256
const ENTRY_BYTES = 256
const BASELINE_BYTES = 192

// Every test tracks byte accounting as a delta from the footprint before it ran:
// the module-level evidence is shared, so each test cleans up exactly what it noted.
const request = (provider, model, count) => ({
  provider,
  model,
  messages: Array.from({ length: count }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] })),
})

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
  assert.equal(noted.bytes - before.bytes, ENTRY_BYTES + SEND_BYTES(3) + SEND_BYTES(4))
  // Both requests settled as failures when their turn ended: tracked counts and
  // byte accounting return to what they were, and the empty session entry goes away.
  settleSentRequests('sends-settle-a', 3_000)
  assert.deepEqual(sentRequestFootprint(), before)

  // Settlement is causal, not wall-clock: a step closes only after its requests
  // settle, so every send still pending when the closer fires belongs to the
  // closed step — even one stamped AFTER the closer's time because the clock
  // stepped backwards. The future-stamped send leaves with the rest.
  noteSentRequest('sends-settle-b', request('p', 'm', 2), { now: 4_000 })
  noteSentRequest('sends-settle-b', request('p', 'm', 2), { now: 9_000 })
  settleSentRequests('sends-settle-b', 5_000)
  assert.deepEqual(sentRequestFootprint(), before)

  // Even a missing closer time cannot strand digests: the lifecycle of the closed
  // step, not the wall clock, decides what is reclaimed.
  noteSentRequest('sends-settle-c', request('p', 'm', 1), { now: 6_000 })
  settleSentRequests('sends-settle-c', undefined)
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
  assert.equal(after.bytes - before.bytes, ENTRY_BYTES + SEND_BYTES(5))
  // Releasing again, or a session that never sent anything, is a no-op.
  releaseSentRequests('sends-release')
  releaseSentRequests('sends-never-noted')
  releaseSentRequests('')
  assert.deepEqual(sentRequestFootprint(), after)
  releaseSentRequests('sends-keep')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the session release and deletion hooks drop everything for permanent removals', (t) => {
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
  assert.equal(after.bytes - before.bytes, ENTRY_BYTES + SEND_BYTES(2))
  releaseSentRequests('sends-hook-alive')
  assert.deepEqual(sentRequestFootprint(), before)
})

test('a recoverable unload clears only pending sends and keeps the answered baseline', (t) => {
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  const provider = 'sends-unload-hook'
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'request 0' }] }]
  // An answered send becomes the session's baseline; a later failed send stays pending.
  noteSentRequest('sends-unload-idle', { provider, model: 'm', messages }, { now: 1_000 })
  observeCacheRetention({
    id: 'sends-unload-idle',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: 1_500, data: { message: { source: { provider, model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } } } : undefined),
  })
  noteSentRequest('sends-unload-idle', { provider, model: 'm', messages: [...messages, { role: 'user', content: [{ type: 'text', text: 'request 1' }] }] }, { now: 2_000 })
  const pending = sentRequestFootprint()
  assert.equal(pending.sends - before.sends, 1, 'the unanswered send is still pending')
  // An idle unload disposes only the in-memory copy: the pending digest leaves,
  // but the tiny answered baseline stays for the reloaded Session's next answer.
  for (const listener of releaseListeners) listener('sends-unload-idle', { reason: 'idle-unload' })
  const unloaded = sentRequestFootprint()
  assert.equal(unloaded.sends - before.sends, 0)
  assert.equal(unloaded.bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES, 'baseline plus its entry is all that stays')
  // DSH's own disposal events behave the same: the log survives on disk, so the
  // baseline survives the in-memory teardown.
  noteSentRequest('sends-unload-dsh', { provider, model: 'm', messages }, { now: 3_000 })
  ctx.emit('session/disposed', { id: 'sends-unload-dsh' })
  assert.equal(sentRequestFootprint().sends - before.sends, 0)
  noteSentRequest('sends-unload-dsh', { provider, model: 'm', messages }, { now: 4_000 })
  ctx.emit('agent/disposed', { agent: { id: 'sends-unload-dsh' } })
  assert.equal(sentRequestFootprint().sends - before.sends, 0)
  // The same paths drop nothing of other sessions, and the baseline-only entry
  // leaves whole on a permanent deletion.
  ctx.emit('session-manager/session-deleted', { sessionId: 'sends-unload-idle' })
  ctx.emit('session-manager/session-deleted', { sessionId: 'sends-unload-dsh' })
  assert.deepEqual(sentRequestFootprint(), before)
})

test('the byte budget converts the oldest sends to tombstones and stays bounded', () => {
  const before = sentRequestFootprint()
  const oneCost = SEND_BYTES(4)
  // Fits the entry plus two tombstones and one real send, but not three real sends.
  const maxBytes = ENTRY_BYTES + 256 + 256 + oneCost
  noteSentRequest('sends-budget', request('p', 'm', 4), { now: 1_000, maxBytes })
  noteSentRequest('sends-budget', request('p', 'm', 4), { now: 2_000, maxBytes })
  assert.equal(sentRequestFootprint().bytes - before.bytes, ENTRY_BYTES + oneCost * 2)
  // The third send overflows the budget: the two oldest become tombstones in place
  // (fixed cost only, no digest bytes), keeping their causal positions.
  noteSentRequest('sends-budget', request('p', 'm', 4), { now: 3_000, maxBytes })
  const evicted = sentRequestFootprint()
  assert.ok(evicted.bytes - before.bytes <= maxBytes, 'the tracked total stays within the budget')
  assert.equal(evicted.bytes - before.bytes, ENTRY_BYTES + 256 * 2 + oneCost)
  assert.equal(evicted.sends - before.sends, 3)
  assert.equal(evicted.stones - before.stones, 2)
  // Everything settles exactly back to zero delta — tombstones included.
  settleSentRequests('sends-budget', 3_500)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('an over-budget request is never hashed and leaves only a tiny tombstone', () => {
  const before = sentRequestFootprint()
  // The digest cost of 200 messages alone (201 * 12 bytes) already exceeds this
  // budget, so the pre-check rejects the request before hashing a single message:
  // the byte accounting moves by exactly the fixed tombstone cost and not one
  // digest byte, and nothing throws.
  const messages = Array.from({ length: 200 }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `message ${index}` }] }))
  const maxBytes = 2_000
  assert.ok((messages.length + 1) * 12 + 256 > maxBytes, 'the digests alone would exceed the budget')
  assert.doesNotThrow(() => noteSentRequest('sends-budget-big', { provider: 'p', model: 'm', messages }, { now: 4_000, maxBytes }))
  const noted = sentRequestFootprint()
  assert.equal(noted.sends - before.sends, 1)
  assert.equal(noted.stones - before.stones, 1)
  assert.equal(noted.bytes - before.bytes, ENTRY_BYTES + 256, 'no digest bytes were ever allocated')
  settleSentRequests('sends-budget-big', 4_500)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('an over-budget retry after a failed shorter send cannot vote the route cold', () => {
  const MIN = 60_000
  const t0 = 1_700_000_000_000
  // One message chain every send shares, so each later request really does repeat
  // the previous request's prefix: without tombstones both misses would vote.
  const chain = count => Array.from({ length: count }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `request ${index}` }] }))
  const maxBytes = 300
  // A count-2 send fits this budget (292 bytes) while a count-3 one does not
  // (304 bytes): the retry's digests alone exceed it and are never hashed.
  assert.ok(SEND_BYTES(2) <= maxBytes && SEND_BYTES(3) > maxBytes)
  const run = (provider, budget) => {
    const id = `sends-obr-${provider}`
    const events = []
    const write = (type, minutes, data = {}) => {
      events.push({ type, time: t0 + Math.round(minutes * MIN), data })
    }
    const answer = (minutes, inputTokens) => write('assistant/message', minutes, { message: { source: { provider, model: 'm' } }, usage: { inputTokens, cacheReadTokens: 0 } })
    const step = minutes => {
      write('user/message', minutes)
      write('turn/start', minutes)
      write('step/start', minutes)
    }
    const close = minutes => {
      write('step/end', minutes)
      write('turn/end', minutes, { reason: { kind: 'completed' } })
    }
    // First answer: baseline of the pair chain.
    noteSentRequest(id, { provider, model: 'm', messages: chain(1) }, { now: t0, maxBytes: budget })
    answer(0.1, 100_000)
    close(0.2)
    // One step whose first (shorter) request failed silently and whose over-budget
    // retry answered with a miss: the log shows no chain-breaking event, so the
    // send evidence alone decides whether this miss may vote.
    step(9)
    noteSentRequest(id, { provider, model: 'm', messages: chain(2) }, { now: t0 + 9 * MIN + 1_000, maxBytes: budget })
    noteSentRequest(id, { provider, model: 'm', messages: chain(3) }, { now: t0 + 9 * MIN + 3_000, maxBytes: budget })
    answer(9.1, 100_400)
    close(9.2)
    // A second clean miss: with the baseline destroyed by the tombstone it must
    // not vote either, even though its request really repeats the prefix.
    step(19.1)
    noteSentRequest(id, { provider, model: 'm', messages: chain(4) }, { now: t0 + 19.1 * MIN + 1_000, maxBytes: budget })
    answer(19.2, 100_800)
    close(19.3)
    observeCacheRetention({ id, seq: events.length, eventAt: seq => events[seq] && { seq, ...events[seq] } })
  }
  // Control: everything fits the budget, so both misses prove the prefix was
  // unchanged and two expiries teach the route its short retention.
  run('sends-obr-control', 100_000)
  const controlReader = {
    id: 'sends-obr-control-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source: { provider: 'sends-obr-control', model: 'm' } }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(controlReader, { now: t0 + 45 * MIN }), false, 'control: two unchanged misses vote the route cold')
  // Tombstoned: the retry's answer matches the tombstone, never the failed shorter
  // send — no baseline, no unchanged proof, no expiry vote, and the route stays warm.
  run('sends-obr-tombstoned', maxBytes)
  const reader = {
    id: 'sends-obr-tombstoned-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source: { provider: 'sends-obr-tombstoned', model: 'm' } }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), true, 'a miss whose request is unknown never votes cold')
  releaseSentRequests('sends-obr-sends-obr-control')
  releaseSentRequests('sends-obr-sends-obr-tombstoned')
})

test('the per-session send cap and repeated settles never drift the byte accounting negative', () => {
  const before = sentRequestFootprint()
  // 18 sends into a cap of 16: the two oldest are trimmed and their bytes subtracted.
  for (let index = 0; index < 18; index += 1) {
    noteSentRequest('sends-cap', request('p', 'm', 1), { now: 1_000 + index })
  }
  const capped = sentRequestFootprint()
  assert.equal(capped.sends - before.sends, 16)
  assert.equal(capped.bytes - before.bytes, ENTRY_BYTES + 16 * SEND_BYTES(1))
  // Settling and releasing twice in a row cannot subtract anything twice.
  settleSentRequests('sends-cap', 1_010)
  settleSentRequests('sends-cap', 1_010)
  settleSentRequests('sends-cap', 2_000)
  releaseSentRequests('sends-cap')
  releaseSentRequests('sends-cap')
  assert.deepEqual(sentRequestFootprint(), before)
  assert.ok(sentRequestFootprint().bytes >= 0)
})

test('clock rollback cannot strand sends: step and turn closers settle causally', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const events = []
  const session = { id: 'sends-rollback', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  // A request goes out at minute 10, then the clock steps back to minute 5 before
  // the step closes: stamped in the future relative to the closer, a time-based
  // sweep would strand it; the causal sweep reclaims it with the closed step.
  t.mock.timers.setTime(t0 + 10 * MIN)
  write('step/start')
  sent({ provider: 'p', model: 'm', sessionId: session.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'request 0' }] }] }, () => (async function* () {})())
  t.mock.timers.setTime(t0 + 5 * MIN)
  write('step/end')
  write('turn/end', { reason: { kind: 'error' } })
  assert.deepEqual(sentRequestFootprint(), before, 'the future-stamped send settled with its step')
  // An answer stamped BEFORE its send (the clock stepped back between them) simply
  // yields no evidence: nothing is consumed, nothing throws, and the send still
  // settles when the step closes.
  t.mock.timers.setTime(t0 + 20 * MIN)
  write('step/start')
  sent({ provider: 'p', model: 'm', sessionId: session.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'request 1' }] }] }, () => (async function* () {})())
  t.mock.timers.setTime(t0 + 15 * MIN)
  write('assistant/message', { message: { source: { provider: 'p', model: 'm' } }, usage: { inputTokens: 100_000, cacheReadTokens: 0 } })
  assert.equal(sentRequestFootprint().sends - before.sends, 1, 'the rolled-back answer consumed nothing')
  write('step/end')
  write('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(sentRequestFootprint(), before)
})

test('an idle unload mid-evidence keeps the baseline so expiry votes still fire after a reload', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx, releaseListeners } = wiredHarness(t)
  const before = sentRequestFootprint()
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const provider = 'sends-unload-route'
  const events = []
  const session = { id: 'sends-unload-writer', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  const source = { provider, model: 'm' }
  const history = []
  // [minutes, inputTokens] for an answered step, or [minutes, 'orphan'] for a bare
  // request outside any step that never answers.
  const run = (steps) => {
    for (const [minutes, inputTokens] of steps) {
      if (inputTokens === 'orphan') {
        t.mock.timers.setTime(t0 + minutes * MIN)
        history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
        sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
        continue
      }
      t.mock.timers.setTime(t0 + minutes * MIN)
      write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      write('assistant/message', { message: { source }, usage: { inputTokens, cacheReadTokens: 0 } })
      write('step/end')
      write('turn/end', { reason: { kind: 'completed' } })
    }
  }
  run([[0, 100_000]])
  // A stray unanswered send sits pending when the Session goes idle and the pool
  // disposes its in-memory copy: the pending digest leaves, the baseline stays.
  run([[5, 'orphan']])
  assert.equal(sentRequestFootprint().sends - before.sends, 1)
  for (const listener of releaseListeners) listener(session.id, { reason: 'idle-unload' })
  assert.equal(sentRequestFootprint().sends - before.sends, 0, 'the orphaned send is gone')
  assert.equal(sentRequestFootprint().bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES, 'only the baseline remains')
  // The reloaded Session answers again past the warm floor; both misses vote
  // because the first request after the reload still matches the kept baseline.
  run([[9, 100_400], [19.1, 100_800]])
  const reader = {
    id: 'sends-unload-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), false, 'both expiry votes fired across the idle unload')
  releaseSentRequests(session.id)
  assert.deepEqual(sentRequestFootprint(), before)
})

test('a permanent release drops the baseline too, so a reloaded session cannot vote on stale evidence', (t) => {
  const MIN = 60_000
  const t0 = Date.now() - 60 * MIN
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const { ctx, releaseListeners } = wiredHarness(t)
  const sent = ctx.listeners.get('llm/stream').at(-1)
  const written = ctx.listeners.get('session/event') ?? []
  const provider = 'sends-release-route'
  const events = []
  const session = { id: 'sends-release-writer', get seq() { return events.length }, eventAt: seq => events[seq] }
  const write = (type, data = {}) => {
    events.push({ seq: events.length, type, time: Date.now(), data })
    for (const listener of written) listener(session, events.at(-1))
  }
  const source = { provider, model: 'm' }
  const history = []
  const run = (steps) => {
    for (const [minutes, inputTokens] of steps) {
      t.mock.timers.setTime(t0 + minutes * MIN)
      write('step/start')
      history.push({ role: 'user', content: [{ type: 'text', text: `request ${history.length}` }] })
      sent({ provider, model: 'm', sessionId: session.id, messages: [...history] }, () => (async function* () {})())
      t.mock.timers.setTime(t0 + minutes * MIN + 6_000)
      write('assistant/message', { message: { source }, usage: { inputTokens, cacheReadTokens: 0 } })
      write('step/end')
      write('turn/end', { reason: { kind: 'completed' } })
    }
  }
  run([[0, 100_000]])
  for (const listener of releaseListeners) listener(session.id, { reason: 'archived' })
  // The first miss after the release cannot vote — its baseline is gone — so at
  // most one expiry ever lands on the route, and one is never enough for cold.
  run([[9, 100_400], [19.1, 100_800]])
  const reader = {
    id: 'sends-release-reader',
    seq: 1,
    eventAt: seq => (seq === 0 ? { seq, type: 'assistant/message', time: t0 + 30 * MIN, data: { message: { source }, usage: { inputTokens: 120_000 } } } : undefined),
  }
  assert.equal(isSessionPrefixWarm(reader, { now: t0 + 45 * MIN }), true, 'one vote short of cold: the stale baseline did not vote')
  releaseSentRequests(session.id)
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
  // The digests are all reclaimed; what stays is only the tiny answered baseline
  // (plus its entry) that the next request of this Session will be compared against.
  assert.equal(footprint.bytes - before.bytes, ENTRY_BYTES + BASELINE_BYTES)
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
  releaseSentRequests(session.id)
  assert.deepEqual(sentRequestFootprint(), before)
})
