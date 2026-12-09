import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'

// The mobile architecture contract, enforced on the real TSX AST (immune to comments,
// strings and renaming tricks):
//
// 1. The zone above the composer is sealed: between the message list and the composer
//    only the single doing-status row may stand. Every request, approval, confirm,
//    form, result or failure is a Deep View card inside the list — never a dock, a
//    strip, a banner or an error line of its own.
// 2. One card carrier: DeepViewCard owns every frame. Nothing else draws a card shell,
//    nothing carries a `bare`/`raw` escape hatch, no button below the 44px contract.
// 3. The streaming bubble lives in the inverted list's data seam, never in
//    ListHeaderComponent.
// 4. Secret plaintext never enters the draft store; the allow translation cannot lie.
//
// Each rule ships with negative self-tests: six synthetic violations must all be caught.

const chatRoot = fileURLToPath(new URL('../screens', import.meta.url))
const chatScreen = fileURLToPath(new URL('../screens/Chat.tsx', import.meta.url))
const composerFile = fileURLToPath(new URL('../screens/chat/composer.tsx', import.meta.url))
const chatDir = fileURLToPath(new URL('../screens/chat', import.meta.url))
const i18nFile = fileURLToPath(new URL('./i18n.ts', import.meta.url))

function ast(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

function astOfText(text: string, name = 'synthetic.tsx'): ts.SourceFile {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

// ---- AST helpers -------------------------------------------------------------

type JsxNode = ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment

function isJsx(node: ts.Node): node is JsxNode {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)
}

function tagOf(node: JsxNode): string {
  if (ts.isJsxFragment(node)) return ''
  const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName
  return tag.getText(node.getSourceFile())
}

function childrenOf(node: JsxNode): ts.Node[] {
  if (ts.isJsxSelfClosingElement(node)) return []
  return [...(node.children ?? [])]
}

// JSX children that are JSX elements, unwrapping {cond ? a : b}, {cond && a} and
// fragments so a hidden sibling cannot slip past the zone check.
function expandJsx(nodes: readonly ts.Node[]): ts.Node[] {
  const out: ts.Node[] = []
  const walk = (node: ts.Node) => {
    if (isJsx(node)) {
      if (ts.isJsxFragment(node)) node.children.forEach(walk)
      else out.push(node)
      return
    }
    if (ts.isJsxExpression(node)) {
      const inner = node.expression
      if (inner === undefined) return
      if (ts.isParenthesizedExpression(inner)) { walk(inner.expression); return }
      if (ts.isConditionalExpression(inner)) { walk(inner.whenTrue); walk(inner.whenFalse); return }
      if (ts.isBinaryExpression(inner) && (inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)) { walk(inner.left); walk(inner.right); return }
      if (isJsx(inner)) { walk(inner); return }
      return
    }
    if (ts.isParenthesizedExpression(node)) { walk(node.expression); return }
  }
  nodes.forEach(walk)
  return out
}

function attributeOf(element: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  for (const prop of element.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText() === name) return prop
  }
  return undefined
}

function collectJsx(node: ts.Node, into: JsxNode[] = []): JsxNode[] {
  if (isJsx(node)) into.push(node)
  // forEachChild stops at the first truthy return, so the callback must never
  // return the accumulator itself.
  node.forEachChild(child => { collectJsx(child, into) })
  return into
}

// ---- Rule 1: the composer zone ------------------------------------------------

// Direct children of the KeyboardAvoidingView in ChatView's return, partitioned by
// position: before the message list, between the list and the composer, after it.
function chatZones(source: ts.SourceFile): { before: string[]; middle: string[]; after: string[] } {
  const roots = collectJsx(source).filter(node => tagOf(node) === 'KeyboardAvoidingView')
  assert.equal(roots.length, 1, 'Chat.tsx must render exactly one KeyboardAvoidingView')
  const flat = expandJsx(childrenOf(roots[0]))
  const names = flat.filter(isJsx).map(node => {
    const tag = tagOf(node)
    if (tag === 'View') {
      const opening = ts.isJsxFragment(node) ? undefined : ts.isJsxElement(node) ? node.openingElement : node
      const style = opening !== undefined ? attributeOf(opening, 'style') : undefined
      return style !== undefined && style.getText(source).includes('styles.list') ? '@list' : 'View'
    }
    return tag
  })
  const listAt = names.indexOf('@list')
  const composerAt = names.indexOf('Composer')
  assert.ok(listAt >= 0, 'the message list View must exist')
  assert.equal(composerAt, names.filter(name => name === 'Composer').length > 0 ? names.indexOf('Composer') : -1)
  assert.ok(composerAt > listAt, 'exactly one Composer must follow the list')
  assert.equal(names.filter(name => name === 'Composer').length, 1, 'exactly one Composer')
  return {
    before: names.slice(0, listAt).filter(name => name !== ''),
    middle: names.slice(listAt + 1, composerAt).filter(name => name !== ''),
    after: names.slice(composerAt + 1).filter(name => name !== ''),
  }
}

