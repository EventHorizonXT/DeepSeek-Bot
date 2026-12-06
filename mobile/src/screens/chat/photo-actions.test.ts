import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
const compile = (code: string) => ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText

// A tiny React: elements are plain trees, state and effects follow their dependencies.
function runtime() {
  const states: unknown[] = []
  const effects: { deps?: unknown[]; cleanup?: () => void }[] = []
  let stateCursor = 0
  let effectCursor = 0
  let pending: (() => void)[] = []
  let frozen = false
  const hooks = {
    useState(init: unknown) {
      const index = stateCursor
      stateCursor += 1
      if (!(index in states)) states[index] = typeof init === 'function' ? (init as () => unknown)() : init
      return [states[index], (next: unknown) => { states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[index]) : next }]
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (frozen) return
      const index = effectCursor
      effectCursor += 1
      const before = effects[index]
      const changed = before === undefined || deps === undefined || before.deps === undefined
        || deps.length !== before.deps.length || deps.some((value, at) => !Object.is(value, before.deps![at]))
      if (!changed) return
      effects[index] = { deps, cleanup: before?.cleanup }
      pending.push(() => {
        before?.cleanup?.()
        const cleanup = fn()
        effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      })
    },
  }
  // `commit: false` is the frame before the effects of this render have run: the effects of
  // the previous render are still the ones in force.
  const draw = <T,>(render: () => T, commit = true): T => {
    stateCursor = 0
    effectCursor = 0
    pending = []
    frozen = !commit
    const out = render()
    frozen = false
    if (commit) for (const run of pending.splice(0)) run()
    return out
  }
  return { ...hooks, draw }
}

const isElement = (node: unknown): node is { type: string; props: Record<string, any>; children: unknown[] } =>
  typeof node === 'object' && node !== null && 'type' in (node as object)
const textsOf = (node: unknown): string[] => (isElement(node) ? node.children.flatMap(child => textsOf(child)) : typeof node === 'string' ? [node] : [])
const pressablesOf = (node: unknown): { type: string; props: Record<string, any>; children: unknown[] }[] =>
  isElement(node) ? [node, ...node.children.flatMap(pressablesOf)] : []
const button = (tree: unknown, label: string) => pressablesOf(tree).find(node => node.type === 'Pressable' && textsOf(node).includes(label))

function mountActions() {
  const code = source('./photo-actions.tsx')
  const component = code.slice(code.indexOf('function PhotoActions('), code.indexOf('\nconst styles ='))
  const saved: unknown[] = []
  const shared: unknown[] = []
  const control = {
    gallery: true,
    failSave: undefined as { code?: string } | undefined,
    failShare: undefined as Error | undefined,
  }
  const { useState, useEffect, draw } = runtime()
  const render = runInNewContext(`${compile(component)}\nPhotoActions`, {
    React: { createElement: (type: string, props: Record<string, any> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children: children.flat().filter(child => child !== null && child !== false) }) },
    useState,
    useEffect,
    Pressable: 'Pressable',
    View: 'View',
    Text: 'Text',
    StyleSheet: { create: (styles: unknown) => styles },
    Haptics: { notificationAsync: async () => {}, NotificationFeedbackType: { Success: 'success', Error: 'error' } },
    t: (key: string) => key,
    radius: { pill: 999 },
    typeScale: { small: {}, settingsRow: {} },
    styles: { actions: {}, row: {}, action: {}, label: {}, status: {} },
    canSaveToGallery: () => control.gallery,
    saveImageToGallery: async (photo: unknown) => {
      if (control.failSave !== undefined) throw control.failSave
      saved.push(photo)
    },
    shareImage: async (photo: unknown) => {
      if (control.failShare !== undefined) throw control.failShare
      shared.push(photo)
    },
    saveFailure: (error: { code?: string }) => (error?.code === 'unsupported-format' ? 'This image format cannot be saved to the gallery' : 'Could not save this photo to the gallery'),
    photoUnavailable,
  })
  return {
    control,
    saved,
    shared,
    render: (photo: unknown) => draw(() => render({ photo, bottom: 0 })),
  }
}

test('the photo actions share a photo and, where the gallery is available, save it with feedback', async () => {
  const actions = mountActions()
  const photo = { mime: 'image/png', data: 'AAAA', name: 'shot.png' }
  let tree = actions.render(photo)
  assert.ok(button(tree, 'Save to gallery') !== undefined)
  await button(tree, 'Save to gallery')!.props.onPress()
  assert.deepEqual(actions.saved, [photo])
  tree = actions.render(photo)
  assert.ok(textsOf(tree).includes('Saved to the gallery'))

  await button(tree, 'Share')!.props.onPress()
  assert.deepEqual(actions.shared, [photo])

  // A refusal is said, not swallowed.
  actions.control.failSave = { code: 'unsupported-format' }
  tree = actions.render(photo)
  await button(tree, 'Save to gallery')!.props.onPress()
  tree = actions.render(photo)
  assert.ok(textsOf(tree).includes('This image format cannot be saved to the gallery'))
  actions.control.failSave = undefined

  actions.control.failShare = new Error('no app')
  tree = actions.render(photo)
  await button(tree, 'Share')!.props.onPress()
  tree = actions.render(photo)
  assert.ok(textsOf(tree).includes('Could not share this photo'))
})

