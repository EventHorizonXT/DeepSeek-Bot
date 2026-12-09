// Guards DS Bot's canonical UI carrier architecture across `ds-bot/src/client/` and `app/ui/src/`.
// Every product interaction family must compose from `ds-bot/src/client/ui/`:
//   - Top surfaces / notices   -> `ui/island.js`           (DynamicIsland, IslandNotice, IslandPod, IslandPanel, IslandPager)
//   - Every request card       -> `ui/deep-view.js`        (DeepView, DeepViewRow, BlueprintSlot; `deep-view-blueprint.js` wires show_view)
//   - Declarative card blocks  -> `ui/deep-view-blocks.js` (DeepViewOptions, DeepViewFields, DeepViewCode, DeepViewDiff, DeepViewActions, DeepViewFileRows)
//   - Continuous & stepped     -> `ui/slider.js`           (Slider)
//   - Centered modals          -> `ui/dialog.js`           (Dialog)
//   - Anchored popovers/menus  -> `ui/popover.js`          (PopoverMenu, useAnchoredMenu, useInlineMenu, Collapse)
//   - Settings & form controls -> `ui/controls.js`         (Switch, SwitchRow, SettingSection, SettingCard, SettingRow,
//                                                           Choice, SelectMenu, Segmented, InlineText, StatusAlert,
//                                                           EmptyState, SearchInput)
//
// `test/ui-architecture-debt.json` records legacy counts that predate the guard; the CI test
// fails when any file introduces a new violation, and when an existing one is removed without
// lowering the baseline:
//
//   node scripts/ui-architecture-guard.mjs          prints current findings
//   node scripts/ui-architecture-guard.mjs --write  lowers test/ui-architecture-debt.json
//
// --write only lowers counts. Adding a new baseline entry must be done by hand so it shows in review.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = resolve(import.meta.dirname, '..')

function loadAcornOptional() {
  const repoDir = resolve(PLUGIN, '..')
  for (const anchor of [
    join(PLUGIN, 'package.json'),
    join(PLUGIN, 'dev', 'harness', 'package.json'),
    join(repoDir, 'app', 'package.json'),
  ]) {
    try {
      return createRequire(anchor)('acorn')
    } catch {
      // try next root
    }
  }
  return null
}

const acorn = loadAcornOptional()

function collectModuleSpecifiers(text) {
  if (acorn) {
    try {
      const ast = acorn.parse(text, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
      })
      const specs = []
      const walk = (node) => {
        if (!node || typeof node !== 'object') return
        if (
          (node.type === 'ImportDeclaration'
            || node.type === 'ExportNamedDeclaration'
            || node.type === 'ExportAllDeclaration')
          && node.source?.type === 'Literal'
          && typeof node.source.value === 'string'
        ) {
          specs.push(node.source.value)
        } else if (
          node.type === 'ImportExpression'
          && node.source?.type === 'Literal'
          && typeof node.source.value === 'string'
        ) {
          specs.push(node.source.value)
        } else if (
          node.type === 'ImportExpression'
          && node.source?.type === 'TemplateLiteral'
          && node.source.expressions.length === 0
          && node.source.quasis.length === 1
        ) {
          specs.push(node.source.quasis[0].value.cooked ?? node.source.quasis[0].value.raw ?? '')
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
          if (Array.isArray(v)) {
            for (const item of v) if (item && typeof item === 'object' && typeof item.type === 'string') walk(item)
          } else if (v && typeof v === 'object' && typeof v.type === 'string') {
            walk(v)
          }
        }
      }
      walk(ast)
      return specs
    } catch {
      // Fall through to multiline regex on partial snippet inputs in unit tests.
    }
  }
  const specs = []
  for (const m of text.matchAll(FORBIDDEN_DEEP_VIEW_IMPORTS_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? ''
    if (spec) specs.push(spec)
  }
  return specs
}
const REPO = resolve(PLUGIN, '..')
export const DEBT = join(PLUGIN, 'test', 'ui-architecture-debt.json')

