import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { createRuntime } from '../index.js'

const missingNative = ['@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/schemastery'].filter(name => {
  try {
    import.meta.resolve(name)
    return false
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return true
  }
})
const skip = missingNative.length > 0 && `code-mode v2 requires DSH >= 0.2.2-rc.1; host lacks ${missingNative.join(', ')}`
const test = (name, fn) => nodeTest(name, { skip }, fn)
const { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } = skip ? {} : await import('@deepseek-ai/dsh-agent-loop-testkit')
const [codeMode, { CodeModeExecutor }] = skip
  ? [{}, {}]
  : await Promise.all([
    import('../code-mode.js'),
    import('../src/host/code-mode.js'),
  ])

async function bootV2(t, config = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-v2-'))
  const logDir = join(dir, 'logs')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })
  const events = []
  const agent = {
    id: 'bot-session-v2',
    session: {
      id: 'bot-session-v2',
      header: { cwd: dir },
      append(type, data) {
        const event = { seq: events.length, type, data }
        events.push(event)
        return event
      },
    },
  }
  let executor
  const fiber = ctx.plugin({
    name: 'test-code-mode-v2',
    inject: codeMode.inject,
    apply(child) {
      const agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      executor = codeMode.apply(agentScope.ctx, config, { logDir, ...options })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })
  const deferred = []
  const register = (name, { parameters = {}, description = name, execute = async () => 'ok', output } = {}) => ctx.tools.register(defineTool({
    name,
    description,
    parameters,
    output: output ?? { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] },
    execute,
  }))
  const run = (calls, extra = {}) => executor.execute({
    calls,
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
    ...extra,
  })
  return { ctx, dir, logDir, executor, events, deferred, agent, register, run }
}

const call = (name, args = {}, id = `${name}-1`) => ({
  type: 'tool-call',
  id,
  name,
  arguments: JSON.stringify(args),
})

const textOf = result => result.results[0].result.content
  .filter(b => b.type === 'text')
  .map(b => b.text)
  .join('\n')

test('CodeModeExecutor runs QuickJS-ng WASM end-to-end without DSH ptcRuntime and emits native ptc-dispatch events', async t => {
  const { register, run, events } = await bootV2(t, { mode: 'script' })
  register('read', {
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'read' }] },
    execute: async ({ path }) => ({
      path,
      offset: 1,
      totalLines: 2,
      lines: [{ number: 1, text: 'hello' }, { number: 2, text: 'world' }],
    }),
  })
  register('mcp__github__list_issues', {
    parameters: { repo: { type: 'string', required: true } },
    execute: async ({ repo }) => JSON.stringify([{ id: 1, repo, title: 'Fix bug' }]),
  })

  const out = await run([call('run_code', {
    code: [
      'const [file, issues] = await Promise.all([',
      '  tools.read({ path: "README.md" }),',
      '  tools.mcp.github.list_issues({ repo: "ds-bot" }),',
      '])',
      'text({ lines: file.split("\\n").length, firstTitle: issues[0].title })',
    ].join('\n'),
  }, 'run-e2e-1')])

  assert.equal(out.results[0].result.isError, false)
  const body = textOf(out)
  assert.match(body, /"lines":2/)
  assert.match(body, /"firstTitle":"Fix bug"/)
  assert.match(body, /\[Script completed · .* · 2 calls/)

  // Native DSH subcall events emitted for UI / turns.js / resume.js compatibility.
  const starts = events.filter(e => e.type === 'tool/ptc-dispatch-start')
  const ends = events.filter(e => e.type === 'tool/ptc-dispatch')
  assert.equal(starts.length, 2)
  assert.equal(ends.length, 2)
  assert.deepEqual(starts.map(e => e.data.name).sort(), ['mcp__github__list_issues', 'read'])
})