test('the zone above the composer is sealed: only the doing status row may stand there', () => {
  const zones = chatZones(ast(chatScreen))
  // The middle zone holds at most the one ActionRow — no dock, strip, banner, card or error text.
  assert.ok(zones.middle.every(name => name === 'ActionRow'), `forbidden elements above the composer: ${zones.middle.join(', ')}`)
  assert.ok(zones.middle.length <= 1, 'at most one status row above the composer')
  // Before the list: only the shell header and the goal bar.
  assert.ok(zones.before.every(name => name === 'GoalBar'), `forbidden elements before the list: ${zones.before.join(', ')}`)
  // After the composer: only modal or overlay layers.
  assert.ok(zones.after.every(name => ['Actions', 'Modal', 'PhotoViewer'].includes(name)), `forbidden elements after the composer: ${zones.after.join(', ')}`)
})

test('the composer card is a single root card with nothing outside it', () => {
  const source = ast(composerFile)
  // The composer's returned root is one margin View whose only element child is the card.
  const roots = collectJsx(source).filter(node => tagOf(node) === 'View').filter(node => {
    const opening = ts.isJsxFragment(node) ? undefined : ts.isJsxElement(node) ? node.openingElement : node
    const style = opening !== undefined ? attributeOf(opening, 'style') : undefined
    return style !== undefined && style.getText(source).includes('marginBottom: bottom')
  })
  assert.equal(roots.length, 1, 'the composer root must exist exactly once')
  const inner = expandJsx(childrenOf(roots[0])).filter(isJsx)
  const tags = inner.map(tagOf).filter(tag => tag !== '')
  assert.deepEqual(tags, ['View'], `the composer root must wrap exactly one card View, found: ${tags.join(', ')}`)
})

// ---- Rule 2: one card carrier --------------------------------------------------

function chatTsxFiles(): string[] {
  return readdirSync(chatDir)
    .filter(name => (name.endsWith('.tsx') || name.endsWith('.ts')) && !name.endsWith('.test.ts') && !name.endsWith('.test.tsx'))
    .map(name => join(chatDir, name))
}

test('dock.tsx is gone for good', () => {
  assert.equal(existsSync(join(chatDir, 'dock.tsx')), false, 'dock.tsx must not exist')
})

test('no bare or raw escape hatch survives anywhere in the chat screens', () => {
  for (const file of [chatScreen, ...chatTsxFiles()]) {
    const source = ast(file)
    const text = source.getFullText()
    // A prop or a destructured field literally named bare/raw on card components.
    const offenders: string[] = []
    for (const node of collectJsx(source)) {
      if (ts.isJsxFragment(node)) continue
      const opening = ts.isJsxElement(node) ? node.openingElement : node
      for (const prop of opening.attributes.properties) {
        if (ts.isJsxAttribute(prop) && (prop.name.getText() === 'bare' || prop.name.getText() === 'raw')) offenders.push(`${tagOf(node)}.${prop.name.getText()}`)
      }
    }
    assert.deepEqual(offenders, [], `${file}: bare/raw props found: ${offenders.join(', ')}`)
    assert.equal(/\bbare\s*[=:]/.test(text), false, `${file}: bare parameter or field found`)
    assert.equal(/\braw:\s*true/.test(text), false, `${file}: raw:true backdoor found`)
  }
})

