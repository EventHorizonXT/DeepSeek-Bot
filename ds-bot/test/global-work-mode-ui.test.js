import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { WorkerRoutingSection } from './src/client/worker-settings.js'",
      "export { settingControls } from './src/client/settings-intent-model.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const slots = []
let idx = 0
let concrete = null
let props = {}

const expand = (node) => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

const rerender = () => {
  idx = 0
  concrete = expand(mod.exports.WorkerRoutingSection(props))
}

const react = {
  createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
  Fragment: 'fragment',
  useCallback: fn => fn,
  useMemo: make => make(),
  useEffect() {},
  useLayoutEffect() {},
  useId: () => ':r0:',
  useState: (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (value) => {
      slots[i] = typeof value === 'function' ? value(slots[i]) : value
      rerender()
    }]
  },
  useRef: (current) => {
    const i = idx++
    if (!(i in slots)) slots[i] = { current }
    return slots[i]
  },
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
  document: { documentElement: { style: {} } },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
})

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}

const collect = (match, root = concrete) => {
  const out = []
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(root)
  return out
}

const button = text => collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
const render = (nextProps) => {
  slots.length = 0
  props = {
    roster: { models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }], bots: [], prefs: {} },
    actions: { setPrefs: async () => ({}), setAllWorkMode: async () => ({ switched: [], skipped: [], unchanged: 0 }) },
    run: task => Promise.resolve(task).then(() => true, () => false),
    readOnly: false,
    ...nextProps,
  }
  rerender()
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('WorkerRoutingSection saves defaultWorkMode immediately when no existing model Bots differ (ignoring local-agent Bots)', async () => {
  const savedPrefs = []
  const bulkCalls = []
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'local1', name: 'Claude', model: 'local-claude-cli/default', engine: 'local-claude-cli' }],
      prefs: {},
    },
    actions: {
      setPrefs: async patch => { savedPrefs.push(JSON.parse(JSON.stringify(patch))); return patch },
      setAllWorkMode: async (mode, opts) => { bulkCalls.push({ mode, opts }); return { switched: [], skipped: [], unchanged: 0 } },
    },
  })
  assert.equal(button('Work directly').props['aria-pressed'], true)
  assert.equal(collect(n => n.props?.['data-setting'] === 'default-work-mode').length, 1)
  assert.equal(collect(n => n.props?.['data-work-mode-sync'] !== undefined).length, 0)

  button('Router').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.deepEqual(bulkCalls, [])
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] !== undefined).length, 0)
})

test('WorkerRoutingSection confirms before switching differing model Bots, supports New Bots only, and reports partial busy skips', async () => {
  const savedPrefs = []
  const bulkCalls = []
  const bots = [
    { id: 'chief', name: 'Chief', model: 'ds/flash' },
    { id: 'coder', name: 'Coder', model: 'ds/flash' },
    { id: 'local1', name: 'Codex', model: 'local-codex-cli/default', engine: 'local-codex-cli' },
  ]
  render({
    roster: { models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }], bots, prefs: {} },
    actions: {
      setPrefs: async patch => { savedPrefs.push(JSON.parse(JSON.stringify(patch))); return patch },
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts: JSON.parse(JSON.stringify(opts)) })
        return {
          workMode: mode,
          switched: [{ id: 'chief', name: 'Chief' }],
          skipped: [{ id: 'coder', name: 'Coder', reason: 'Wait for the current turn to finish before starting a new part' }],
          unchanged: 0,
        }
      },
    },
  })

  // Clicking Router stages confirmation counting only the 2 model Bots (excluding Codex local agent).
  button('Router').props.onClick()
  assert.equal(button('Router').props['aria-pressed'], true)
  const confirm = collect(n => n.props?.['data-global-work-mode-confirm'] === 'router')
  assert.equal(confirm.length, 1)
  assert.match(flatten(confirm[0]).join(' '), /2 model Bots currently work directly/)
  assert.ok(button('New Bots only'))
  assert.ok(button('Switch 2 Bots'))

  // Choosing New Bots only saves the default pref without calling setAllWorkMode.
  button('New Bots only').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.deepEqual(bulkCalls, [])

  // Re-opening from Direct and choosing Switch 2 Bots saves default and bulk-switches, reporting switched + skipped.
  savedPrefs.length = 0
  button('Router').props.onClick()
  button('Switch 2 Bots').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  assert.deepEqual(bulkCalls, [{ mode: 'router', opts: { changeWorkMode: true } }])
  const result = collect(n => n.props?.['data-work-mode-result'] !== undefined)
  assert.equal(result.length, 1)
  const text = flatten(result[0]).join(' ')
  assert.match(text, /Switched 1 Bot\./)
  assert.match(text, /Skipped Coder — Wait for the current turn to finish before starting a new part/)
})

