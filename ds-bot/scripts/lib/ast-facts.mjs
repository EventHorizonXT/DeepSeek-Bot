// One-pass AST facts for the UI architecture guard.
//
// A single acorn parse per file produces every fact the guard checks need:
// imports (with original names, so aliases cannot hide a carrier), local
// string/number bindings, element (`h(...)` / `createElement(...)`) calls
// with resolvable prop values, `setAttribute('role', ...)` writes, string
// literals and numeric `zIndex` specks. Checks in `ui-architecture-guard.mjs`
// only filter these facts, so a file is parsed exactly once per scan.
//
// Static evaluation is deliberately small but sound for the shapes the
// codebase actually writes: literals, no-interpolation templates, `+`
// concatenation, literal ternary/logical branches, one-level local `const`
// string bindings, computed literal keys (`['role']`), spread object
// literals and `Array.join`. Anything unresolvable yields `null` (unknown)
// rather than a guess; unresolvable classNames are reported as a
// `dynamicClassNames` audit count instead of being silently waved through.
import { parseModule, unwrapExpr, walkAst } from './acorn.mjs'

const MAX_SET = 16

const isCreateElementName = name => name === 'h' || name === 'createElement'

function memberName(node) {
  const n = unwrapExpr(node)
  if (!n || n.type !== 'MemberExpression') return null
  if (!n.computed && n.property.type === 'Identifier') return n.property.name
  return staticStrings(n.property)?.values().next().value ?? null
}

// --- static string evaluation ---------------------------------------------
// Returns a Set of every string `node` may evaluate to, or null when the
// value cannot be proven static. `resolveIdent(name)` supplies local const
// string bindings.
export function staticStrings(node, resolveIdent = () => null, depth = 0) {
  if (!node || depth > 8) return null
  const n = unwrapExpr(node)
  if (!n) return null
  if (n.type === 'Literal') return typeof n.value === 'string' ? new Set([n.value]) : null
  if (n.type === 'Identifier') {
    if (n.name === 'undefined') return new Set([''])
    return resolveIdent(n.name)
  }
  if (n.type === 'TemplateLiteral') {
    let parts = ['']
    for (let i = 0; i < n.quasis.length; i += 1) {
      const cooked = n.quasis[i].value.cooked ?? n.quasis[i].value.raw
      parts = parts.map(p => p + cooked)
      if (i < n.expressions.length) {
        const inner = staticStrings(n.expressions[i], resolveIdent, depth + 1)
        if (!inner) return null
        const next = []
        for (const p of parts) for (const v of inner) next.push(p + v)
        if (next.length > MAX_SET) return null
        parts = [...new Set(next)]
      }
    }
    return new Set(parts)
  }
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const left = staticStrings(n.left, resolveIdent, depth + 1)
    const right = staticStrings(n.right, resolveIdent, depth + 1)
    if (!left || !right) return null
    const out = new Set()
    for (const a of left) for (const b of right) out.add(a + b)
    return out.size <= MAX_SET ? out : null
  }
  if (n.type === 'ConditionalExpression') {
    const a = staticStrings(n.consequent, resolveIdent, depth + 1)
    const b = staticStrings(n.alternate, resolveIdent, depth + 1)
    if (!a && !b) return null
    return new Set([...(a ?? []), ...(b ?? [])])
  }
  if (n.type === 'LogicalExpression') {
    if (n.operator === '&&') return staticStrings(n.right, resolveIdent, depth + 1)
    if (n.operator === '||' || n.operator === '??') {
      const a = staticStrings(n.left, resolveIdent, depth + 1)
      const b = staticStrings(n.right, resolveIdent, depth + 1)
      if (!a && !b) return null
      return new Set([...(a ?? []), ...(b ?? [])])
    }
  }
  if (n.type === 'CallExpression') {
    // `[..., ...].join(sep)` and `[...].join(' ')` className builders.
    const callee = unwrapExpr(n.callee)
    if (callee?.type === 'MemberExpression' && memberName(callee) === 'join' && callee.object.type === 'ArrayExpression') {
      const sepSet = n.arguments[0] ? staticStrings(n.arguments[0], resolveIdent, depth + 1) : new Set([','])
      if (!sepSet) return null
      let parts = ['']
      for (const el of callee.object.elements) {
        if (!el) continue
        const inner = staticStrings(el, resolveIdent, depth + 1)
        if (!inner) return null
        const next = []
        for (const p of parts) for (const v of inner) for (const s of sepSet) next.push(p === '' ? v : p + s + v)
        if (next.length > MAX_SET) return null
        parts = [...new Set(next)]
      }
      return new Set(parts)
    }
  }
  return null
}