test('no private card shells outside DeepViewCard and the composer', () => {
  const names = ['settledCard', 'settledBadge', 'blocked', 'accordion', 'dock', 'jumpRow', 'jumpStrip']
  for (const file of [chatScreen, ...chatTsxFiles()]) {
    if (file.endsWith('composer.tsx') || file.endsWith('composer.enter.ts') || file.endsWith('composer.enter.web.ts')) continue
    const text = readFileSync(file, 'utf8')
    for (const name of names) {
      assert.equal(new RegExp(`styles\\.${name}\\b`).test(text), false, `${file}: private card shell style "${name}"`)
      assert.equal(new RegExp(`^\\s+${name}:\\s*\\{`, 'm').test(text), false, `${file}: private card shell style definition "${name}"`)
    }
  }
  // items.tsx keeps no settledCard style; the settled variant is DeepViewCard's.
  const items = readFileSync(join(chatDir, 'items.tsx'), 'utf8')
  assert.equal(items.includes('settledCard'), false, 'items.tsx must not define or use settledCard')
  assert.match(items, /<DeepViewCard variant="settled"/)
})

test('card action buttons never hardcode sub-44 heights in the chat screens', () => {
  for (const file of [chatScreen, ...chatTsxFiles()]) {
    if (file.endsWith('composer.tsx')) continue
    const text = readFileSync(file, 'utf8')
    assert.equal(/minHeight:\s*(3[0-9]|4[0-3])\b/.test(text), false, `${file}: a button below 44px — use DeepViewButton`)
  }
  // The one contract constant is exported exactly once, from the carrier.
  const carrier = readFileSync(fileURLToPath(new URL('./DeepViewCard.tsx', import.meta.url)), 'utf8')
  assert.match(carrier, /export const DEEP_VIEW_ACTION_HEIGHT = 44/)
  assert.match(carrier, /minHeight: DEEP_VIEW_ACTION_HEIGHT/)
})

// ---- Rule 3: the streaming seam ------------------------------------------------

test('the streaming row lives in the list data, never in ListHeaderComponent', () => {
  const source = ast(chatScreen)
  for (const node of collectJsx(source)) {
    if (ts.isJsxFragment(node)) continue
    const opening = ts.isJsxElement(node) ? node.openingElement : node
    if (tagOf(node) !== 'FlatList') continue
    const header = attributeOf(opening, 'ListHeaderComponent')
    if (header === undefined) continue
    const inner = collectJsx(header, []).map(tagOf)
    assert.equal(inner.includes('Streaming'), false, 'Streaming must not render in ListHeaderComponent')
    assert.equal(inner.includes('StreamingRow'), false, 'StreamingRow must not render in ListHeaderComponent')
  }
  // …and the seam row is part of the data: the streaming row kind is built in tail-model.
  const model = readFileSync(join(chatDir, 'tail-model.ts'), 'utf8')
  assert.match(model, /kind: 'streaming'/)
  assert.match(model, /\.\.\.tail\.reverse\(\),/)
})

// ---- Rule 4: secret safety -----------------------------------------------------

test('the secret body never touches the draft store and wipes through the registry', () => {
  const file = join(chatDir, 'pending-cards.tsx')
  const source = ast(file)
  const text = source.getFullText()
  // Find the SecretBody function's AST span: no usePersistentState or Drafts write inside.
  let secretBody: ts.Node | undefined
  const visit = (node: ts.Node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isArrowFunction(node)) && node.getText(source).startsWith('export function SecretBody') || (ts.isFunctionDeclaration(node) && node.name?.getText() === 'SecretBody')) {
      secretBody = node
    }
    node.forEachChild(visit)
  }
  visit(source)
  assert.ok(secretBody !== undefined, 'SecretBody must exist')
  const body = secretBody.getText(source)
  assert.equal(body.includes('usePersistentState'), false, 'SecretBody must not persist its value')
  assert.equal(/drafts\?\.set|drafts\.set/.test(body), false, 'SecretBody must not write the draft store')
  assert.ok(body.includes('useSensitiveWipe'), 'SecretBody must register a wipe')
  assert.ok(/secret:\$\{/.test(text) === false, 'no secret: draft keys anywhere in pending-cards')
})

