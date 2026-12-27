// Runs the desktop unit tests in parallel through the shared memory-aware
// `scripts/run-node-tests.mjs` launcher, then serializes the Chromium/Vite
// browser suites (`--test-concurrency=1`, matching ds-bot's `test:browser`) so
// launching multiple headless browsers and Vite builds concurrently does not
// starve runners or trip the per-file timeout.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasTestConcurrencyArg, runNodeTests } from '../../scripts/run-node-tests.mjs'

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TEST_DIR = join(APP_ROOT, 'test')
const TEST_BROWSER_HELPER = join(TEST_DIR, 'helpers', 'test-browser.mjs')
const BASE_ARGS = ['--import', './test/reset-env.mjs', '--test', '--test-timeout=120000', '--test-force-exit']

const rawArgs = process.argv.slice(2)
let browserOnly = false
let unitOnly = false
const passThroughArgs = []
const TEST_VALUE_FLAGS = new Set([
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-tag-filter',
  '--test-timeout',
])
const normalizeFlag = flag => (flag.startsWith('--') ? `--${flag.slice(2).replaceAll('_', '-')}` : flag)
let hasFileReporterDest = false
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i]
  if (arg === '--browser-only') {
    browserOnly = true
    continue
  }
  if (arg === '--unit-only') {
    unitOnly = true
    continue
  }
  const eqIdx = arg.indexOf('=')
  const flagName = normalizeFlag(eqIdx === -1 ? arg : arg.slice(0, eqIdx))
  if (arg === '--' || !flagName.startsWith('--test-')) {
    console.error(`Unsupported argument "${arg}".\nUsage: node scripts/run-tests.mjs [--unit-only | --browser-only] [--test-* flags]\nRun a single file directly with: node --import ./test/reset-env.mjs --test <file>`)
    process.exit(2)
  }
  if (eqIdx === -1 && TEST_VALUE_FLAGS.has(flagName)) {
    if (i + 1 >= rawArgs.length) {
      console.error(`Option "${arg}" requires a value`)
      process.exit(2)
    }
    const value = rawArgs[i + 1]
    if (flagName === '--test-reporter-destination' && value !== 'stdout' && value !== 'stderr') {
      hasFileReporterDest = true
    }
    passThroughArgs.push(arg, value)
    i += 1
    continue
  }
  if (eqIdx !== -1 && flagName === '--test-reporter-destination') {
    const value = arg.slice(eqIdx + 1)
    if (value !== 'stdout' && value !== 'stderr') hasFileReporterDest = true
  }
  passThroughArgs.push(arg)
}
if (browserOnly && unitOnly) {
  console.error('Cannot pass both --browser-only and --unit-only')
  process.exit(2)
}
if (hasFileReporterDest && !browserOnly && !unitOnly) {
  console.error('Cannot share a file --test-reporter-destination across both unit and browser batches; pass --unit-only or --browser-only with separate output files')
  process.exit(2)
}

function importsTestBrowser(filePath, seen = new Set()) {
  if (seen.has(filePath)) return false
  seen.add(filePath)
  let source
  try { source = readFileSync(filePath, 'utf8') } catch { return false }
  const dir = dirname(filePath)
  const re = /\b(?:import|export)\b[^'"]*?from\s*['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)|\bimport\s*['"](\.[^'"]+)['"]/gu
  for (const match of source.matchAll(re)) {
    const spec = match[1] || match[2] || match[3]
    const target = resolve(dir, spec)
    if (target === TEST_BROWSER_HELPER) return true
    if (target.startsWith(`${TEST_DIR}${sep}`) && importsTestBrowser(target, seen)) return true
  }
  return false
}

const allFiles = readdirSync(TEST_DIR)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()

const unitFiles = []
const browserFiles = []
for (const name of allFiles) {
  const rel = `test/${name}`
  const isBrowserSuite = name !== 'test-browser.test.mjs' && importsTestBrowser(join(TEST_DIR, name))
  if (isBrowserSuite) browserFiles.push(rel)
  else unitFiles.push(rel)
}

async function runBatch(files, extraArgs = []) {
  if (files.length === 0) return { status: 0, signal: null }
  let outcome
  try {
    outcome = await runNodeTests([...BASE_ARGS, ...extraArgs, ...files], { cwd: APP_ROOT })
  } catch (err) {
    console.error(`run-tests: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
  if (outcome.error) {
    console.error(`run-tests: failed to spawn node: ${outcome.error.message}`)
    process.exit(1)
  }
  if (outcome.signal) {
    if (process.platform !== 'win32') {
      try { process.kill(process.pid, outcome.signal) } catch { /* fall through */ }
    }
    process.exit(outcome.status)
  }
  return outcome
}

if (!browserOnly) {
  const unitOutcome = await runBatch(unitFiles, passThroughArgs)
  if (unitOutcome.status !== 0) process.exit(unitOutcome.status)
}
if (!unitOnly) {
  const browserExtraArgs = hasTestConcurrencyArg(passThroughArgs)
    ? passThroughArgs
    : ['--test-concurrency=1', ...passThroughArgs]
  const browserOutcome = await runBatch(browserFiles, browserExtraArgs)
  if (browserOutcome.status !== 0) process.exit(browserOutcome.status)
}
