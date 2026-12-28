import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const documentFixture = { body: { nodeName: 'BODY' }, hidden: false }

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { BotSettingsForm, SwitchRow } from './src/client/bot-settings.js'",
      "export { ToolCell, isBotTool } from './src/client/cells.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let menusOpen = false
const portals = []
const Fragment = Symbol('Fragment')
const h = (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } })
const react = {
  createElement: h,
  Fragment,
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
  useState: (initial) => {
    const value = menusOpen && initial === null ? { left: 8, top: 40, width: 240 } : (typeof initial === 'function' ? initial() : initial)
    return [value, () => {}]
  },
  useEffect() {},
  useLayoutEffect() {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useRef: current => ({ current }),
  useId: () => 'id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  document: documentFixture,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, container) => { portals.push({ node, container }); return node } }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: ({ text }) => text }
    return {}
  },
})

const { BotSettingsForm, SwitchRow, ToolCell, isBotTool } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}

function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return typeof node === 'object' ? textOf(node.props?.children) : String(node)
}

const bot = { id: 'coder', name: 'Coder', role: 'Engineer', instructions: '' }
const roster = { bots: [bot], byId: { coder: bot }, mainBotIds: [], mainBotId: null, rooms: [], roomsById: {}, exchangeTurns: {}, models: [], memory: false }

test('BotSettingsForm renders a single Code mode switch for model Bots, defaults to ON, respects codeModeDefault, and omits it for local-agent Bots', () => {
  const writes = []
  const actions = { updateBot: (id, patch) => { writes.push([id, patch]); return Promise.resolve() } }

  // Default (unset bot.codeMode, default profile ON) renders switch ON.
  const defaultTree = walk(BotSettingsForm({ bot, roster, actions, run: value => value }))
  const defaultSwitch = defaultTree.find(node => node.type === SwitchRow && node.props?.label === 'Code mode')
  assert.ok(defaultSwitch, 'model Bot settings render Code mode SwitchRow')
  assert.equal(defaultSwitch.props.on, true)
  assert.equal(defaultSwitch.props.hint, 'Run tools in scripts; turn off for direct calls.')

  // Toggling OFF and back ON writes boolean codeMode patches.
  defaultSwitch.props.onChange(false)
  defaultSwitch.props.onChange(true)
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [
    ['coder', { codeMode: false }],
    ['coder', { codeMode: true }],
  ])

  // Explicit off and legacy active mode strings map to false / true cleanly.
  const offTree = walk(BotSettingsForm({ bot: { ...bot, codeMode: 'off' }, roster, actions, run: value => value }))
  assert.equal(offTree.find(node => node.type === SwitchRow && node.props?.label === 'Code mode')?.props.on, false)

  const legacyTree = walk(BotSettingsForm({ bot: { ...bot, codeMode: 'hybrid' }, roster: { ...roster, codeModeDefault: false }, actions, run: value => value }))
  assert.equal(legacyTree.find(node => node.type === SwitchRow && node.props?.label === 'Code mode')?.props.on, true)

  // Profile default OFF reflects on Bots without an explicit override.
  const profileOffTree = walk(BotSettingsForm({ bot, roster: { ...roster, codeModeDefault: false }, actions, run: value => value }))
  assert.equal(profileOffTree.find(node => node.type === SwitchRow && node.props?.label === 'Code mode')?.props.on, false)

  // Local-agent Bots omit the Code mode toggle.
  const localTree = walk(BotSettingsForm({ bot: { ...bot, engine: 'codex' }, roster, actions, run: value => value }))
  assert.equal(localTree.some(node => node.type === SwitchRow && node.props?.label === 'Code mode'), false)
})

test('cells.js marks wait_for_script and tool_search as Bot tools, leaves run_code native, and renders their states', () => {
  assert.equal(isBotTool('wait_for_script'), true)
  assert.equal(isBotTool('tool_search'), true)
  assert.equal(isBotTool('run_code'), false)

  const render = (name, args, { running = false, isError = false } = {}) => {
    const root = running
      ? { phase: 'start', name, callId: 'c1', argsRaw: JSON.stringify(args), subCalls: [], turn: 0 }
      : { kind: 'tool-result', name, callId: 'c1', call: { name, argsRaw: JSON.stringify(args) }, content: [{ type: 'text', text: '' }], isError, subCalls: [] }
    const out = expand(ToolCell({
      node: { key: 'n1', data: { root }, location: { turn: { turn: 0 } } },
      sessionId: 'coder',
      useRoster: select => select(roster),
      actions: {},
    }))
    return textOf(out)
  }
  const renderWait = (args, state) => render('wait_for_script', args, state)

  // Default / wait
  assert.equal(renderWait({}, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }), 'Script finished')
  assert.equal(renderWait({ action: 'wait' }, { isError: true }), 'Script failed')

  // Status
  assert.equal(renderWait({ action: 'status' }, { running: true }), 'Checking script status…')
  assert.equal(renderWait({ action: 'status' }), 'Checked script status')
  assert.equal(renderWait({ action: 'status' }, { isError: true }), "Couldn't check script")

  // Kill
  assert.equal(renderWait({ action: 'kill' }, { running: true }), 'Stopping script…')
  assert.equal(renderWait({ action: 'kill' }), 'Stopped script')
  assert.equal(renderWait({ action: 'kill' }, { isError: true }), "Couldn't stop script")

  assert.equal(render('tool_search', { query: 'issues' }, { running: true }), 'Preparing tools')
  assert.equal(render('tool_search', { query: 'issues' }), 'Searched tools: issues')
  assert.equal(render('tool_search', { query: '', namespace: 'browser' }), 'Searched tools')
  assert.equal(render('tool_search', { query: 'issues' }, { isError: true }), "Couldn't search tools")
})
