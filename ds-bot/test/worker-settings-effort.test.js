import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { workerRoute } from '../src/host/worker-routing.js'
import { workerEffort } from '../src/shared/worker-effort.js'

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
    { defaultModel: 'p/m', defaultEffort: 'max', profiles: [profile] },
    { defaultModel: 'p/n', profiles: [profile] },
    { defaultModel: 'local-codex/default', profiles: [profile] },
    { profiles: [profile] },
  ])
})

const tick = () => new Promise(resolve => setImmediate(resolve))
/** The section on a host that answers each save only when told to. */
const slowSection = (workerConfig) => {
  const saved = []
  const answers = []
  const section = render(mod.exports.WorkerRoutingSection, {
    roster: roster(workerConfig), run: value => value,
    actions: { setPrefs: ({ workerConfig: next }) => new Promise((resolve) => { saved.push(next); answers.push(resolve) }) },
  })
  return { section, saved, answer: async (at, value) => { answers[at](value); await tick() } }
}

test('a pick made while another is being saved waits for it and builds on it', async () => {
  const { section, saved, answer } = slowSection({ defaultModel: 'p/m' })
  const [menu] = menusIn(section())
  void menu.onPickEffort('max')
  void menu.onPick('p/m')
  void menu.onPick('p/n')
  // The slider of the model that is gone by then still has a level to send.
  const late = menu.onPickEffort('low')
  await tick()
  assert.deepEqual(saved, [{ defaultModel: 'p/m', defaultEffort: 'max' }])
  await answer(0)
  assert.deepEqual(saved[1], { defaultModel: 'p/m', defaultEffort: 'max' })
  await answer(1)
  assert.deepEqual(saved[2], { defaultModel: 'p/n' })
  await answer(2)
  assert.equal(await late, false)
  assert.equal(saved.length, 3)
})

test('a level picked before the roster shows a new profile keeps that profile', async () => {
  const { section, saved, answer } = slowSection({ defaultModel: 'p/m' })
  const [menu] = menusIn(section())
  find(section(), node => node.props?.label === 'Add profile')[0].props.onClick()
  const form = find(section(), node => typeof node.props?.save === 'function')[0]
  void form.props.save(list => [...list, profile])
  await tick()
  await answer(0)
  section()
  void menu.onPickEffort('max')
  await tick()
  assert.deepEqual(saved[1], { defaultModel: 'p/m', defaultEffort: 'max', profiles: [profile] })
  await answer(1)
})

test('a roster from between two saves does not undo the second', async () => {
  const saved = []
  const answers = []
  const props = {
    roster: roster({ defaultModel: 'p/m' }), run: value => value,
    actions: { setPrefs: ({ workerConfig }) => new Promise((resolve) => { saved.push(workerConfig); answers.push(resolve) }) },
  }
  const section = render(mod.exports.WorkerRoutingSection, props)
  const [menu] = menusIn(section())
  void menu.onPick('p/n')
  void menu.onPick('p/o')
  await tick()
  props.roster = roster({ defaultModel: 'p/n' })
  answers[0]()
  await tick()
  section()
  answers[1]()
  await tick()
  find(section(), node => node.props?.label === 'Add profile')[0].props.onClick()
  void find(section(), node => typeof node.props?.save === 'function')[0].props.save(list => [...list, profile])
  await tick()
  assert.deepEqual(saved[2], { defaultModel: 'p/o', profiles: [profile] })
  answers[2]()
  await tick()
})

test('a change from another window during a save that failed is kept', async () => {
  const saved = []
  const answers = []
  const props = {
    roster: roster({ defaultModel: 'p/m' }), run: value => value,
    actions: { setPrefs: ({ workerConfig }) => new Promise((resolve) => { saved.push(workerConfig); answers.push(resolve) }) },
  }
  const section = render(mod.exports.WorkerRoutingSection, props)
  void menusIn(section())[0].onPick('p/n')
  await tick()
  props.roster = roster({ defaultModel: 'p/m', profiles: [profile] })
  section()
  answers[0](false)
  await tick()
  void menusIn(section())[0].onPickEffort('max')
  await tick()
  assert.deepEqual(saved[1], { defaultModel: 'p/m', defaultEffort: 'max', profiles: [profile] })
  answers[1]()
  await tick()
})

test('a save that failed leaves nothing in the next one', async () => {
  const { section, saved, answer } = slowSection({ defaultModel: 'p/m', defaultEffort: 'high' })
  const [menu] = menusIn(section())
  void menu.onPick('p/n')
  void menu.onPickEffort('max')
  await tick()
  await answer(0, false)
  assert.deepEqual(saved[1], { defaultModel: 'p/m', defaultEffort: 'max' })
  await answer(1)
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

test('a Worker runs at the level Settings shows for it', () => {
  const bot = { model: 'p/m', effort: 'max' }
  const level = (config, args) => workerRoute(bot, config, args).effort
  const plain = { id: 'plain', model: 'p/m' }
  assert.equal(level({}), 'max')
  assert.equal(workerEffort({ bot: {} }), undefined, 'a Bot without a model has no level yet')
  assert.equal(workerEffort({ bot: {}, config: { defaultEffort: 'high' } }), undefined)
  assert.equal(level({ defaultModel: 'p/m' }), undefined)
  assert.equal(level({ defaultModel: 'p/m', defaultEffort: 'low' }), 'low')
  assert.equal(level({ defaultModel: 'p/m', defaultEffort: 'low', profiles: [plain] }, { profile: 'plain' }), undefined)
  assert.equal(level({ profiles: [{ ...plain, effort: 'high' }] }, { profile: 'plain' }), 'high')
})
