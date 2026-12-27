import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { launchTestBrowser } from './helpers/test-browser.mjs'

const none = () => false
const launch = async options => options

test('a missing browser skips locally and fails in CI', async () => {
  assert.equal(await launchTestBrowser({ env: {}, exists: none, launch }), null)
  assert.equal(await launchTestBrowser({ env: { BROWSER_EXECUTABLE_PATH: '   ' }, exists: none, launch }), null)
  assert.equal(await launchTestBrowser({ env: { CI: 'false' }, exists: none, launch }), null)
  assert.equal(await launchTestBrowser({ env: { CI: '0' }, exists: none, launch }), null)
  await assert.rejects(launchTestBrowser({ env: { CI: 'true' }, exists: none, launch }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ env: { CI: '1' }, exists: none, launch }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ env: { DSB_REQUIRE_BROWSER: '1' }, exists: none, launch }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ env: { BROWSER_EXECUTABLE_PATH: '/none' }, exists: none, launch }), /does not exist: \/none/)
})

test('a browser that is present but cannot start fails everywhere', async () => {
  const crash = async () => { throw new Error('Target page, context or browser has been closed') }
  await assert.rejects(launchTestBrowser({ env: {}, exists: () => true, launch: crash }), /has been closed/)
})

test('the headless shell comes first, then full Playwright Chromium, then an installed browser', async () => {
  const full = chromium.executablePath()
  const shell = path => path.includes('chromium_headless_shell-')
  // Windows looks for installed browsers under PROGRAMFILES and LOCALAPPDATA, so keep the real environment.
  const env = { ...process.env, CI: 'true', BROWSER_EXECUTABLE_PATH: '' }
  const pick = async exists => (await launchTestBrowser({ env, exists, launch })).executablePath
  assert.equal(await pick(path => shell(path) || path === full), undefined)
  assert.equal(await pick(path => path === full), full)
  const installed = await pick(path => path !== full && !shell(path))
  assert.ok(installed && installed !== full)
})

test('every desktop browser test launches through the shared helper, so none can skip in CI', () => {
  const dir = new URL('./', import.meta.url)
  const helperDir = new URL('./helpers/', import.meta.url)
  const directTests = readdirSync(dir)
    .filter(name => name.endsWith('.test.mjs'))
    .filter(name => /\bchromium\s*\.\s*launch\w*\s*\(/u.test(readFileSync(new URL(name, dir), 'utf8')))
  const directHelpers = readdirSync(helperDir)
    .filter(name => name.endsWith('.mjs') && name !== 'test-browser.mjs')
    .filter(name => /\bchromium\s*\.\s*launch\w*\s*\(/u.test(readFileSync(new URL(name, helperDir), 'utf8')))
    .map(name => `helpers/${name}`)
  assert.deepEqual([...directTests, ...directHelpers], [])
})

test('run-tests.mjs rejects positional file selectors and shared file reporter destinations across two batches', () => {
  const runner = fileURLToPath(new URL('../scripts/run-tests.mjs', import.meta.url))
  const run = args => spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8' })

  const positional = run(['--browser-only', 'test/app-patch.test.mjs'])
  assert.equal(positional.status, 2)
  assert.match(positional.stderr, /Unsupported argument/u)

  const sharedDestEq = run(['--test-reporter=junit', '--test-reporter-destination=results.xml'])
  assert.equal(sharedDestEq.status, 2)
  assert.match(sharedDestEq.stderr, /--test-reporter-destination/u)

  const sharedDestSpace = run(['--test-reporter', 'junit', '--test-reporter-destination', 'results.xml'])
  assert.equal(sharedDestSpace.status, 2)
  assert.match(sharedDestSpace.stderr, /--test-reporter-destination/u)

  const missingVal = run(['--unit-only', '--test-name-pattern'])
  assert.equal(missingVal.status, 2)
  assert.match(missingVal.stderr, /requires a value/u)

  const bothModes = run(['--unit-only', '--browser-only'])
  assert.equal(bothModes.status, 2)
  assert.match(bothModes.stderr, /Cannot pass both/u)
})