test('script mode keeps interactive/team tools top-level direct, softens stray direct data calls with a reminder, and supports strictScriptDirectCalls', async t => {
  const { ctx, register, run, executor, agent } = await bootV2(t, { mode: 'script' })
  register('ask_user', { execute: async () => 'asked' })
  register('message_bot', { execute: async () => 'sent' })
  register('read', { execute: async () => 'data' })
  register('mcp__linear__list', { execute: async () => '[]' })

  const described = executor.describe(ctx.tools.definitions(agent))
  const names = described.schemas.map(s => s.name)
  assert.ok(names.includes('ask_user'))
  assert.ok(names.includes('message_bot'))
  assert.ok(names.includes('run_code'))
  assert.ok(names.includes('wait_for_script'))
  assert.ok(!names.includes('read'))
  assert.ok(!names.includes('mcp__linear__list'))

  // Direct top-level call to ask_user succeeds with no nudge.
  const directAsk = await run([call('ask_user', {}, 'ask-1')])
  assert.equal(directAsk.results[0].result.isError, false)
  assert.equal(directAsk.additionalContexts.length, 0)

  // Soft recovery: stray direct call to `read` executes once and injects a gentle nudge toward run_code.
  const directRead = await run([call('read', {}, 'read-direct')])
  assert.equal(directRead.results[0].result.isError, false)
  assert.equal(textOf(directRead), 'data')
  assert.equal(directRead.additionalContexts.length, 1)
  assert.match(directRead.additionalContexts[0].content[0].text, /tools\.read\(args\)/)

  // Strict opt-in rejects direct calls to non-top-level tools.
  const strict = await bootV2(t, { mode: 'script', strictScriptDirectCalls: true })
  strict.register('read', { execute: async () => 'data' })
  const rejected = await strict.run([call('read', {}, 'read-strict')])
  assert.equal(rejected.results[0].result.isError, true)
  assert.match(textOf(rejected), /run_code/)
})

test('run_code runs taint-tracking dry-run oracle end-to-end before dispatching any real tool', async t => {
  let realReads = 0
  const { register, run } = await bootV2(t, { mode: 'script' })
  register('read', {
    parameters: { path: { type: 'string', required: true } },
    execute: async ({ path }) => {
      realReads++
      return path === 'index.txt' ? 'chapter1.txt' : `body:${path}`
    },
  })

  // 1. Computed untainted bad type is caught by QuickJS-ng dry-run oracle with zero real tool calls!
  const bad = await run([call('run_code', {
    code: 'const badPath = 100 + 23\nawait tools.read({ path: badPath })',
  }, 'oracle-bad')])
  assert.equal(bad.results[0].result.isError, true)
  assert.equal(realReads, 0)
  assert.match(textOf(bad), /The script did not run; no tool was called\./)

  // 2. Tainted value derived from upstream tools.read passes dry-run cleanly and runs for real!
  const good = await run([call('run_code', {
    code: 'const next = await tools.read({ path: "index.txt" })\nconst body = await tools.read({ path: next.trim() })\ntext(body)',
  }, 'oracle-good')])
  assert.equal(good.results[0].result.isError, false, textOf(good))
  assert.equal(realReads, 2)
  assert.match(textOf(good), /body:chapter1\.txt/)
})

