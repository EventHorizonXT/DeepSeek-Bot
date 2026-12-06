import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { MAX_PHOTO_BYTES, photoFromDataUri, photoUri } from '../../team/photo-bytes.ts'

const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
const compile = (code: string) => ts.transpileModule(code, { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText
const isElement = (node: unknown): node is { type: unknown; props: Record<string, any>; children: unknown[] } =>
  typeof node === 'object' && node !== null && 'type' in (node as object)
const textsOf = (node: unknown): string[] => (isElement(node) ? node.children.flatMap(child => textsOf(child)) : typeof node === 'string' ? [node] : [])
const pressablesOf = (node: unknown): { type: unknown; props: Record<string, any>; children: unknown[] }[] =>
  isElement(node) ? [node, ...node.children.flatMap(pressablesOf)] : []
// The innermost button with that label: the viewer wraps everything in a Pressable that closes it.
const button = (tree: unknown, label: string) =>
  pressablesOf(tree).filter(node => node.type === 'Pressable' && textsOf(node).includes(label)).at(-1)
const imagesOf = (node: unknown): { props: Record<string, any> }[] =>
  isElement(node) ? (node.type === 'Image' ? [node] : node.children.flatMap(imagesOf)) : []
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

// The real MarkdownImage with the real action bar and the real byte check, opened and tapped.
function mountMarkdownImage() {
  const markdown = source('./markdown.tsx')
  const image = markdown.slice(markdown.indexOf('const MD_IMAGE_TTL_MS = '), markdown.indexOf('\nfunction HScroll('))
  const actions = source('./photo-actions.tsx')
  const bar = actions.slice(actions.indexOf('function PhotoActions('), actions.indexOf('\nconst styles ='))
  const saved: unknown[] = []
  const shared: unknown[] = []
  const stores = new Map<string, { states: unknown[]; effects: { deps?: unknown[]; cleanup?: () => void }[] }>()
  let current: { store: { states: unknown[]; effects: { deps?: unknown[]; cleanup?: () => void }[] }; cursor: number; effectCursor: number; pending: (() => void)[] } | undefined
  const hooks = {
    useState(init: unknown) {
      const store = current!.store
      const index = current!.cursor
      current!.cursor += 1
      if (!(index in store.states)) store.states[index] = typeof init === 'function' ? (init as () => unknown)() : init
      return [store.states[index], (next: unknown) => { store.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(store.states[index]) : next }]
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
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
    useCallback: (fn: unknown) => fn,
    useRef: (init: unknown) => {
      const store = current!.store
      const index = current!.cursor
      current!.cursor += 1
      if (!(index in store.states)) store.states[index] = { current: init }
      return store.states[index]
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
    for (const run of pending.splice(0)) run()
    return rendered
  }
  const team = { call: async () => { throw new Error('no computer call in this test') } }
  const screen = runInNewContext(`${compile(bar)}\n${compile(image).replace(/^export /gm, '')}\n({ MarkdownImage })`, {
    React: { createElement },
    ...hooks,
    Image: 'Image',
    Linking: { openURL: async () => {} },
    Modal: 'Modal',
    Pressable: 'Pressable',
    Text: 'Text',
    View: 'View',
    SvgXml: 'SvgXml',
    useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
    useTeam: () => team,
    Haptics: { notificationAsync: async () => {}, NotificationFeedbackType: { Success: 'success', Error: 'error' } },
    StyleSheet: { create: (styles: unknown) => styles },
    radius: { pill: 999 },
    typeScale: { small: {}, settingsRow: {}, caption: {} },
    styles: { imgFallback: {}, imgFrame: {}, imgViewer: {}, imgClose: {}, actions: {}, row: {}, action: {}, label: {}, status: {} },
    t: (key: string) => key,
    canSaveToGallery: () => true,
    photoUnavailable: (photo: { mime: string }) => (['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/bmp', 'image/avif'].includes(photo.mime.toLowerCase()) ? undefined : 'This image format cannot be saved or shared'),
    saveImageToGallery: async (photo: unknown) => { saved.push(photo) },
    shareImage: async (photo: unknown) => { shared.push(photo) },
    saveFailure: () => 'Could not save this photo to the gallery',
    photoFromDataUri,
    photoUri,
  }) as { MarkdownImage: (props: unknown) => unknown }
  const props = (href: string) => ({ href, alt: 'chart', p: {}, ink: { text: '', muted: '', line: '', fill: '', bg: '' } })
  return {
    saved,
    shared,
    render: (href: string) => renderNode(createElement(screen.MarkdownImage, props(href))),
    // The tap on the image in the text, which opens the viewer.
    open: (tree: unknown) => pressablesOf(tree).find(node => node.props.accessibilityRole === 'imagebutton')!.props.onPress(),
  }
}

// Open the viewer of an image and hand back what it shows.
function openViewer(href: string) {
  const chat = mountMarkdownImage()
  const tree = chat.render(href)
  chat.open(tree)
  return { chat, tree: chat.render(href) }
}

test('a data image in the text is shown, saved and shared as one set of bytes', async () => {
  const { chat, tree } = openViewer('data:image/png;base64,QUJD')
  await button(tree, 'Save to gallery')!.props.onPress()
  await button(tree, 'Share')!.props.onPress()
  // No name of its own: the gallery makes one from the type.
  assert.deepEqual(plain(chat.saved), [{ mime: 'image/png', data: 'QUJD' }])
  assert.deepEqual(plain(chat.shared), [{ mime: 'image/png', data: 'QUJD' }])
  const shown = photoUri({ mime: 'image/png', data: 'QUJD' })
  assert.deepEqual(imagesOf(tree).map(node => node.props.source.uri), [shown, shown])
})

test('a data image whose base64 is empty, malformed or undecodable says so and offers nothing', async () => {
  // `QQ=` carries padding already, so it is taken as it is: three characters are not base64.
  for (const bytes of ['', '   ', '\n\t', '=', 'A', 'Q=JD', '====', 'QUJD=', 'QQ=', '*not base64*']) {
    const { chat, tree } = openViewer(`data:image/png;base64,${bytes}`)
    assert.ok(textsOf(tree).includes('This image cannot be saved or shared'), JSON.stringify(bytes))
    assert.equal(button(tree, 'Save to gallery'), undefined, JSON.stringify(bytes))
    assert.equal(button(tree, 'Share'), undefined, JSON.stringify(bytes))
    assert.deepEqual(chat.saved, [])
    assert.deepEqual(chat.shared, [])
  }
})

test('a data image with no padding, and one padded as it should be, are both kept', async () => {
  for (const bytes of ['QQ', 'QQ==']) {
    const { chat, tree } = openViewer(`data:image/png;base64,${bytes}`)
    await button(tree, 'Save to gallery')!.props.onPress()
    assert.deepEqual(plain(chat.saved), [{ mime: 'image/png', data: 'QQ==' }], JSON.stringify(bytes))
  }
})

test('a data image too large to keep, and one that is not a format the phone hands on, say so and offer nothing', async () => {
  const over = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((MAX_PHOTO_BYTES + 1) / 3) * 4)
  let { chat, tree } = openViewer(over)
  assert.ok(textsOf(tree).includes('This image is too large to keep'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)

  // A base64 SVG is a real photo to the reader, and one the phone cannot hand on.
  ;({ chat, tree } = openViewer('data:image/svg+xml;base64,PHN2Zy8+'))
  assert.ok(textsOf(tree).includes('This image format cannot be saved or shared'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)
  assert.deepEqual(chat.saved, [])
  assert.deepEqual(chat.shared, [])
})

test('an image behind a link is shown as the link, and says the phone cannot keep it', () => {
  const href = 'https://example.com/charts/shot.jpg?size=2'
  const { chat, tree } = openViewer(href)
  assert.ok(textsOf(tree).includes('An image from a link cannot be saved or shared'))
  assert.equal(button(tree, 'Save to gallery'), undefined)
  assert.equal(button(tree, 'Share'), undefined)
  assert.deepEqual(imagesOf(tree).map(node => node.props.source.uri), [href, href])
  assert.deepEqual(chat.saved, [])
  assert.deepEqual(chat.shared, [])
})
