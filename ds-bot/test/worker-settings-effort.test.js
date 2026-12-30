import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: { contents: "export { WorkerRoutingSection } from './src/client/worker-settings.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/*'],
})

const slots = []
let at = 0
const slot = init => (slots[at] ??= { value: typeof init === 'function' ? init() : init })
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: 'fragment',
  useState: (init) => {
    const own = slot(init)
    at += 1
    return [own.value, (next) => { own.value = typeof next === 'function' ? next(own.value) : next }]
  },
  useRef: (init) => {
    const own = slot(() => ({ current: init }))
    at += 1
    return own.value
  },
  useMemo: fn => fn(),
  useEffect() {},
}
const stub = new Proxy({}, { get: (_, name) => react[name] ?? (() => null) })
const mod = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(() => stub, mod, mod.exports)

const find = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.props?.children, match)]
}
const render = (type, props) => {
  slots.length = 0
  return () => { at = 0; return type(props) }
}
/** The model menu a row or a form draws, with what it hands back on a pick. */
const menusIn = tree => find(tree, node => typeof node.props?.pick === 'function' && 'effort' in node.props).map(node => node.type(node.props).props)

const roster = workerConfig => ({ bots: [], models: [{ ref: 'p/m', name: 'M' }, { ref: 'p/n', name: 'N' }], prefs: { workerConfig } })
const profile = { id: 'coding', name: 'Coding', model: 'p/m', effort: 'max', agentPreset: 'code', description: '' }

test('the default Worker keeps its thinking level until its model changes', async () => {
  const saved = []
  const section = render(mod.exports.WorkerRoutingSection, {
    roster: roster({ defaultModel: 'p/m', defaultEffort: 'high', profiles: [profile] }), run: value => value,
    actions: { setPrefs: async ({ workerConfig }) => { saved.push(workerConfig) } },
  })
  const [menu] = menusIn(section())
  assert.equal(menu.bot.effort, 'high')
  await menu.onPickEffort('max')
  await menu.onPick('p/m')
  await menu.onPick('p/n')
  await menu.onStageEngineSwitch({ target: 'local-codex/default' })
  await menu.onPick(null)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(saved, [
    { defaultModel: 'p/m', defaultEffort: 'max', profiles: [profile] },
    { defaultModel: 'p/m', defaultEffort: 'high', profiles: [profile] },
    { defaultModel: 'p/n', profiles: [profile] },
    { defaultModel: 'local-codex/default', profiles: [profile] },
    { profiles: [profile] },
  ])
})

test('a pick made while another is being saved waits for it and builds on it', async () => {
  const saved = []
  const gates = []
  const section = render(mod.exports.WorkerRoutingSection, {
    roster: roster({ defaultModel: 'p/m' }), run: value => value,
    actions: { setPrefs: ({ workerConfig }) => new Promise((resolve) => { saved.push(workerConfig); gates.push(resolve) }) },
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const [menu] = menusIn(section())
  const first = menu.onPickEffort('max')
  const second = menu.onPick('p/n')
  await tick()
  assert.deepEqual(saved, [{ defaultModel: 'p/m', defaultEffort: 'max' }])
  gates[0]()
  await first
  await tick()
  assert.deepEqual(saved[1], { defaultModel: 'p/n' })
  gates[1]()
  await second
})

test('a profile saves the level picked in its form and keeps the rest of itself', async () => {
  const saved = []
  const section = render(mod.exports.WorkerRoutingSection, {
    roster: roster({ profiles: [profile] }), run: value => value,
    actions: { setPrefs: async ({ workerConfig }) => { saved.push(workerConfig) } },
  })
  find(section(), node => node.props?.['aria-label'] === 'Edit: Coding')[0].props.onClick()
  const [form] = find(section(), node => node.props?.current?.id === 'coding')
  const draw = render(form.type, form.props)
  assert.equal(menusIn(draw())[0].bot.effort, 'max')
  menusIn(draw())[0].onPickEffort('low')
  find(draw(), node => node.props?.className === 'bt-send bt-soft-sm')[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(saved, [{ profiles: [{ ...profile, effort: 'low' }] }])
})