test('WorkerRoutingSection retains confirmation and drops New Bots only if bulk switch fails after default pref saved', async () => {
  let failBulk = true
  const savedPrefs = []
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash' }],
      prefs: {},
    },
    actions: {
      setPrefs: async patch => { savedPrefs.push(JSON.parse(JSON.stringify(patch))); return patch },
      setAllWorkMode: async () => {
        if (failBulk) throw new Error('Host busy')
        return { workMode: 'router', switched: [{ id: 'chief', name: 'Chief' }], skipped: [], unchanged: 0 }
      },
    },
  })

  button('Router').props.onClick()
  button('Switch 1 Bot').props.onClick()
  await flush()
  assert.deepEqual(savedPrefs, [{ defaultWorkMode: 'router' }])
  // Confirm stays open with error alert and no redundant New Bots only button.
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] === 'router').length, 1)
  assert.equal(button('New Bots only'), undefined)
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(' '), /Host busy/)

  // Retry succeeds without calling setPrefs a second time.
  failBulk = false
  button('Switch 1 Bot').props.onClick()
  await flush()
  assert.equal(savedPrefs.length, 1)
  assert.match(flatten(collect(n => n.props?.['data-work-mode-result'] !== undefined)[0]).join(' '), /Switched 1 Bot\./)
})

test('WorkerRoutingSection shows mismatch sync bar when defaultWorkMode is already set and some model Bots still differ', async () => {
  const bulkCalls = []
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [
        { id: 'chief', name: 'Chief', model: 'ds/flash', workMode: 'router' },
        { id: 'coder', name: 'Coder', model: 'ds/flash' },
      ],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async () => { throw new Error('should not re-save pref') },
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts: JSON.parse(JSON.stringify(opts)) })
        return { workMode: mode, switched: [{ id: 'coder', name: 'Coder' }], skipped: [], unchanged: 1 }
      },
    },
  })

  const syncBar = collect(n => n.props?.['data-work-mode-sync'] === 1)
  assert.equal(syncBar.length, 1)
  assert.match(flatten(syncBar[0]).join(' '), /1 model Bot still works directly\./)
  assert.ok(button('Apply to 1 Bot'))

  button('Apply to 1 Bot').props.onClick()
  assert.equal(button('New Bots only'), undefined)
  assert.ok(button('Switch 1 Bot'))
  button('Switch 1 Bot').props.onClick()
  await flush()
  assert.deepEqual(bulkCalls, [{ mode: 'router', opts: { changeWorkMode: true } }])
})

