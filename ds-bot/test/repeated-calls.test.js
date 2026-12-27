import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { callOf, installRepeatedCallRows } from '../src/client/repeated-calls.js'

// DSH's own sources, so the rows here are the ones its page has.
const bundle = await build({
  stdin: {
    contents: `
      export { ConversationEventRegistry } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/event-registry.ts'
      export { ConversationNodeAssembler } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembler.ts'
      export { registerToolConversationNode } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/tool.ts'
      export { chatViewDefinition } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['@deepseek-ai/cordis'],
  // Its store is not among the packages npm has; the rows need only what is here.
  plugins: [{
    name: 'dsh-store',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({ path: 'store', namespace: 'dsh-store' }))
      bundler.onLoad({ filter: /.*/, namespace: 'dsh-store' }, () => ({
        contents: `
          export const notifySubscribers = (listeners) => { for (const run of [...listeners]) run() }
          export const createSnapshotStore = (value) => ({ getSnapshot: () => value, subscribe: () => () => {}, set: (next) => { value = next } })
        `,
        loader: 'js',
      }))
    },
  }],
})
const code = bundle.outputFiles[0].text.replaceAll('"@deepseek-ai/cordis"', JSON.stringify(import.meta.resolve('@deepseek-ai/cordis')))
const { ConversationEventRegistry, ConversationNodeAssembler, registerToolConversationNode, chatViewDefinition } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

// A chat page: DSH's tool rows, with DS Bot's beside them unless told otherwise.
function page({ withDsBot = true } = {}) {
  const ctx = new Context()
  const events = new ConversationEventRegistry(ctx)
  ctx.uiConversation = { events }
  registerToolConversationNode(ctx)
  const remove = withDsBot ? installRepeatedCallRows({ events }) : () => {}
  const assembler = new ConversationNodeAssembler(events, { entries: () => [chatViewDefinition] })
  assembler.replaceWindow([], false)
  assembler.activateTarget('chat')
  const nodes = () => {
    assembler.flush()
    const { order, nodes: all } = assembler.snapshot('chat')
    return order.map(key => all.get(key))
  }
  const valueOf = (call) => {
    const raw = call.kind === 'tool-result' ? call.call?.argsRaw : call.argsRaw
    return raw === undefined ? call.args.text('label') ?? call.name : JSON.parse(raw).value ?? call.name
  }
  // Where a row stands and what the call it is drawn from says.
  const rows = () => nodes().map(node => `${node.location.turn?.turn}.${node.location.step?.step}=${valueOf(callOf(node))}`)
  return { assembler, events, nodes, rows, remove, add: (...list) => { for (const entry of list.flat()) { assembler.append(entry); assembler.flush() } } }
}

// The events of a Session, in the shape DSH writes them to its log.
function session() {
  let seq = 0
  const event = (type, data, more) => ({ type: 'event', event: { type, seq: ++seq, time: 1_000 + seq * 10, data, ...more } })
  return {
    turnStart: turn => event('turn/start', { turn }),
    turnEnd: (turn, kind = 'completed') => event('turn/end', { turn, reason: { kind } }),
    stepStart: (turn, step) => event('step/start', { turn, step }),
    stepEnd: (turn, step) => event('step/end', { turn, step }),
    call: (turn, step, callId, value, name = 'show_view') => event('tool/call', { turn, step, callId, name, arguments: JSON.stringify({ value }) }),
    result: (turn, step, callId) => event('tool/result', {
      turn, step, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: 'ok' }], isError: false, id: `m${seq}` },
    }, { surfaceOp: 'append' }),
    script: (type, data) => event(type, data),
    delta: (turn, step, id, argumentsDelta, attemptId = 'a1') => ({ type: 'transient', event: { type: 'assistant/live-chunk', seq: ++seq, time: 1_000 + seq * 10, data: { attemptId, turn, step, chunk: { type: 'tool-call-delta', id, name: 'show_view', argumentsDelta } } } }),
    // One step after another, each with one call.
    steps(turn, calls, from = 1) {
      return calls.flatMap(([callId, value], at) => {
        const step = from + at
        return [this.stepStart(turn, step), this.call(turn, step, callId, value), this.result(turn, step, callId), this.stepEnd(turn, step)]
      })
    },
    turn(turn, calls) { return [this.turnStart(turn), ...this.steps(turn, calls), this.turnEnd(turn)] },
  }
}

test('DSH has one row for all calls with one id, where the first ran and with what the last said', () => {
  const s = session()
  const chat = page({ withDsBot: false })
  chat.add(s.turn(1, [['call_0', 11], ['call_0', 12]]), s.turn(2, [['call_0', 21]]))
  assert.deepEqual(chat.rows(), ['1.1=21'])
})

test('each call of a reused id has a row where it ran, as it runs and after a reload', () => {
  const s = session()
  const log = [...s.turn(1, [['call_0', 11], ['call_0', 12], ['call_0', 13], ['call_0', 14]]), ...s.turn(2, [['call_0', 21], ['call_1', 5], ['call_0', 22]])]
  const chat = page()
  const seen = []
  for (const entry of log) {
    chat.add(entry)
    if (entry.event.type === 'tool/result') seen.push(chat.rows().join(' '))
  }
  const all = ['1.1=11', '1.2=12', '1.3=13', '1.4=14', '2.1=21', '2.2=5', '2.3=22']
  assert.deepEqual(seen, all.map((_, at) => all.slice(0, at + 1).join(' ')))
  const keys = chat.nodes().map(node => node.key)
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(chat.nodes().every(node => node.kind === 'tool-call'), 'the same renderer draws them')

  const reloaded = page()
  reloaded.assembler.replaceWindow(log, false)
  assert.deepEqual(reloaded.rows(), all)
  assert.deepEqual(reloaded.nodes().map(node => node.key), keys)
})

test('the first row keeps its call while the next one with its id is written, runs, and ends', () => {
  const s = session()
  const chat = page()
  chat.add(s.turnStart(1), s.steps(1, [['call_0', 11]]), s.stepStart(1, 2))
  const [first] = chat.nodes()
  const call = callOf(first)
  const same = () => {
    const now = callOf(chat.nodes()[0])
    assert.equal(now.time, call.time)
    assert.equal(now.callTime, call.callTime)
    assert.equal(now.isError, false)
  }
  const deltas = [s.delta(1, 2, 'call_0', '{"label":"dra'), s.delta(1, 2, 'call_0', 'ft"')]
  chat.add(deltas)
  same()
  assert.deepEqual(chat.rows(), ['1.1=11', '1.2=draft'], 'the next one shows while it is written')
  chat.assembler.settleAssistant('a1')
  assert.deepEqual(chat.rows(), ['1.1=11'], 'what was only being written goes with its attempt')
  chat.add(s.call(1, 2, 'call_0', 12))
  same()
  assert.deepEqual(chat.rows(), ['1.1=11', '1.2=12'])
  assert.equal(callOf(chat.nodes()[1]).phase, 'start', 'a running call is not taken for a stopped one')
  chat.add(s.result(1, 2, 'call_0'))
  same()
  assert.equal(callOf(chat.nodes()[1]).kind, 'tool-result')
})

test('a call that was stopped stays stopped after its id is used again', () => {
  const s = session()
  const chat = page()
  chat.add(s.turnStart(1), s.stepStart(1, 1), s.call(1, 1, 'call_0', 11), s.stepEnd(1, 1), s.turnEnd(1, 'aborted'), s.turn(2, [['call_0', 21]]))
  assert.deepEqual(chat.rows(), ['1.1=11', '2.1=21'])
  assert.deepEqual(chat.nodes().map(node => callOf(node).error?.code), ['interrupted', undefined])
})

test('an older page takes the first row of an id to where it was first used', () => {
  const s = session()
  const older = s.turn(1, [['call_0', 11], ['call_0', 12]])
  const newer = s.turn(2, [['call_0', 21], ['call_0', 22]])
  const chat = page()
  chat.assembler.replaceWindow(newer, true)
  assert.deepEqual(chat.rows(), ['2.1=21', '2.2=22'])
  chat.assembler.prepend(older, false)
  assert.deepEqual(chat.rows(), ['1.1=11', '1.2=12', '2.1=21', '2.2=22'])
})

test('an id that was only being written when its attempt was dropped does not count as used', () => {
  const s = session()
  const chat = page()
  chat.add(s.turnStart(1), s.stepStart(1, 1), s.delta(1, 1, 'call_0', '{"label":"draft"'))
  chat.assembler.settleAssistant('a1')
  chat.add(s.call(1, 1, 'call_1', 1), s.result(1, 1, 'call_1'), s.stepEnd(1, 1), s.steps(1, [['call_0', 2], ['call_0', 3], ['call_1', 4]], 2))
  assert.deepEqual(chat.rows().slice().sort(), ['1.1=1', '1.2=2', '1.3=3', '1.4=4'])
})

test('a page may start between a call and its result', () => {
  const s = session()
  const older = [s.turnStart(1), s.stepStart(1, 1), s.call(1, 1, 'a', 1)]
  const newer = [s.result(1, 1, 'a'), s.call(1, 1, 'b', 2), s.result(1, 1, 'b'), s.stepEnd(1, 1), ...s.steps(1, [['b', 3]], 2)]
  const chat = page()
  chat.assembler.replaceWindow(newer.slice(0, 1), true)
  chat.add(newer.slice(1))
  chat.assembler.prepend(older, false)
  assert.deepEqual(chat.rows(), ['1.1=1', '1.1=2', '1.2=3'])
})

test('calls with ids of their own are left to DSH, several in a step too', () => {
  const s = session()
  const log = [s.turnStart(1), s.stepStart(1, 1), s.call(1, 1, 'a', 1), s.call(1, 1, 'b', 2), s.result(1, 1, 'b'), s.result(1, 1, 'a'), s.stepEnd(1, 1), ...s.steps(1, [['c', 3]], 2), s.turnEnd(1)]
  const [plain, chat] = [page({ withDsBot: false }), page()]
  plain.add(log)
  chat.add(log)
  assert.deepEqual(chat.nodes().map(node => node.key), plain.nodes().map(node => node.key))
  assert.ok(chat.nodes().every(node => callOf(node) === node.data.root))
})

test('what a script called stays with the row DSH has for it', () => {
  const s = session()
  const chat = page()
  const sub = { rootCallId: 'call_0', parentCallId: 'call_0', subCallId: 'call_0:1', name: 'show_view', arguments: { value: 7 } }
  chat.add(
    s.turnStart(1), s.stepStart(1, 1), s.call(1, 1, 'call_0', 'script', 'run_code'),
    s.script('tool/ptc-dispatch-start', sub), s.script('tool/ptc-dispatch', { ...sub, content: [], isError: false }),
    s.result(1, 1, 'call_0'), s.stepEnd(1, 1), s.steps(1, [['call_0', 12]], 2), s.turnEnd(1),
  )
  assert.deepEqual(chat.rows(), ['1.1=script', '1.2=12'])
  assert.deepEqual(chat.nodes().map(node => callOf(node).subCalls.map(call => call.callId)), [['call_0:1'], []])
})

test('without DS Bot\'s cells, or on a DSH without these events, DSH\'s rows stay as they are', () => {
  const s = session()
  const chat = page()
  const log = s.turn(1, [['call_0', 11], ['call_0', 12]])
  chat.remove()
  chat.assembler.rebuildRegistry()
  chat.add(log)
  assert.deepEqual(chat.rows(), ['1.1=12'])
  assert.doesNotThrow(() => installRepeatedCallRows(undefined)())
  assert.doesNotThrow(() => installRepeatedCallRows({ events: {} })())
  const root = { callId: 'x', kind: 'tool-result' }
  assert.equal(callOf({ data: { root } }), root)
  assert.equal(callOf({}), null)
})