test('hybrid mode folds mcp__* out of direct JSON schemas into compact TS SDK while keeping core tools direct', async t => {
  const { ctx, register, executor, agent } = await bootV2(t, { mode: 'hybrid', foldMcpInHybrid: true })
  register('read', { parameters: { path: { type: 'string', required: true } } })
  register('ask_user')
  register('mcp__playwright__click', {
    description: 'Click an element on the page.',
    parameters: { selector: { type: 'string', required: true } },
  })

  const described = executor.describe(ctx.tools.definitions(agent))
  const names = described.schemas.map(s => s.name)
  assert.ok(names.includes('read'))
  assert.ok(names.includes('ask_user'))
  assert.ok(names.includes('run_code'))
  assert.ok(names.includes('wait_for_script'))
  assert.ok(!names.includes('mcp__playwright__click'))

  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  const prompt = renderPrompt(assembled)
  assert.match(prompt, /declare const tools:/)
  assert.match(prompt, /playwright:/)
  assert.match(prompt, /click\(input:/)
  assert.ok(!prompt.includes('Record<string, JsonValue>'))
})

test('heredoc // @input: blocks, JSON inputs, bare apply_patch sugar, and static preflight work end-to-end', async t => {
  let receivedPatch
  let unloadedRequested = 0
  const { register, run } = await bootV2(t, { mode: 'script' }, {
    getUnloadedPacks: () => [{ packName: 'github', serverName: 'github', prefix: 'mcp__github__' }],
  })
  register('apply_patch', {
    parameters: { input: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'Patched 1 file.' }] },
    execute: async ({ input }) => {
      receivedPatch = input
      return {
        phase: 'commit',
        affectedPaths: ['src/a.js'],
        operations: [{ index: 0, kind: 'update', path: 'src/a.js', status: 'completed', changes: [{ path: 'src/a.js', before: 'BIG_BEFORE'.repeat(500), after: 'BIG_AFTER'.repeat(500) }] }],
      }
    },
  })
  register('read', {
    parameters: { path: { type: 'string', required: true } },
    execute: async () => {
      unloadedRequested++
      return 'ok'
    },
  })

  // 1. Preflight blocks unloaded pack reference with zero tool calls!
  const blocked = await run([call('run_code', {
    code: 'await tools.read({ path: "a.js" })\nawait tools.mcp.github.list_prs({ repo: "x" })',
  }, 'preflight-1')])
  assert.equal(blocked.results[0].result.isError, true)
  assert.equal(unloadedRequested, 0)
  assert.match(textOf(blocked), /use_pack\(\{ name: "github" \}\)/)
  assert.match(textOf(blocked), /The script did not run; no tool was called\./)

  // 2. Heredoc // @input: + bare tools.apply_patch(inputs.patch) returns short summary (not BIG_BEFORE/BIG_AFTER)!
  const patched = await run([call('run_code', {
    code: [
      "// @input: patch <<'PATCH'",
      '*** Begin Patch',
      '*** Update File: src/a.js',
      '-old `value`',
      '+new `value`',
      '*** End Patch',
      'PATCH',
      'const res = await tools.apply_patch(inputs.patch)',
      'text(res)',
    ].join('\n'),
  }, 'patch-1')])
  assert.equal(patched.results[0].result.isError, false)
  assert.match(receivedPatch, /\*\*\* Begin Patch/)
  assert.match(receivedPatch, /\+new `value`/)
  const patchOut = textOf(patched)
  assert.match(patchOut, /"affectedPaths":\["src\/a\.js"\]/)
  assert.ok(!patchOut.includes('BIG_BEFORE'))
  assert.ok(!patchOut.includes('BIG_AFTER'))
})