// Possible className branch strings (one string per branch). Templates with
// interpolations keep their static fragments joined by a space so tokens
// like `bt-q` in `` `bt-q ${x}` `` are still seen; fully dynamic values
// return null.
export function classBranches(node, resolveIdent = () => null, depth = 0) {
  if (!node || depth > 8) return null
  const n = unwrapExpr(node)
  if (!n) return null
  const exact = staticStrings(n, resolveIdent, depth)
  if (exact) return [...exact]
  if (n.type === 'ConditionalExpression') {
    const a = classBranches(n.consequent, resolveIdent, depth + 1)
    const b = classBranches(n.alternate, resolveIdent, depth + 1)
    if (!a && !b) return null
    return [...(a ?? []), ...(b ?? [])]
  }
  if (n.type === 'LogicalExpression') {
    if (n.operator === '&&') {
      const right = classBranches(n.right, resolveIdent, depth + 1)
      return right ? ['', ...right] : null
    }
    if (n.operator === '||' || n.operator === '??') {
      const a = classBranches(n.left, resolveIdent, depth + 1)
      const b = classBranches(n.right, resolveIdent, depth + 1)
      if (!a && !b) return null
      return [...(a ?? []), ...(b ?? [])]
    }
  }
  if (n.type === 'TemplateLiteral') {
    return [n.quasis.map(q => q.value.cooked ?? q.value.raw).join(' ')]
  }
  if (n.type === 'ArrayExpression') {
    let parts = ['']
    for (const el of n.elements) {
      if (!el) continue
      const branches = classBranches(el, resolveIdent, depth + 1)
      if (!branches) return null
      const next = []
      for (const p of parts) for (const v of branches) next.push(p === '' ? v : `${p} ${v}`)
      if (next.length > MAX_SET) return null
      parts = [...new Set(next)]
    }
    return parts
  }
  if (n.type === 'Identifier') return resolveIdent(n.name) ? [...resolveIdent(n.name)] : null
  return null
}

function propKey(prop, resolveIdent) {
  if (!prop || prop.type !== 'Property') return null
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name
  const keys = staticStrings(prop.key, resolveIdent)
  return keys && keys.size === 1 ? [...keys][0] : null
}

// All values a props object may carry for `key`, plus whether the key is
// present at all (spread object literals are followed one level).
function propValues(propsNode, key, resolveIdent) {
  const n = unwrapExpr(propsNode)
  const values = new Set()
  let present = false
  let unknown = false
  const visit = (node) => {
    const obj = unwrapExpr(node)
    if (!obj) return
    if (obj.type !== 'ObjectExpression') { unknown = true; return }
    for (const prop of obj.properties) {
      if (prop.type === 'SpreadElement') { visit(prop.argument); continue }
      if (propKey(prop, resolveIdent) !== key) continue
      present = true
      const vals = staticStrings(prop.value, resolveIdent)
      if (vals) for (const v of vals) values.add(v)
      else unknown = true
    }
  }
  visit(n)
  return { values: [...values], present, unknown }
}

// --- JSX fallback ----------------------------------------------------------
// acorn core cannot parse JSX and `acorn-jsx` is not installed, so a source
// that fails to parse but contains JSX tags gets regex-extracted tag facts
// instead of a hard failure. A genuine syntax error (no JSX tags) still
// throws with the file name.
function jsxAttrValues(attrText, key) {
  const re = new RegExp(`\\b${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:'([^']*)'|"([^"]*)")\\s*\\})`, 'g')
  const out = []
  for (const m of attrText.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4])
  return out
}

