import assert from 'node:assert/strict'
import { format } from 'node:util'
import { test } from 'node:test'
import { install } from '../src/host/provider-gate.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const signal = () => new AbortController().signal

// Minimal host double for the gate listener itself: no session log / models / llm
// retry runtime is involved, so this exercises acquire/drain/idle-lease directly.
function createGate({ config = {}, chatOwners = new Map() } = {}) {
  const warnings = []
  let handler
  const ctx = {
    on(name, listener) {
      if (name === 'llm/stream') handler = listener
      return () => {}
    },
    effect: () => {},
    get: () => undefined,
  }
  const rt = {
    ctx,
    config: { providerGateRecoveryMs: 60_000, ...config },
    chatOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    isLocalAgentRoute: () => false,
    warn: (...args) => warnings.push(format(...args)),
  }
  install(rt)
  return {
    rt,
    warnings,
    stream: (options, next) => handler({ provider: 'relay', sessionId: 's', signal: signal(), ...options }, next),
  }
}

const collect = async (iterator) => {
  const chunks = []
  for await (const chunk of iterator) chunks.push(chunk)
  return chunks
}

const stopStream = (text = 'ok') => (async function* () {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

// Two overlapping streams fail with TIMEOUT, the concrete congestion path that tightens
// the provider window to 1 (the state from #4827).
async function tightenToLimitOne(stream) {
  const both = Promise.withResolvers()
  let seen = 0
  const timedOut = () => (async function* () {
    seen += 1
    if (seen === 2) both.resolve()
    await both.promise
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'overload' } } }
  })()
  await Promise.all([
    collect(stream({ sessionId: 'congest-1' }, timedOut)),
    collect(stream({ sessionId: 'congest-2' }, timedOut)),
  ])
  await both.promise
}

test('a hung stream is reclaimed after the idle lease: WARN, slot release, queued healthy probe succeeds, no double-release', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 60 } })
  await tightenToLimitOne(stream)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)
  warnings.length = 0

  const entered = Promise.withResolvers()
  const lateNext = Promise.withResolvers()
  let returns = 0
  const hung = stream({ sessionId: 'hung' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        next() {
          entered.resolve()
          return lateNext.promise
        },
        return() {
          returns += 1
          return Promise.resolve({ done: true })
        },
      }
    },
  }))
  const hungNext = hung.next()
  await entered.promise
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  const healthyStarted = Promise.withResolvers()
  let healthyGate = Promise.withResolvers()
  let healthyRuns = 0
  const healthy = stream({ sessionId: 'healthy' }, async function* () {
    healthyRuns += 1
    healthyStarted.resolve()
    await healthyGate.promise
    yield { type: 'text-delta', index: 0, text: 'healthy' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const healthyCollected = collect(healthy)
  await sleep(10)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)
  assert.equal(rt.providerGateSnapshot().relay.queued, 1)
  assert.equal(healthyRuns, 0, 'the healthy request waits behind the hung slot')

  const timeoutResult = await Promise.race([
    hungNext,
    sleep(500).then(() => { throw new Error('hung stream was not reclaimed within the idle lease') }),
  ])
  const timeoutChunk = timeoutResult.value
  assert.equal(timeoutChunk.type, 'finish')
  assert.equal(timeoutChunk.reason?.kind, 'error')
  assert.equal(timeoutChunk.reason?.failure?.code, 'TIMEOUT')
  assert.match(timeoutChunk.reason?.failure?.message ?? '', /idle timeout/i)
  assert.equal(returns, 1, 'the timed-out iterator is abandoned through non-blocking return()')
  assert.ok(warnings.some(line => /provider relay stream was idle for 60ms without chunks; reclaiming its concurrency slot/.test(line)), warnings.join(' | '))

  await healthyStarted.promise
  assert.equal(healthyRuns, 1, 'the queued healthy request becomes the natural half-open probe')
  assert.equal(rt.providerGateSnapshot().relay.queued, 0)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  // The transport resolves late after the lease was reclaimed: its old next() result
  // must not release the healthy probe's slot or subtract inFlight a second time.
  lateNext.resolve({ done: true })
  await sleep(10)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1, 'late completion must not double-release')

  const end = await hung.next()
  assert.equal(end.done, true, 'the timed-out generator exits cleanly after yielding its timeout chunk')
  await sleep(5)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  healthyGate.resolve()
  const chunks = await healthyCollected
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
  assert.equal(rt.providerGateSnapshot().relay.queued, 0)
})

test('chunks reset the idle lease: a slow but active stream is not reclaimed', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 400 } })
  const started = Date.now()
  const streamed = stream({ sessionId: 'slow' }, async function* () {
    for (let i = 0; i < 6; i += 1) {
      await sleep(80)
      yield { type: 'text-delta', index: 0, text: `chunk-${i}` }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const chunks = await collect(streamed)
  assert.ok(Date.now() - started > 400, 'this stream lives longer than one idle interval')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').length, 6)
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
  assert.equal(warnings.filter(line => /stream was idle/.test(line)).length, 0)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
})

test('a stream abandoned between chunks (consumer stopped pulling) also loses its idle lease', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
  let returns = 0
  let produced = 0
  const abandoned = stream({ sessionId: 'abandoned' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          produced += 1
          if (produced === 1) return { done: false, value: { type: 'text-delta', index: 0, text: 'first' } }
          return new Promise(() => {})
        },
        return() {
          returns += 1
          return Promise.resolve({ done: true })
        },
      }
    },
  }))
  const first = await abandoned.next()
  assert.equal(first.value?.type, 'text-delta')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  await sleep(80)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'the lease is released even with no consumer calling next()')
  assert.equal(returns, 1)
  assert.ok(warnings.some(line => /provider relay stream was idle for 40ms/.test(line)))

  const timeoutChunk = await abandoned.next()
  assert.equal(timeoutChunk.value?.reason?.failure?.code, 'TIMEOUT')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
  assert.equal((await abandoned.next()).done, true)
})

test('after the idle eviction, healthy probes grow the AIMD window back from 1', async () => {
  const { rt, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40, providerGateRecoveryMs: 60_000 } })
  await tightenToLimitOne(stream)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)

  const hung = stream({ sessionId: 'hung-recovery' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => {}),
        return: () => Promise.resolve({ done: true }),
      }
    },
  }))
  const hungNext = hung.next()
  const timeout = await Promise.race([
    hungNext,
    sleep(500).then(() => { throw new Error('hung stream was not reclaimed') }),
  ])
  assert.equal(timeout.value?.reason?.failure?.code, 'TIMEOUT')
  await hung.next()
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)

  await collect(stream({ sessionId: 'probe-1' }, () => stopStream('one')))
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 1)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1, 'one success is not enough for the next AIMD step')
  await collect(stream({ sessionId: 'probe-2' }, () => stopStream('two')))
  assert.equal(rt.providerGateSnapshot().relay.limit, 2, 'healthy probes increase the window after the dead stream is gone')
})

test('a stream that already yielded finish is not given a second TIMEOUT finish if its consumer stops before done', async () => {
  const { rt, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
  const finished = stream({ sessionId: 'finished' }, () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  const first = await finished.next()
  assert.equal(first.value?.reason?.kind, 'stop')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  await sleep(80)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'the idle lease still releases a finished-but-unconsumed stream')
  const end = await finished.next()
  assert.equal(end.done, true, 'no duplicate TIMEOUT finish chunk after a real finish')
})