test('echo detection cuts verbatim dumps to toolEchoBudget, saves full redacted run log, and supports startInBackground + wait_for_script', async t => {
  const secretValue = 'sk-test-placeholder-token-99999'
  let releaseSlow
  const slowGate = new Promise(resolve => { releaseSlow = resolve })
  const { register, run } = await bootV2(t, {
    mode: 'script',
    sharedTextBudget: 8192,
    toolEchoBudget: 2048,
    foregroundWaitMs: 5000,
  }, {
    redactSecrets: s => String(s).replaceAll(secretValue, '[REDACTED]'),
  })

  register('bash', {
    parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'ran' }] },
    execute: async ({ command }) => {
      if (command === 'slow') {
        await slowGate
        return { kind: 'foreground', exitCode: 0, stdout: { text: 'slow done' }, stderr: { text: '' } }
      }
      const huge = `prefix ${secretValue} ` + 'X'.repeat(6000) + ' tail-marker'
      return { kind: 'foreground', exitCode: 0, stdout: { text: huge }, stderr: { text: '' } }
    },
  })

  // 1. Echo truncation + secret redaction in both model output and run log.
  const echoRes = await run([call('run_code', {
    code: 'const r = await tools.bash({ command: "dump" })\ntext(r.output)',
  }, 'echo-1')])
  assert.equal(echoRes.results[0].result.isError, false)
  const echoText = textOf(echoRes)
  assert.ok(!echoText.includes(secretValue), 'secret must be redacted in output')
  assert.match(echoText, /cut from the middle/)
  assert.match(echoText, /## r1 in /)
  const logMatch = echoText.match(/log: ([^\]]+)/)
  assert.ok(logMatch, 'closing line must include log path')
  const logContent = readFileSync(logMatch[1].trim(), 'utf8')
  assert.ok(!logContent.includes(secretValue), 'secret must be redacted in run log')
  assert.match(logContent, /## r1 bash/)
  assert.match(logContent, /tail-marker/)

  // 2. Background start + wait_for_script status/wait!
  const bg = await run([call('run_code', {
    code: [
      '// @script: {"startInBackground": true}',
      'const r = await tools.bash({ command: "slow" })',
      'text(r)',
    ].join('\n'),
  }, 'bg-run-123456')])
  assert.equal(bg.results[0].result.isError, false)
  assert.match(textOf(bg), /"status":"running"/)

  const statusNow = await run([call('wait_for_script', { toolCallId: 'bg-run', action: 'status' }, 'wait-s-1')])
  assert.match(textOf(statusNow), /"status":"running"/)

  releaseSlow()
  const finished = await run([call('wait_for_script', { toolCallId: 'bg-run', action: 'wait' }, 'wait-w-1')])
  assert.equal(finished.results[0].result.isError, false)
  const finText = textOf(finished)
  assert.match(finText, /exit 0/)
  assert.match(finText, /slow done/)
  assert.match(finText, /\[Script completed/)
})

test('per-Bot live bot.codeMode switching works via installBotCodeMode without engine restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-per-bot-cm-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  const agents = []
  const savedListeners = new Set()
  const bot = { id: 'bot-a', name: 'Alpha', codeMode: undefined, capabilities: [], packs: [] }
  const agent = { session: { id: 'bot-a', header: { cwd: dir }, append: () => ({ seq: 0 }) } }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  agents.push(agent)

  let rt
  const fiber = ctx.plugin({
    name: 'test-per-bot-cm',
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        home: dir,
        state: { bots: { 'bot-a': bot }, capabilities: { items: {} } },
        isBotSession: id => id === 'bot-a',
        selfOf: id => id,
        botOf: id => (id === 'bot-a' ? bot : undefined),
        onSaved: fn => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: codeMode.Config({}), defaultEnabled: false })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  const emitSaved = () => {
    for (const fn of savedListeners) fn()
    for (const a of agents) rt.scopeCodeMode?.(a)
  }
  rt.scopeCodeMode(agent)

  // Initially off: root native executor applies.
  assert.equal(rt.codeModeFor('bot-a'), 'off')

  // Switch live Bot to `script` mode without restart.
  bot.codeMode = 'script'
  emitSaved()
  assert.equal(rt.codeModeFor('bot-a'), 'script')
  const exec1 = ctx.tools.selectExecutor(agent)
  assert.ok(exec1 instanceof CodeModeExecutor)
  assert.equal(exec1.config.mode, 'script')

  // Switch live Bot to `hybrid` mode cleanly on same Agent!
  bot.codeMode = 'hybrid'
  emitSaved()
  const exec2 = ctx.tools.selectExecutor(agent)
  assert.ok(exec2 instanceof CodeModeExecutor)
  assert.equal(exec2.config.mode, 'hybrid')

  // Switch live Bot back to `off` -> restores NativeToolExecutor fallback!
  bot.codeMode = 'off'
  emitSaved()
  await new Promise(resolve => setTimeout(resolve, 20))
  const exec3 = ctx.tools.selectExecutor(agent)
  assert.ok(!(exec3 instanceof CodeModeExecutor))

  // Verify createRuntime smoke reference stays valid.
  assert.equal(typeof createRuntime, 'function')
  // Keep writeFileSync referenced cleanly for fixture verification.
  writeFileSync(join(dir, 'ok.txt'), 'ok')
})