function jsxFallbackFacts(text) {
  const elements = []
  let dynamicClassNames = 0
  for (const m of text.matchAll(/<([A-Za-z][\w.]*)\b([^<>]*?)\/?>/g)) {
    const [, tag, attrs] = m
    if (/className\s*=\s*\{/.test(attrs) && !jsxAttrValues(attrs, 'className').length) dynamicClassNames += 1
    elements.push({
      tag: tag.includes('.') ? null : tag,
      typeNames: [tag],
      roleValues: jsxAttrValues(attrs, 'role'),
      typeValues: jsxAttrValues(attrs, 'type'),
      classValues: jsxAttrValues(attrs, 'className'),
      classDynamic: /className\s*=\s*\{[^'"]/.test(attrs),
      carrierKeys: /\bmaskClassName\s*=/.test(attrs) ? ['maskClassName'] : [],
    })
  }
  for (const _match of text.matchAll(/\b(?:h|createElement)\(\s*['"]select['"]/g)) {
    void _match
    elements.push({ tag: 'select', typeNames: [], roleValues: [], typeValues: [], classValues: [], classDynamic: false, carrierKeys: [] })
  }
  return elements.length > 0 ? { elements, dynamicClassNames } : null
}

// --- main analysis ---------------------------------------------------------

export function analyze(file, text) {
  if (file.endsWith('.css')) {
    return { css: true, elements: [], imports: [], stringLiterals: [], identifierNames: new Set(), zIndexSpecks: [], dynamicClassNames: 0 }
  }
  let ast
  try {
    ast = parseModule(text, file)
  } catch (error) {
    const jsx = jsxFallbackFacts(text)
    if (!jsx) throw error
    return {
      css: false,
      elements: jsx.elements,
      imports: [],
      stringLiterals: [],
      identifierNames: new Set(),
      zIndexSpecks: [],
      dynamicClassNames: jsx.dynamicClassNames,
    }
  }

  const imports = [] // {local, imported, source}
  const importByLocal = new Map()
  const stringBindings = new Map() // name -> Set<string> | null
  const numberBindings = new Map() // name -> number
  const originBindings = new Map() // name -> Set<originalName>
  const identifierNames = new Set()
  const stringLiterals = []
  const zIndexSpecks = []

  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers) {
        const imported = spec.type === 'ImportNamespaceSpecifier'
          ? '*'
          : (spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported.name)
        const record = { local: spec.local.name, imported, source: node.source.value }
        imports.push(record)
        importByLocal.set(record.local, record)
      }
    } else if (node.type === 'Identifier') {
      identifierNames.add(node.name)
    } else if (node.type === 'Literal' && typeof node.value === 'string') {
      stringLiterals.push(node.value)
    } else if (node.type === 'TemplateLiteral') {
      stringLiterals.push(node.quasis.map(q => q.value.cooked ?? q.value.raw).join(' '))
    }
    return undefined
  })

  const resolveIdentStrings = name => stringBindings.get(name) ?? null
  // Two passes so `const a = 'x'; const b = a` and forward `let` reassignments
  // settle before facts are read. Union semantics: any assignment that may
  // flow into a name contributes (fail-closed over-approximation).
  for (let pass = 0; pass < 3; pass += 1) {
    walkAst(ast, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const name = node.id.name
        const strings = staticStrings(node.init, resolveIdentStrings)
        if (strings) {
          const prev = stringBindings.get(name)
          stringBindings.set(name, prev ? new Set([...prev, ...strings]) : strings)
        }
        const init = unwrapExpr(node.init)
        if (init?.type === 'Literal' && typeof init.value === 'number') numberBindings.set(name, init.value)
        const origins = new Set()
        const collectOrigin = (n) => {
          const e = unwrapExpr(n)
          if (!e) return
          if (e.type === 'Identifier') {
            const imp = importByLocal.get(e.name)
            if (imp) origins.add(imp.imported)
            for (const o of originBindings.get(e.name) ?? []) origins.add(o)
            origins.add(e.name)
          } else if (e.type === 'CallExpression' && memberName(e.callee) === 'bind') {
            collectOrigin(unwrapExpr(e.callee).object)
          } else if (e.type === 'ConditionalExpression') {
            collectOrigin(e.consequent); collectOrigin(e.alternate)
          }
        }
        collectOrigin(node.init)
        if (origins.size > 0) {
          const prev = originBindings.get(name)
          originBindings.set(name, prev ? new Set([...prev, ...origins]) : origins)
        }
      } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
        const name = node.left.name
        const strings = staticStrings(node.right, resolveIdentStrings)
        if (strings) {
          const prev = stringBindings.get(name)
          stringBindings.set(name, prev ? new Set([...prev, ...strings]) : strings)
        }
        const right = unwrapExpr(node.right)
        if (right?.type === 'Literal' && typeof right.value === 'number') numberBindings.set(name, right.value)
        if (right?.type === 'Identifier') {
          const imp = importByLocal.get(right.name)
          const origins = new Set(originBindings.get(name) ?? [])
          if (imp) origins.add(imp.imported)
          for (const o of originBindings.get(right.name) ?? []) origins.add(o)
          origins.add(right.name)
          originBindings.set(name, origins)
        }
      }
      return undefined
    })
  }

  const resolveTypeName = (node) => {
    const n = unwrapExpr(node)
    if (!n) return []
    if (n.type === 'Identifier') {
      const imp = importByLocal.get(n.name)
      const names = new Set([n.name])
      if (imp) names.add(imp.imported)
      for (const o of originBindings.get(n.name) ?? []) names.add(o)
      return [...names]
    }
    if (n.type === 'MemberExpression') {
      const prop = memberName(n)
      return prop ? [prop] : []
    }
    return []
  }

  const elements = []
  let dynamicClassNames = 0
  const roleValuesAll = []

  walkAst(ast, (node) => {
    if (node.type === 'CallExpression') {
      const callee = unwrapExpr(node.callee)
      const isElement = callee && (
        (callee.type === 'Identifier' && (isCreateElementName(callee.name) || importByLocal.get(callee.name)?.imported === 'createElement'))
        || (callee.type === 'MemberExpression' && memberName(callee) === 'createElement')
      )
      if (isElement && node.arguments.length >= 2) {
        const [typeNode, propsNode] = node.arguments
        const tagValues = staticStrings(typeNode, resolveIdentStrings)
        const tag = tagValues && tagValues.size === 1 ? [...tagValues][0] : null
        const role = propValues(propsNode, 'role', resolveIdentStrings)
        const type = propValues(propsNode, 'type', resolveIdentStrings)
        const carrierKeys = ['maskClassName', 'scrimClassName'].filter(k => propValues(propsNode, k, resolveIdentStrings).present)
        const layer = propValues(propsNode, 'layer', resolveIdentStrings)
        const classNode = (() => {
          const p = unwrapExpr(propsNode)
          if (!p || p.type !== 'ObjectExpression') return null
          for (const prop of p.properties) {
            if (prop.type === 'Property' && propKey(prop, resolveIdentStrings) === 'className') return prop.value
            if (prop.type === 'SpreadElement') {
              const inner = propValues(prop.argument, 'className', resolveIdentStrings)
              if (inner.present) return prop.argument
            }
          }
          return null
        })()
        const branches = classNode && unwrapExpr(classNode).type === 'ObjectExpression'
          ? (propValues(classNode, 'className', resolveIdentStrings).values.length
            ? propValues(classNode, 'className', resolveIdentStrings).values
            : null)
          : (classNode ? classBranches(classNode, resolveIdentStrings) : null)
        if (classNode && !branches) dynamicClassNames += 1
        elements.push({
          tag,
          typeNames: resolveTypeName(typeNode),
          roleValues: role.values,
          typeValues: type.values,
          classValues: branches ?? [],
          classDynamic: branches === null && classNode !== null,
          carrierKeys,
          layerValues: layer.values,
        })
      }
      if (callee?.type === 'MemberExpression' && memberName(callee) === 'setAttribute') {
        const keyVals = staticStrings(node.arguments[0], resolveIdentStrings)
        if (keyVals?.has('role')) {
          const vals = staticStrings(node.arguments[1], resolveIdentStrings)
          if (vals) roleValuesAll.push(...vals)
        }
      }
    }
    if (node.type === 'ObjectExpression') {
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue
        const key = propKey(prop, resolveIdentStrings)
        if (key !== 'zIndex' && key !== 'z-index') continue
        const v = unwrapExpr(prop.value)
        let num = null
        if (v?.type === 'Literal' && typeof v.value === 'number') num = v.value
        else if (v?.type === 'Identifier') num = numberBindings.get(v.name) ?? null
        if (num !== null && num >= 45) zIndexSpecks.push(`zIndex:${num}`)
      }
    }
    return undefined
  })

  return {
    css: false,
    elements,
    imports,
    stringLiterals,
    identifierNames,
    zIndexSpecks,
    dynamicClassNames,
    roleValuesAll,
    importByLocal,
    originBindings,
    stringBindings,
  }
}