test('the photo actions offer no gallery save where there is none, and act on nothing without a photo', async () => {
  const actions = mountActions()
  actions.control.gallery = false
  const tree = actions.render({ mime: 'image/png', data: 'AAAA' })
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.ok(button(tree, 'Share') !== undefined)

  const waiting = actions.render(undefined)
  assert.equal(button(waiting, 'Share')!.props.disabled, true)
  await button(waiting, 'Share')!.props.onPress()
  assert.deepEqual(actions.shared, [])
})

// The original of the photo open in the viewer, with the key it was fetched for.
function mountOriginal() {
  const code = source('./items.tsx')
  const component = code.slice(code.indexOf('function useOriginal('), code.indexOf('\n// The bottom sheet'))
  const pending = new Map<string, (value: unknown) => void>()
  const originals = new Map<string, unknown>()
  const { useState, useEffect, draw } = runtime()
  const useOriginal = runInNewContext(`${compile(component)}\nuseOriginal`, {
    useState,
    useEffect,
    useTeam: () => ({ call: (_endpoint: string, payload: { attachmentId: string }) => new Promise(resolve => { pending.set(payload.attachmentId, resolve) }) }),
    originals,
    ORIGINALS_KEPT: 6,
    photoOf: (value: { mime?: string; data?: string }) => ({ mime: value?.mime ?? 'image/png', data: value?.data ?? '' }),
  })
  return {
    originals,
    // Resolves the fetch the hook started, and lets its `.then` run.
    arrive: async (attachmentId: string, value: unknown) => {
      pending.get(attachmentId)!(value)
      await new Promise(resolve => setImmediate(resolve))
    },
    // The frame the viewer renders after a swipe, before this render's effects have run.
    firstFrame: (attachmentId: string) => draw(() => useOriginal('s1', { attachmentId }), false),
    frame: (attachmentId: string) => draw(() => useOriginal('s1', { attachmentId })),
  }
}

test('the viewer never pairs the previous photo with the ref now on screen', async () => {
  const viewer = mountOriginal()
  viewer.frame('a')
  await viewer.arrive('a', { mime: 'image/png', data: 'AAA' })
  assert.deepEqual(viewer.frame('a'), { mime: 'image/png', data: 'AAA' })

  // Swiped to B: the first frame still holds A's state, and must not hand it to the viewer,
  // which would show A and save A's bytes under B's name.
  assert.equal(viewer.firstFrame('b'), undefined)
  viewer.frame('b')
  await viewer.arrive('b', { mime: 'image/jpeg', data: 'BBB' })
  assert.deepEqual(viewer.frame('b'), { mime: 'image/jpeg', data: 'BBB' })
  // Going back needs no fetch: A is still cached, and the frame before the effect has it.
  assert.deepEqual(viewer.firstFrame('a'), { mime: 'image/png', data: 'AAA' })
})

