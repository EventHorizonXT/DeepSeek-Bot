import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export * from './src/client/ui/index.js'
  export * from './src/client/icons.js'
  export { SHELL_CSS } from './src/client/styles.js'
`)

function loadBundle(extraGlobals = {}) {
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  const globals = {
    document: { activeElement: null, body: {}, addEventListener() {}, removeEventListener() {} },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      addEventListener() {},
      removeEventListener() {},
    },
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  }
  const ReactDOM = { createPortal: node => node }
  const fn = new Function('module', 'exports', 'require', 'document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', code)
  fn(mod, mod.exports, id => (id === 'react-dom' ? ReactDOM : fake.React), globals.document, globals.window, globals.requestAnimationFrame, globals.cancelAnimationFrame, globals.setTimeout, globals.clearTimeout)
  const render = (Component, props, ...children) => fake.render(fake.React.createElement(Component, props, ...children))
  return { mod: mod.exports, fake, h: fake.React.createElement, render }
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('createHoverGroup warms on first claim, yields previous sibling, and cools after resetMs', async () => {
  const { mod } = loadBundle()
  const group = mod.createHoverGroup(40)
  assert.equal(group.isWarm(), false)

  let yielded = 0
  const a = { yield: () => { yielded += 1 } }
  const b = { yield: () => {} }

  group.claim(a)
  assert.equal(group.isWarm(), true)
  assert.equal(yielded, 0)

  // Claiming sibling immediately yields the previously active member while staying warm.
  group.claim(b)
  assert.equal(yielded, 1)
  assert.equal(group.isWarm(), true)

  // Releasing last active member stays warm until resetMs elapses.
  group.release(b)
  assert.equal(group.isWarm(), true)
  await wait(60)
  assert.equal(group.isWarm(), false)

  // Explicit cool:false resets warmth immediately.
  group.claim(a)
  assert.equal(group.isWarm(), true)
  group.release(a, { cool: false })
  assert.equal(group.isWarm(), false)
})

test('useHoverIntent delays cold entry, opens warmed peers at 0ms, supports leave grace, and skips touch', async () => {
  // Pointer device
  {
    const { mod, render } = loadBundle()
    const group = mod.createHoverGroup(60)
    const events = []
    let ctlA = null
    let ctlB = null

    function Harness() {
      ctlA = mod.useHoverIntent({
        group,
        openDelay: 50,
        closeDelay: 40,
        onOpen: r => events.push(`A:open:${r}`),
        onClose: r => events.push(`A:close:${r}`),
      })
      ctlB = mod.useHoverIntent({
        group,
        openDelay: 50,
        closeDelay: 40,
        onOpen: r => events.push(`B:open:${r}`),
        onClose: r => events.push(`B:close:${r}`),
      })
      return null
    }
    render(Harness, {})

    // Cold entry does not open before openDelay.
    ctlA.scheduleOpen(false)
    await wait(20)
    assert.deepEqual(events, [])
    await wait(45)
    assert.deepEqual(events, ['A:open:hover'])

    // Moving to sibling while warm opens at 0ms and yields A.
    ctlB.scheduleOpen(false)
    assert.deepEqual(events, ['A:open:hover', 'A:close:yield', 'B:open:hover'])

    // Leave grace can be cancelled before closeDelay fires (pointer crossed gap into popover).
    ctlB.scheduleClose()
    await wait(15)
    ctlB.cancelClose()
    await wait(45)
    assert.equal(ctlB.isOpen(), true)

    // Leaving without cancelling closes after closeDelay.
    ctlB.scheduleClose()
    await wait(55)
    assert.equal(ctlB.isOpen(), false)
    assert.equal(events.at(-1), 'B:close:leave')
  }

  // Touch device (`hover: none`) ignores hover opens completely.
  {
    const { mod, render } = loadBundle({
      window: {
        innerWidth: 390,
        innerHeight: 844,
        matchMedia: query => ({ matches: query === '(hover: none)' }),
        addEventListener() {},
        removeEventListener() {},
      },
    })
    let opened = 0
    let ctl = null
    function TouchHarness() {
      ctl = mod.useHoverIntent({ openDelay: 10, onOpen: () => { opened += 1 } })
      return null
    }
    render(TouchHarness, {})
    ctl.scheduleOpen(false)
    await wait(25)
    assert.equal(opened, 0)
  }
})

test('measureScrollFade reports vertical and horizontal clipped edges accurately', () => {
  const { mod } = loadBundle()
  assert.equal(mod.measureScrollFade(null, 'y'), '')
  assert.equal(mod.measureScrollFade({ scrollHeight: 200, clientHeight: 200, scrollTop: 0 }, 'y'), '')
  assert.equal(mod.measureScrollFade({ scrollHeight: 400, clientHeight: 200, scrollTop: 0 }, 'y'), 'bottom')
  assert.equal(mod.measureScrollFade({ scrollHeight: 400, clientHeight: 200, scrollTop: 80 }, 'y'), 'both')
  assert.equal(mod.measureScrollFade({ scrollHeight: 400, clientHeight: 200, scrollTop: 200 }, 'y'), 'top')

  assert.equal(mod.measureScrollFade({ scrollWidth: 200, clientWidth: 200, scrollLeft: 0 }, 'x'), '')
  assert.equal(mod.measureScrollFade({ scrollWidth: 500, clientWidth: 200, scrollLeft: 0 }, 'x'), 'end')
  assert.equal(mod.measureScrollFade({ scrollWidth: 500, clientWidth: 200, scrollLeft: 100 }, 'x'), 'both')
  assert.equal(mod.measureScrollFade({ scrollWidth: 500, clientWidth: 200, scrollLeft: 300 }, 'x'), 'start')
})

test('measureTipPlace flips below near top viewport edge and clamps horizontally', () => {
  const { mod } = loadBundle()
  const normal = mod.measureTipPlace({ left: 400, right: 424, top: 200, bottom: 224, width: 24, height: 24 }, 'top')
  assert.equal(normal.side, 'top')
  assert.equal(normal.left, 412)

  const nearTop = mod.measureTipPlace({ left: 10, right: 34, top: 8, bottom: 32, width: 24, height: 24 }, 'top')
  assert.equal(nearTop.side, 'bottom')
  assert.ok(nearTop.left >= 52, 'horizontal center clamped inside safe margin')
})

test('splitMiddleEllipsis and MiddleEllipsis preserve distinguishing suffixes and full copyable text', () => {
  const { mod, render } = loadBundle()

  // Short text is kept whole without splitting.
  assert.deepEqual(mod.splitMiddleEllipsis('README.md'), { head: 'README.md', tail: '' })

  // Path keeps the final segment intact.
  const path = 'ds-bot/src/client/ui/popover.js'
  const splitPath = mod.splitMiddleEllipsis(path, { kind: 'path' })
  assert.equal(splitPath.head + splitPath.tail, path)
  assert.equal(splitPath.tail, '/popover.js')

  // Very long filename keeps extension + trailing distinguishing characters.
  const longLeaf = '/workspace/releases/report-2026-12-09-final-signed-v2.pdf'
  const splitLeaf = mod.splitMiddleEllipsis(longLeaf, { kind: 'path' })
  assert.equal(splitLeaf.head + splitLeaf.tail, longLeaf)
  assert.ok(splitLeaf.tail.endsWith('.pdf'))

  // Secret/identifier keeps trailing segment after separator.
  const key = 'DEEPSEEK_PRODUCTION_API_KEY_V2'
  const splitKey = mod.splitMiddleEllipsis(key, { kind: 'id' })
  assert.equal(splitKey.head + splitKey.tail, key)
  assert.ok(splitKey.tail.endsWith('_V2'))

  // Rendered DOM text concatenates to the exact original string (copy & search safe).
  const tree = render(mod.MiddleEllipsis, { text: path, kind: 'path' })
  assert.equal(textOf(tree), path)
  assert.equal(tree.props.title, path)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-mid-head').length, 1)
  assert.equal(findAll(tree, n => n.props?.className === 'bt-mid-tail').length, 1)

  // title:null suppresses duplicate title when parent button owns title.
  const noDupTitle = render(mod.MiddleEllipsis, { text: path, kind: 'path', title: null })
  assert.equal(noDupTitle.props.title, undefined)
})

test('ActionButton locks pre-busy width during async work and releases when idle', () => {
  const { mod, render } = loadBundle()

  let tree = render(mod.ActionButton, { busy: false, busyLabel: 'Saving…' }, 'Save')
  assert.equal(textOf(tree), 'Save')
  assert.equal(tree.props.disabled, false)
  assert.equal(tree.props['aria-busy'], undefined)
  assert.equal(tree.props.style, undefined)

  // Simulate DOM ref with measured idle width before transitioning to busy.
  tree.props.ref.current = { offsetWidth: 86, getBoundingClientRect: () => ({ width: 85.4 }) }
  tree.props.onClick({})

  tree = render(mod.ActionButton, { busy: true, busyLabel: 'Saving…' }, 'Save')
  assert.equal(textOf(tree), 'Saving…')
  assert.equal(tree.props.disabled, true)
  assert.equal(tree.props['aria-busy'], true)
  assert.equal(tree.props.style?.minWidth, '86px')

  // Settling back to idle releases the locked width.
  tree = render(mod.ActionButton, { busy: false, busyLabel: 'Saving…' }, 'Save')
  assert.equal(textOf(tree), 'Save')
  assert.equal(tree.props.disabled, false)
  assert.equal(tree.props.style, undefined)
})

test('UI_CSS, SHELL_CSS, and icons expose typography, scroll fade, hover bridge, and gated icon micro-motion rules', () => {
  const { mod, render } = loadBundle()

  assert.match(mod.UI_CSS, /\.bt-hover-tip/)
  assert.match(mod.UI_CSS, /\.bt-menu-scroll/)
  assert.match(mod.UI_CSS, /\.bt-mid-ellipsis/)

  // Hover bridge on quota popover sits outside overflow-visible shell; scrolling lives in body.
  assert.match(mod.SHELL_CSS, /\.bt-la-q-pop\{[^}]*overflow:visible/)
  assert.match(mod.SHELL_CSS, /\.bt-la-q-body\{[^}]*overflow-y:auto/)
  assert.match(mod.SHELL_CSS, /\.bt-la-q-pop::before\{/)
  assert.match(mod.SHELL_CSS, /\.bt-la-q-pop\[data-side=top\]::before\{/)

  // Scroll-edge fade masks apply to inner scroll containers, never outer bordered menu shell.
  assert.match(mod.SHELL_CSS, /:is\(\.bt-menu-scroll,\.bt-sel-list,\.bt-la-q-body\)\[data-fade=bottom\]/)
  assert.match(mod.SHELL_CSS, /\.bt-settings-anchors\[data-fade-x=both\]/)

  // CJK typography rules + explicit code block exemption.
  assert.match(mod.SHELL_CSS, /text-wrap:balance/)
  assert.match(mod.SHELL_CSS, /text-spacing-trim:trim-start/)
  assert.match(mod.SHELL_CSS, /:is\(\.bt-bubble,\.bt-ububble,\.bt-md\) :is\(pre,code,kbd,samp\)\{text-autospace:no-autospace;text-spacing-trim:space-all\}/)

  // Gated parent-hover icon micro-motions on the 7 high-frequency icons.
  assert.match(mod.SHELL_CSS, /@media \(hover:hover\) and \(prefers-reduced-motion:no-preference\)/)
  assert.match(mod.SHELL_CSS, /body:not\(\[data-bt-effects=reduced\]\):not\(\[data-bt-effects=off\]\) :is\(\.bt-ico-send,\.bt-ico-refresh,\.bt-ico-reset,\.bt-ico-gear,\.bt-ico-reply,\.bt-ico-dl-arrow,\.bt-ico-copy-front\)/)

  assert.equal(render(mod.ArrowUpIcon, {}).props.className, 'bt-ico-send')
  assert.equal(render(mod.RefreshIcon, {}).props.className, 'bt-ico-refresh')
  assert.equal(render(mod.ResetIcon, {}).props.className, 'bt-ico-reset')
  assert.equal(render(mod.GearIcon, {}).props.className, 'bt-ico-gear')
  assert.equal(render(mod.ReplyIcon, {}).props.className, 'bt-ico-reply')
  assert.equal(findAll(render(mod.DownloadIcon, {}), n => n.props?.className === 'bt-ico-dl-arrow').length, 1)
  assert.equal(findAll(render(mod.CopyIcon, {}), n => n.props?.className === 'bt-ico-copy-front').length, 1)
})
