import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/xai-plan-settings.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, external: ['react'],
})
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'object' && node !== null ? textOf(node.props?.children) : node == null ? '' : String(node)
const buttons = node => Array.isArray(node) ? node.flatMap(buttons) : node && typeof node === 'object' ? [...(node.type === 'button' ? [node] : []), ...buttons(node.props?.children)] : []
const inputs = node => Array.isArray(node) ? node.flatMap(inputs) : node && typeof node === 'object' ? [...(node.type === 'input' ? [node] : []), ...inputs(node.props?.children)] : []

function bench(overrides = {}) {
  const cells = [], effects = [], timers = new Map()
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = initial
      return [cells[index], value => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
    },
    useRef(initial) { const index = cursor++; return cells[index] ??= { current: initial } },
    useEffect(effect) { const index = cursor++; if (!(index in cells)) { cells[index] = true; effects.push(effect()) } },
  }
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, require: () => react,
    setTimeout(fn) { const id = Symbol(); timers.set(id, fn); return id },
    clearTimeout: id => timers.delete(id),
  })
  const calls = []
  const actions = {
    xaiPlan: async () => ({ state: 'signed-out' }),
    xaiPlanSignIn: async () => ({ state: 'signing-in', pending: { kind: 'device', userCode: 'ABCD-1234', verificationUri: 'https://auth.x.ai/device' } }),
    xaiPlanCode: async () => ({ state: 'connected' }),
    xaiPlanSignOut: async () => ({ state: 'signed-out', remoteRevocationConfirmed: false }),
    xaiPlanCancel: async () => ({ state: 'signed-out' }),
    xaiPlanModels: async () => [],
    providers: async () => { calls.push('providers'); return { providers: [] } },
    refreshModels: () => calls.push('models'),
    ...overrides,
  }
  const render = () => {
    cursor = 0
    const node = module.exports.XaiPlanSettings({ actions, apply: promise => promise, provider: { models: [] } })
    return module.exports.XaiPlanControls(node.props)
  }
  const renderControls = (props) => {
    cursor = 0
    return module.exports.XaiPlanControls(props)
  }
  return {
    render, calls, timers,
    controls: renderControls,
    cleanup: () => effects.forEach(cleanup => cleanup?.()),
    click: label => buttons(render()).find(node => textOf(node) === label)?.props.onClick(),
  }
}

test('all xAI plan states render exact controls without exposing credentials', () => {
  const cases = [
    [{ state: 'signed-out' }, ['Sign in with xAI', 'Browser sign-in']],
    [{ state: 'signing-in', pending: { kind: 'device', userCode: 'WXYZ-9876', verificationUri: 'https://auth.x.ai/device' } }, ['Copy', 'Open again', 'Cancel']],
    [{ state: 'signing-in', pending: { kind: 'browser', url: 'https://auth.x.ai/oauth2/authorize' } }, ['Did not come back here?', 'Open again', 'Cancel']],
    [{ state: 'connected', account: { name: 'Ada', email: 'ada@xai.example' } }, ['Refresh models', 'Sign out']],
    [{ state: 'needs-sign-in', account: { email: 'ada@xai.example' } }, ['Sign in with xAI', 'Browser sign-in', 'Sign out']],
    [{ state: 'temporarily-unavailable', error: 'HTTP 403 tier limit' }, ['Retry', 'Sign out']],
  ]
  for (const [status, labels] of cases) {
    const b = bench()
    const tree = b.controls({ status, operate: () => {} })
    assert.deepEqual(buttons(tree).map(textOf), labels)
    assert.doesNotMatch(textOf(tree), /API key|token|relay/i)
    if (status.pending?.userCode) assert.match(textOf(tree), /WXYZ-9876/)
    if (status.error) assert.match(textOf(tree), /HTTP 403 tier limit/)
  }
})

test('browser sign-in manual fallback reveals paste input and submits callback code', () => {
  const b = bench()
  const sent = []
  const status = { state: 'signing-in', pending: { kind: 'browser', url: 'https://auth.x.ai/oauth2/authorize' } }
  const first = b.controls({ status, operate: (...args) => sent.push(args) })
  buttons(first).find(node => textOf(node) === 'Did not come back here?').props.onClick()
  const second = b.controls({ status, operate: (...args) => sent.push(args) })
  inputs(second)[0].props.onChange({ target: { value: 'http://127.0.0.1:56121/callback?code=abc&state=st' } })
  const third = b.controls({ status, operate: (...args) => sent.push(args) })
  buttons(third).find(node => textOf(node) === 'Finish sign-in').props.onClick()
  assert.deepEqual(structuredClone(sent), [['code', { input: 'http://127.0.0.1:56121/callback?code=abc&state=st' }]])
})

test('polling transition into connected automatically refreshes providers and models, and stops on unmount', async () => {
  let step = 0
  const b = bench({
    xaiPlan: async () => (++step === 1
      ? { state: 'signing-in', pending: { kind: 'device', userCode: 'CODE-1', verificationUri: 'https://auth.x.ai/device' } }
      : { state: 'connected', account: { email: 'ada@xai.example' } }),
  })
  b.render()
  await settle()
  assert.deepEqual(b.calls, [])
  const poll = [...b.timers.values()][0]
  b.timers.clear()
  await poll()
  assert.deepEqual(b.calls, ['providers', 'models'])
  assert.match(textOf(b.render()), /ada@xai\.example/)
  b.cleanup()
  assert.equal(b.timers.size, 0)
})

test('cancel supersedes a pending sign-in and sign-out surfaces unconfirmed remote revocation', async () => {
  const signing = deferred()
  let reads = 0
  const b = bench({
    xaiPlan: async () => ({ state: ++reads <= 2 ? 'signed-out' : 'connected' }),
    xaiPlanSignIn: () => signing.promise,
  })
  b.render()
  await settle()
  const start = b.click('Sign in with xAI')
  await b.click('Cancel')
  signing.resolve({ state: 'connected' })
  await start
  assert.match(textOf(b.render()), /Sign in to use your xAI plan/)

  const b2 = bench({
    xaiPlan: async () => ({ state: 'connected' }),
    xaiPlanSignOut: async () => ({ state: 'signed-out', remoteRevocationConfirmed: false }),
  })
  b2.render()
  await settle()
  await b2.click('Sign out')
  assert.match(textOf(b2.render()), /remote revocation was not confirmed/)
  assert.deepEqual(b2.calls, ['providers', 'models'])
  b.cleanup()
  b2.cleanup()
})