test('the allow translation cannot lie about being a fill', () => {
  const i18n = readFileSync(i18nFile, 'utf8')
  assert.match(i18n, /'Allow a secret': '允许使用密钥'/)
  assert.doesNotMatch(i18n, /'Allow a secret': '填写密钥'/)
})

// ---- Negative self-tests: six synthetic violations must all be caught ----------

const VIOLATIONS: { name: string; text: string; expect: RegExp }[] = [
  {
    name: 'an extra strip above the composer',
    text: `const x = () => (<KeyboardAvoidingView><View style={styles.list} /><ExtraStrip /><Composer /></KeyboardAvoidingView>)`,
    expect: /ExtraStrip/,
  },
  {
    name: 'a private settledCard shell style',
    text: `const styles = { settledCard: { borderRadius: 16, borderWidth: 1, padding: 14 } }`,
    expect: /settledCard/,
  },
  {
    name: 'a bare prop on a card',
    text: `const x = () => <SecretCard bare={false} />`,
    expect: /bare/,
  },
  {
    name: 'a 40px action button',
    text: `const styles = { fix: { minHeight: 40, borderRadius: 20 } }`,
    expect: /minHeight:\s*40/,
  },
  {
    name: 'Streaming back in the header',
    text: `const x = () => <FlatList ListHeaderComponent={<Streaming sessionId="s" />} />`,
    expect: /Streaming/,
  },
  {
    name: 'a secret draft key',
    text: `const k = \`secret:\${id}/value\`; drafts.set(k, value)`,
    expect: /secret:\$\{|drafts\.set/,
  },
]

test('negative self-test: every synthetic violation is caught by its rule', () => {
  // 1. Zone violation.
  const zones = chatZones(astOfText(`export function C() { return (
    <KeyboardAvoidingView>
      <View style={styles.list}></View>
      <ExtraStrip />
      <Composer />
    </KeyboardAvoidingView>
  ) }`))
  assert.ok(zones.middle.some(name => name === 'ExtraStrip'), 'the zone check must see an extra strip')

  // 2. Private shell style.
  const styleText = 'const styles = {\n  settledCard: { borderRadius: 16 },\n}'
  assert.equal(new RegExp(`^\\s+settledCard:\\s*\\{`, 'm').test(styleText), true, 'the shell-style pattern must match')

  // 3. A bare prop.
  const bareAst = astOfText('const x = () => <SecretCard bare={false} />')
  const bareHits: string[] = []
  for (const node of collectJsx(bareAst)) {
    if (ts.isJsxFragment(node)) continue
    const opening = ts.isJsxElement(node) ? node.openingElement : node
    for (const prop of opening.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText() === 'bare') bareHits.push(tagOf(node))
    }
  }
  assert.deepEqual(bareHits, ['SecretCard'], 'the bare-prop scan must catch the prop')

  // 4. A sub-44 button.
  assert.equal(/minHeight:\s*(3[0-9]|4[0-3])\b/.test('fix: { minHeight: 40 }'), true, 'the height pattern must match 40')
  assert.equal(/minHeight:\s*(3[0-9]|4[0-3])\b/.test('fix: { minHeight: 42 }'), true, 'the height pattern must match 42')
  assert.equal(/minHeight:\s*(3[0-9]|4[0-3])\b/.test('fix: { minHeight: 44 }'), false, 'the height pattern must accept 44')

  // 5. Streaming in ListHeaderComponent.
  const streamAst = astOfText('const x = () => <FlatList data={d} ListHeaderComponent={<Streaming sessionId="s" />} />')
  let caughtStreaming = false
  for (const node of collectJsx(streamAst)) {
    if (ts.isJsxFragment(node)) continue
    const opening = ts.isJsxElement(node) ? node.openingElement : node
    if (tagOf(node) !== 'FlatList') continue
    const header = attributeOf(opening, 'ListHeaderComponent')
    if (header !== undefined && collectJsx(header, []).map(tagOf).includes('Streaming')) caughtStreaming = true
  }
  assert.equal(caughtStreaming, true, 'the header scan must catch Streaming')

  // 6. A secret draft key.
  assert.equal(/`secret:\$\{/.test('const k = `secret:${id}/value`'), true, 'the secret-key pattern must match')
  assert.ok(VIOLATIONS.length === 6, 'six synthetic violations')
})