test('WorkerRoutingSection handles reverse router -> direct switch, setPrefs failure retention, readOnly, and stale pendingMode reset', async () => {
  const bulkCalls = []
  let failPrefs = true
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [
        { id: 'chief', name: 'Chief', model: 'ds/flash', workMode: 'router' },
        { id: 'coder', name: 'Coder', model: 'ds/flash', workMode: 'router' },
      ],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async () => {
        if (failPrefs) throw new Error('Prefs save failed')
        return {}
      },
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts: JSON.parse(JSON.stringify(opts)) })
        return { workMode: mode, switched: [{ id: 'chief', name: 'Chief' }, { id: 'coder', name: 'Coder' }], skipped: [], unchanged: 0 }
      },
    },
  })

  // Reverse switch router -> direct stages confirm with router-mode copy.
  button('Work directly').props.onClick()
  const confirm = collect(n => n.props?.['data-global-work-mode-confirm'] === 'direct')
  assert.equal(confirm.length, 1)
  assert.match(flatten(confirm[0]).join(' '), /2 model Bots currently run in Router mode/)

  // If setPrefs rejects, confirmation stays open with error alert and New Bots only still retryable.
  button('Switch 2 Bots').props.onClick()
  await flush()
  assert.equal(bulkCalls.length, 0)
  assert.ok(button('New Bots only'))
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(' '), /Prefs save failed/)

  // Retrying after setPrefs recovers completes reverse bulk switch cleanly.
  failPrefs = false
  button('Switch 2 Bots').props.onClick()
  await flush()
  assert.deepEqual(bulkCalls, [{ mode: 'direct', opts: { changeWorkMode: true } }])
  assert.match(flatten(collect(n => n.props?.['data-work-mode-result'] !== undefined)[0]).join(' '), /Switched 2 Bots\./)

  // Stale pendingMode guard: opening Apply for router, then external flip of defaultWorkMode -> direct
  // must immediately drop confirmation so stale buttons cannot bulk-switch in the wrong direction.
  bulkCalls.length = 0
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'coder', name: 'Coder', model: 'ds/flash' }],
      prefs: { defaultWorkMode: 'router' },
    },
    actions: {
      setPrefs: async () => ({}),
      setAllWorkMode: async (mode, opts) => {
        bulkCalls.push({ mode, opts })
        return { workMode: mode, switched: [], skipped: [], unchanged: 0 }
      },
    },
  })
  button('Apply to 1 Bot').props.onClick()
  assert.equal(collect(n => n.props?.['data-global-work-mode-confirm'] === 'router').length, 1)
  // Simulate external pref change to direct while component stays mounted.
  props = { ...props, roster: { ...props.roster, prefs: {} } }
  rerender()
  assert.equal(button('Work directly').props['aria-pressed'], true)
  const staleConfirm = collect(n => n.props?.['data-global-work-mode-confirm'] !== undefined)
  if (staleConfirm.length > 0) {
    // Even if lingering inside Collapse, buttons are disabled and cannot trigger bulk switch.
    const switchBtn = button('Switch 1 Bot')
    assert.equal(switchBtn.props.disabled, true)
    switchBtn.props.onClick()
    await flush()
    assert.equal(bulkCalls.length, 0)
  }

  // readOnly disables Choice buttons and hides the mismatch sync bar.
  render({
    readOnly: true,
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'coder', name: 'Coder', model: 'ds/flash' }],
      prefs: { defaultWorkMode: 'router' },
    },
  })
  assert.equal(button('Work directly').props.disabled, true)
  assert.equal(button('Router').props.disabled, true)
  assert.equal(collect(n => n.props?.['data-work-mode-sync'] !== undefined).length, 0)
})

test('settingControls exposes default-work-mode choice spec for Settings Intent under New Bots', () => {
  const directSpecs = mod.exports.settingControls({
    roster: { prefs: {}, bots: [], models: [] },
    actions: { setPrefs: async () => ({}) },
  })
  const direct = directSpecs.get('default-work-mode')
  assert.ok(direct)
  assert.equal(direct.source, 'Default work mode')
  assert.equal(direct.group, 'New Bots')
  assert.equal(direct.kind, 'choice')
  assert.equal(direct.value, 'direct')
  assert.deepEqual(Array.from(direct.options, ([id]) => id), ['direct', 'router'])

  const routerSpecs = mod.exports.settingControls({
    roster: { prefs: { defaultWorkMode: 'router' }, bots: [], models: [] },
    actions: { setPrefs: async () => ({}) },
  })
  assert.equal(routerSpecs.get('default-work-mode')?.value, 'router')
})