const SCAN_ROOTS = [
  { prefix: 'ds-bot/src/client', dir: join(PLUGIN, 'src', 'client'), exts: ['.js'] },
  { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src'), exts: ['.js', '.css'] },
]

// Comments are not code. Strip JS/CSS line and block comments while preserving
// single-quoted, double-quoted, and template string literals (and URLs inside them).
export function stripComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  let state = 'code' // 'code' | 'single' | 'double' | 'template' | 'line' | 'block'
  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    if (state === 'line') {
      if (ch === '\n' || ch === '\r') {
        state = 'code'
        out += ch
      }
      i += 1
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        out += ' '
        i += 2
      } else {
        if (ch === '\n') out += '\n'
        i += 1
      }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out += ch
      if (ch === '\\' && i + 1 < n) {
        out += next
        i += 2
        continue
      }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code'
      }
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      state = 'line'
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      state = 'block'
      i += 2
      continue
    }
    if (ch === "'") state = 'single'
    else if (ch === '"') state = 'double'
    else if (ch === '`') state = 'template'
    out += ch
    i += 1
  }
  return out
}

const isUiCarrier = file => file.startsWith('ds-bot/src/client/ui/')
const DEEP_VIEW_CARRIERS = new Set([
  'ds-bot/src/client/ui/deep-view.js',
  'ds-bot/src/client/ui/deep-view-blocks.js',
])
const PURE_DEEP_VIEW_LAYER = new Set([
  'ds-bot/src/client/ui/deep-view.js',
  'ds-bot/src/client/ui/deep-view-blocks.js',
  'ds-bot/src/client/request-registry.js',
  'ds-bot/src/client/transcript-tail.js',
])
const FORBIDDEN_DEEP_VIEW_IMPORTS_RE = /\b(?:import|export)\s+[^;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const FORBIDDEN_SPECIFIER_RE = /^(?:deep-view(?:\/.*)?|(?:\.\.?\/)+(?:questions|secret-card|connectors|handoff-card|computer|model-menu|learning-card|btw|widget-cell|approval-card|deep-view-blueprint|plugin-tail)\.js)$/

const SWITCH_RE = /\brole\s*:\s*['"]switch['"]|(?<!\[)\brole=["']switch["']/g
const SLIDER_RE = /\btype\s*:\s*['"]range['"]|(?<!\[)\btype=["']range["']|\brole\s*:\s*['"]slider['"]|(?<!\[)\brole=["']slider["']/g
const SELECT_RE = /\b(?:h|createElement)\(\s*['"]select['"]/g
const DIALOG_RE = /\brole\s*:\s*['"](?:dialog|alertdialog)['"]|(?<!\[)\brole=["'](?:dialog|alertdialog)["']/g
// Match JS className expressions (string literals, template literals, or ternaries) that build a bare raised/dock/settled card shell outside ui/deep-view*.js.
const CARD_SHELL_RE = /\bclassName\s*:[^\n;]*\b(bt-q-raised|bt-q-dock|bt-q-settled)\b/g
// One card: nothing outside ui/deep-view*.js reaches for the frame, a second card component, or bare
// `.bt-q` frame markup.
const CARD_COMPONENT_RE = /\b(ActionCard|SettledCard|WidgetCard|CardFrame|SettledFrame)\b/g
const CARD_FRAME_CLASS_RE = /\bclassName\s*:[^\n;]*?['"`\s](bt-q|dv-q|bt-mw-card|dsb-approval)(?=['"`\s])/g
// The answer buttons of a tool approval or app-access ask; only approval-card.js draws them.
const APPROVAL_ANSWER_RE = /\bt\(\s*['"](Allow once|Always allow|This time)['"]\s*\)/g
const TOP_BANNER_RE = /\bdsb-conn-banner\b|\bbt-top-banner\b/g
const COMPOSER_STATUS_DOCK_RE = /\b(TodoDock|ClassicGoalDock|dsb-todo-dock|dsb-goal-dock|data-todo-dock|data-goal-dock)\b/g
const CURVE_RE = /\bcubic-bezier\([^)]*\)/g

export const checks = {
  switches: (file, text) => (
    file === 'ds-bot/src/client/ui/controls.js' ? [] : [...text.matchAll(SWITCH_RE)].map(m => m[0].replace(/\s+/g, ''))
  ),
  sliders: (file, text) => (
    file === 'ds-bot/src/client/ui/slider.js' ? [] : [...text.matchAll(SLIDER_RE)].map(m => m[0].replace(/\s+/g, ''))
  ),
  selects: (file, text) => (
    file === 'ds-bot/src/client/ui/controls.js' ? [] : [...text.matchAll(SELECT_RE)].map(() => "h('select')")
  ),
  dialogs: (file, text) => (
    file === 'ds-bot/src/client/ui/dialog.js' ? [] : [...text.matchAll(DIALOG_RE)].map(m => (
      m[0].includes('alertdialog') ? "role:'alertdialog'" : "role:'dialog'"
    ))
  ),
  cards: (file, text) => {
    if (!file.endsWith('.js')) return []
    if (DEEP_VIEW_CARRIERS.has(file)) return []
    return [...text.matchAll(CARD_SHELL_RE)].map(m => m[1])
  },
  cardComponents: (file, text) => {
    if (!file.endsWith('.js')) return []
    if (DEEP_VIEW_CARRIERS.has(file)) return []
    return [...text.matchAll(CARD_COMPONENT_RE)].map(m => m[1])
  },
  cardFrames: (file, text) => {
    if (!file.endsWith('.js') || DEEP_VIEW_CARRIERS.has(file)) return []
    return [...text.matchAll(CARD_FRAME_CLASS_RE)].map(m => `className:'${m[1]}'`)
  },
  deepViewImports: (file, text) => {
    if (!file.endsWith('.js') || !PURE_DEEP_VIEW_LAYER.has(file)) return []
    const bad = []
    for (const spec of collectModuleSpecifiers(text)) {
      const bare = spec.split(/[?#]/)[0]
      if (FORBIDDEN_SPECIFIER_RE.test(bare)) bad.push(`import:'${bare}'`)
    }
    return bad
  },
  approvalCards: (file, text) => {
    if (!file.endsWith('.js') || file === 'ds-bot/src/client/approval-card.js') return []
    return [...text.matchAll(APPROVAL_ANSWER_RE)].map(m => m[1])
  },
  topBanners: (file, text) => (
    file === 'ds-bot/src/client/ui/island.js' ? [] : [...text.matchAll(TOP_BANNER_RE)].map(m => m[0])
  ),
  composerStatusDocks: (_file, text) => [...text.matchAll(COMPOSER_STATUS_DOCK_RE)].map(m => m[1]),
  curves: (file, text) => {
    if (isUiCarrier(file) || file === 'ds-bot/src/client/motion.js' || file.startsWith('ds-bot/src/client/avatar/')) return []
    return [...text.matchAll(CURVE_RE)].map(m => m[0].replace(/\s+/g, ''))
  },
}

export function findViolations(roots = SCAN_ROOTS) {
  const found = Object.fromEntries(Object.keys(checks).map(kind => [kind, {}]))
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    const files = readdirSync(root.dir, { recursive: true })
      .map(name => String(name).replaceAll('\\', '/'))
      .filter(name => root.exts.some(ext => name.endsWith(ext)))
    for (const rel of files) {
      const file = `${root.prefix}/${rel}`
      const text = stripComments(readFileSync(join(root.dir, rel), 'utf8'))
      for (const [kind, check] of Object.entries(checks)) {
        for (const value of check(file, text)) {
          const counts = (found[kind][file] ??= {})
          counts[value] = (counts[value] ?? 0) + 1
        }
      }
    }
  }
  return found
}

export const readDebt = () => JSON.parse(readFileSync(DEBT, 'utf8'))

export function lowered(debt, found) {
  return Object.fromEntries(Object.keys(checks).map(kind => [kind, Object.fromEntries(Object.entries(debt[kind] ?? {})
    .map(([file, values]) => [file, Object.fromEntries(Object.entries(values)
      .map(([value, count]) => [value, Math.min(count, found[kind]?.[file]?.[value] ?? 0)])
      .filter(([, count]) => count > 0))])
    .filter(([, values]) => Object.keys(values).length > 0))]))
}

const sorted = item => (typeof item === 'object' && item !== null
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => [key, sorted(value)]))
  : item)
export const formatDebt = debt => `${JSON.stringify(sorted(debt), null, 2)}\n`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = findViolations()
  if (process.argv.includes('--init')) writeFileSync(DEBT, formatDebt(found))
  else if (process.argv.includes('--write')) writeFileSync(DEBT, formatDebt(lowered(readDebt(), found)))
  else process.stdout.write(formatDebt(found))
}