test('the photo actions offer nothing for a format the phone cannot hand on', async () => {
  const actions = mountActions()
  const tree = actions.render({ mime: 'image/svg+xml', data: 'PHN2Zy8+' })
  assert.ok(textsOf(tree).includes('This image format cannot be saved or shared'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)
})

// The real viewer with the real original hook and the real action bar, rendered together.
function mountViewer() {
  const items = source('./items.tsx')
  const viewer = items.slice(items.indexOf('function PhotoViewer('), items.indexOf('\n// The bottom sheet'))
  const actions = source('./photo-actions.tsx')
  const bar = actions.slice(actions.indexOf('function PhotoActions('), actions.indexOf('\nconst styles ='))
  const saved: unknown[] = []
  const shared: unknown[] = []
  const originals = new Map<string, unknown>()
  const imageCache = new Map<string, string>()
  const stores = new Map<string, { states: unknown[]; effects: { deps?: unknown[]; cleanup?: () => void }[] }>()
  let current: { store: { states: unknown[]; effects: { deps?: unknown[]; cleanup?: () => void }[] }; cursor: number; effectCursor: number; pending: (() => void)[] } | undefined
  let frozen = false
  const hooks = {
    useState(init: unknown) {
      const store = current!.store
      const index = current!.cursor
      current!.cursor += 1
      if (!(index in store.states)) store.states[index] = typeof init === 'function' ? (init as () => unknown)() : init
      return [store.states[index], (next: unknown) => { store.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(store.states[index]) : next }]
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (frozen) return
      const store = current!.store
      const index = current!.effectCursor
      current!.effectCursor += 1
      const before = store.effects[index]
      const changed = before === undefined || deps === undefined || before.deps === undefined
        || deps.length !== before.deps.length || deps.some((value, at) => !Object.is(value, before.deps![at]))
      if (!changed) return
      store.effects[index] = { deps, cleanup: before?.cleanup }
      current!.pending.push(() => {
        before?.cleanup?.()
        const cleanup = fn()
        store.effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      })
    },
  }
  const createElement = (type: unknown, props: Record<string, any> | null, ...children: unknown[]) =>
    ({ type, props: props ?? {}, children: children.flat().filter(child => child !== null && child !== false) })
  const renderNode = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(renderNode)
    if (!isElement(node)) return node
    if (typeof node.type !== 'function') return { type: node.type, props: node.props, children: node.children.map(renderNode) }
    const name = (node.type as { name: string }).name
    const store = stores.get(name) ?? { states: [], effects: [] }
    stores.set(name, store)
    const before = current
    current = { store, cursor: 0, effectCursor: 0, pending: [] }
    const out = (node.type as (props: unknown) => unknown)(node.props)
    const pending = current.pending
    current = before
    const rendered = renderNode(out)
    if (!frozen) for (const run of pending.splice(0)) run()
    return rendered
  }
  const screen = runInNewContext(`${compile(bar)}\n${compile(viewer)}\n({ PhotoActions, PhotoViewer })`, {
    React: { createElement },
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    Modal: 'Modal',
    View: 'View',
    ScrollView: 'ScrollView',
    Pressable: 'Pressable',
    Image: 'Image',
    ActivityIndicator: 'ActivityIndicator',
    Text: 'Text',
    Dimensions: { get: () => ({ width: 400 }) },
    useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
    useTeam: () => ({ call: () => new Promise(() => {}) }),
    Haptics: { notificationAsync: async () => {}, NotificationFeedbackType: { Success: 'success', Error: 'error' } },
    StyleSheet: { create: (styles: unknown) => styles },
    radius: { pill: 999 },
    typeScale: { small: {}, settingsRow: {} },
    styles: { viewer: {}, viewerBar: {}, viewerClose: {}, actions: {}, row: {}, action: {}, label: {}, status: {} },
    t: (key: string) => key,
    originals,
    imageCache,
    ORIGINALS_KEPT: 6,
    photoOf: (value: { mime?: string; data?: string }) => ({ mime: value?.mime ?? 'image/png', data: value?.data ?? '' }),
    dataUri: (photo: { mime: string; data: string }) => `data:${photo.mime};base64,${photo.data}`,
    canSaveToGallery: () => true,
    saveImageToGallery: async (photo: unknown) => { saved.push(photo) },
    shareImage: async (photo: unknown) => { shared.push(photo) },
    saveFailure: () => 'Could not save this photo to the gallery',
    photoUnavailable,
  }) as { PhotoViewer: (props: unknown) => unknown }
  return {
    saved,
    shared,
    originals,
    imageCache,
    // `commit: false` is the frame the viewer shows before this render's effects run.
    frame: (open: unknown, commit = true) => {
      frozen = !commit
      const tree = renderNode(createElement(screen.PhotoViewer, { open, onClose: () => {} }))
      frozen = false
      return tree
    },
  }
}

const A = { attachmentId: 'a', name: 'first.png' }
const B = { attachmentId: 'b', name: 'second.jpg' }
// The viewer runs in its own context, so its objects are compared by value.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
// The formats the phone hands on, as save-image.ts lists them.
const RASTER = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/bmp', 'image/avif'])
const photoUnavailable = (photo: { mime: string }) =>
  (RASTER.has(photo.mime.toLowerCase()) ? undefined : 'This image format cannot be saved or shared')

test('opening the viewer on a photo acts on that photo from its first frame', async () => {
  const viewer = mountViewer()
  // Both originals are already cached, as after a first look at each.
  viewer.originals.set('s1:a', { mime: 'image/png', data: 'AAA' })
  viewer.originals.set('s1:b', { mime: 'image/jpeg', data: 'BBB' })
  viewer.imageCache.set('s1:a', 'data:image/png;base64,PREVIEW-A')
  viewer.imageCache.set('s1:b', 'data:image/jpeg;base64,PREVIEW-B')

  const first = viewer.frame({ sessionId: 's1', refs: [A, B], index: 0 })
  await button(first, 'Save to gallery')!.props.onPress()
  assert.deepEqual(plain(viewer.saved), [{ mime: 'image/png', data: 'AAA', name: 'first.png' }])

  // Closed, then opened again straight on the second photo: the first frame must already be
  // that photo's, in what it shows and in what a tap saves.
  viewer.frame(null)
  const second = viewer.frame({ sessionId: 's1', refs: [A, B], index: 1 }, false)
  await button(second, 'Save to gallery')!.props.onPress()
  assert.deepEqual(plain(viewer.saved[1]), { mime: 'image/jpeg', data: 'BBB', name: 'second.jpg' })
  await button(second, 'Share')!.props.onPress()
  assert.deepEqual(plain(viewer.shared), [{ mime: 'image/jpeg', data: 'BBB', name: 'second.jpg' }])
  // And the page on screen is the second photo's original, not its preview; the page beside
  // it keeps its preview, as a page that is not open does.
  const shown = pressablesOf(second).flatMap(node => node.children).filter(isElement).filter(node => node.type === 'Image')
  assert.deepEqual(shown.map(node => node.props.source.uri), ['data:image/png;base64,PREVIEW-A', 'data:image/jpeg;base64,BBB'])
})
