import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as codeMode from '../code-mode.js'
import { preflightScript } from '../src/host/code-mode/preflight.js'
import { ScriptWorkerPool } from '../src/host/code-mode/sandbox-host.js'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'
import { DEFAULT_MAX_PENDING_CALLS, WIRE_INFLIGHT_WINDOW } from '../src/host/code-mode/protocol.js'

describe('code-mode runtime & ergonomics optimizations', () => {
  const pool = new ScriptWorkerPool()
  after(async () => { await pool.dispose() })

  it('queues >128 concurrent Promise.all tool calls in FIFO order under bounded wire window while honoring explicit maxInflightCalls', async () => {
    let activeOnHost = 0
    let maxActiveOnHost = 0
    const seenOrder = []

    const burstRes = await pool.run({
      code: `
        const indices = Array.from({ length: 240 }, (_, i) => i)
        const out = await Promise.all(indices.map(i => tools.ping({ i })))
        return { count: out.length, first: out[0], last: out[239], sum: out.reduce((a, b) => a + b, 0) }
      `,
      bindings: [{ path: ['ping'], toolName: 'ping' }],
      onToolCall: async ({ input }) => {
        activeOnHost += 1
        if (activeOnHost > maxActiveOnHost) maxActiveOnHost = activeOnHost
        seenOrder.push(input.i)
        await new Promise(r => setTimeout(r, 2))
        activeOnHost -= 1
        return input.i
      },
    }).result

    assert.equal(burstRes.status, 'completed', JSON.stringify(burstRes.error))
    assert.deepEqual(burstRes.returnValue, {
      count: 240,
      first: 0,
      last: 239,
      sum: (239 * 240) / 2,
    })
    assert.ok(maxActiveOnHost <= WIRE_INFLIGHT_WINDOW, `wire window exceeded: ${maxActiveOnHost} > ${WIRE_INFLIGHT_WINDOW}`)
    assert.equal(seenOrder[0], 0)
    assert.equal(seenOrder[239], 239)

    // Unawaited burst > wireWindow still drains every queued call before script completes
    let drained = 0
    const unawaitedBurst = await pool.run({
      code: `
        for (let i = 0; i < 90; i++) {
          void tools.ping({ i })
        }
        return 'done'
      `,
      bindings: [{ path: ['ping'], toolName: 'ping' }],
      onToolCall: async () => {
        await new Promise(r => setTimeout(r, 2))
        drained += 1
        return true
      },
    }).result
    assert.equal(unawaitedBurst.status, 'completed', JSON.stringify(unawaitedBurst.error))
    assert.equal(drained, 90)

    // Explicit tight limits.maxInflightCalls remains a synchronous hard cap
    const tightRes = await pool.run({
      code: `
        let err = null
        const p = []
        try {
          for (let i = 0; i < 5; i++) p.push(tools.ping({ i }))
        } catch (e) {
          err = e.message
        }
        return { started: p.length, err }
      `,
      bindings: [{ path: ['ping'], toolName: 'ping' }],
      limits: { maxInflightCalls: 3 },
      onToolCall: () => new Promise(r => setTimeout(r, 30, 1)),
    }).result
    assert.equal(tightRes.status, 'completed', JSON.stringify(tightRes.error))
    assert.equal(tightRes.returnValue.started, 3)
    assert.match(tightRes.returnValue.err, /Too many concurrent tool calls \(limit: 3\)/)
    assert.equal(DEFAULT_MAX_PENDING_CALLS, 1024)
  })

  it('caches and isolates discovery metadata across warm worker runs while loading ALL_TOOLS/toolDocs lazily', async () => {
    const catA = Array.from({ length: 20 }, (_, i) => ({
      name: `alpha_${i}`,
      path: `alpha_${i}`,
      namespace: 'alpha',
      description: `Alpha tool ${i}`,
    }))
    const docsA = Object.fromEntries(catA.map(t => [t.name, `tools.${t.name}(args): ${t.description}`]))

    const catB = [{ name: 'beta_only', path: 'beta_only', namespace: 'beta', description: 'Beta tool' }]
    const docsB = { beta_only: 'tools.beta_only(): Beta tool' }

    // Run 1 populates worker cache with catA (without accessing discovery in guest)
    const r1 = await pool.run({
      code: 'return 1 + 1',
      bindings: [],
      catalog: catA,
      toolDocs: docsA,
    }).result
    assert.equal(r1.status, 'completed')
    assert.equal(r1.returnValue, 2)

    // Run 2 reuses worker discovery cache (reuseDiscovery: true) and accesses ALL_TOOLS / searchTools / describeTool
    const r2 = await pool.run({
      code: `
        const origMap = Array.prototype.map
        Array.prototype.map = () => { throw new Error('tampered map') }
        let count = 0
        let frozen = false
        let sameRef = false
        try {
          count = ALL_TOOLS.length
          frozen = Object.isFrozen(ALL_TOOLS) && Object.isFrozen(ALL_TOOLS[0])
          sameRef = ALL_TOOLS === ALL_TOOLS
        } finally {
          Array.prototype.map = origMap
        }
        const found = searchTools('alpha_5')
        const doc = describeTool('alpha_5')
        return { count, frozen, sameRef, top: found.matches[0]?.name, hasDoc: doc.includes('Alpha tool 5') }
      `,
      bindings: [],
      catalog: catA,
      toolDocs: docsA,
    }).result
    assert.equal(r2.status, 'completed', JSON.stringify(r2.error))
    assert.deepEqual(r2.returnValue, {
      count: 20,
      frozen: true,
      sameRef: true,
      top: 'alpha_5',
      hasDoc: true,
    })

    // Run 3 switches to catB on the same warm worker: must NOT leak catA
    const r3 = await pool.run({
      code: 'return { names: ALL_TOOLS.map(t => t.name), oldDoc: describeTool("alpha_5"), newDoc: describeTool("beta_only") }',
      bindings: [],
      catalog: catB,
      toolDocs: docsB,
    }).result
    assert.equal(r3.status, 'completed', JSON.stringify(r3.error))
    assert.deepEqual(r3.returnValue.names, ['beta_only'])
    assert.match(r3.returnValue.oldDoc, /No tool documentation found/)
    assert.match(r3.returnValue.newDoc, /Beta tool/)

    // Run 4 clears discovery (empty): must NOT leak catB
    const r4 = await pool.run({
      code: 'return ALL_TOOLS.length',
      bindings: [],
    }).result
    assert.equal(r4.status, 'completed')
    assert.equal(r4.returnValue, 0)
  })

  it('fast C-native JSON.parse toGuestHandle preserves large structured objects, __proto__ own keys, unicode/escaped strings, and tight heapBytes fallback', async () => {
    const bigPayload = Array.from({ length: 120 }, (_, i) => {
      const row = {
        id: i,
        name: `item_${i}`,
        text: i === 1 ? 'line1\nline2\t\u2028\u2029"\\😀' : `v_${i}`,
        flags: [i % 2 === 0, null, i * 1.5],
      }
      if (i === 0) {
        Object.defineProperty(row, '__proto__', {
          value: { owned: 'safe' },
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return row
    })

    const res = await pool.run({
      code: `
        // Verify captured native JSON.parse survives guest globalThis.JSON tampering
        const origJSON = globalThis.JSON
        globalThis.JSON = null
        let data, small, undef
        try {
          data = await tools.fetch_big({})
          small = await tools.fetch_small({})
          undef = await tools.fetch_undef({})
        } finally {
          globalThis.JSON = origJSON
        }
        return {
          len: data.length,
          firstHasOwnProto: Object.prototype.hasOwnProperty.call(data[0], '__proto__'),
          firstProtoVal: data[0]['__proto__'],
          polluted: ({}).owned === 'safe',
          specialText: data[1].text,
          lastName: data[119].name,
          small,
          undefIsUndefined: undef === undefined,
        }
      `,
      bindings: [
        { path: ['fetch_big'], toolName: 'fetch_big' },
        { path: ['fetch_small'], toolName: 'fetch_small' },
        { path: ['fetch_undef'], toolName: 'fetch_undef' },
      ],
      onToolCall: async ({ toolName }) => {
        if (toolName === 'fetch_big') return bigPayload
        if (toolName === 'fetch_small') return { ok: true, count: 2 }
        return undefined
      },
    }).result

    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(res.returnValue, {
      len: 120,
      firstHasOwnProto: true,
      firstProtoVal: { owned: 'safe' },
      polluted: false,
      specialText: 'line1\nline2\t\u2028\u2029"\\😀',
      lastName: 'item_119',
      small: { ok: true, count: 2 },
      undefIsUndefined: true,
    })

    // Under a tight heap limit where 4x JSON string headroom is unavailable,
    // toGuestHandle cleanly falls back to recursive handles without spurious OOM.
    const tightPayload = { rows: Array.from({ length: 40 }, (_, i) => ({ k: `k${i}`, v: i })) }
    const tightRes = await pool.run({
      code: 'const d = await tools.fetch_tight({}); return d.rows.length',
      bindings: [{ path: ['fetch_tight'], toolName: 'fetch_tight' }],
      limits: { heapBytes: 2 * 1024 * 1024 },
      onToolCall: async () => tightPayload,
    }).result
    assert.equal(tightRes.status, 'completed', JSON.stringify(tightRes.error))
    assert.equal(tightRes.returnValue, 40)
  })

  it('auto-emits a direct top-level returned image block as an image while preserving wrapped omitImageData behavior', async () => {
    const sampleBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN2gAAAAASUVORK5CYII='
    const emittedImages = []

    const directRes = await pool.run({
      code: `
        const img = await tools.read_image({ path: 'shot.png' })
        store('lastShot', 'shot.png')
        return img
      `,
      bindings: [{ path: ['read_image'], toolName: 'read_image' }],
      onToolCall: async () => ({
        type: 'image',
        path: 'shot.png',
        source: { type: 'base64', mediaType: 'image/png', data: sampleBase64 },
      }),
      onImage: img => emittedImages.push(img),
    }).result

    assert.equal(directRes.status, 'completed', JSON.stringify(directRes.error))
    assert.equal(directRes.returnValue, undefined)
    assert.equal(emittedImages.length, 1)
    assert.equal(emittedImages[0].type, 'image')
    assert.equal(emittedImages[0].source.data, sampleBase64)
    assert.equal(directRes.storeOps.length, 1)
    assert.equal(directRes.storeOps[0].key, 'lastShot')
  })

  it('preflightScript accurately flags mayInvokeTools and skips dry-run only for provably tool-free scripts', async () => {
    const noTools = preflightScript({ code: 'const xs = [1, 2, 3]; return xs.map(x => x * 2);' })
    assert.equal(noTools.ok, true)
    assert.equal(noTools.mayInvokeTools, false)

    for (const src of [
      'return await tools.read({ path: "a" });',
      'const g = globalThis; return g.x;',
      'return this;',
      'return ({}).constructor.constructor("return 1")();',
    ]) {
      const res = preflightScript({ code: src, bindings: [{ dotPath: 'read', toolName: 'read' }] })
      assert.equal(res.ok, true)
      assert.equal(res.mayInvokeTools, true, `expected mayInvokeTools=true for: ${src}`)
    }

    // Verify end-to-end executor skips workerPool.runDryRun for tool-free scripts, but runs it when tools are referenced
    const tmpDir = mkdtempSync(join(tmpdir(), 'cm-opt-dry-'))
    const root = new Context()
    let dryRunCalls = 0
    const trackedPool = new ScriptWorkerPool()
    const origRunDryRun = trackedPool.runDryRun.bind(trackedPool)
    trackedPool.runDryRun = (...args) => {
      dryRunCalls += 1
      return origRunDryRun(...args)
    }

    try {
      await mountAgentLoopTestDependencies(root)
      await provideWorkingDirectoryFixture(root, { cwd: tmpDir })
      const session = {
        id: 'sess-opt-1',
        header: { cwd: tmpDir },
        events: [],
        append(type, data) { const ev = { seq: this.events.length, type, data }; this.events.push(ev); return ev },
        get seq() { return this.events.length },
        eventAt(seq) { return this.events[seq] },
        snapshotEvents(a = 0, b = this.events.length) { return this.events.slice(a, b) },
      }
      const agent = { id: session.id, session }
      let executor
      const fiber = root.plugin({
        name: 'opt-dry-check',
        inject: codeMode.inject,
        apply(child) {
          const sc = createScope(child, agent)
          agent.ctx = sc.ctx
          executor = codeMode.apply(
            sc.ctx,
            { mode: 'layered', dryRunPreflight: true, foregroundWaitMs: 30_000 },
            { logDir: join(tmpDir, 'logs'), sessionStore: new ScriptSessionStore({ filePath: join(tmpDir, 'store.json') }), workerPool: trackedPool },
          )
        },
      })
      await fiber
      root.tools.register(defineTool({
        name: 'echo_val',
        description: 'Echo value',
        parameters: { msg: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        isConcurrencySafe: () => true,
        async execute(a) { return a.msg },
      }))

      const runExec = code => executor.execute({
        agent,
        log: { turn: 1, step: 1 },
        calls: [{ type: 'tool-call', id: `c-${Math.random().toString(36).slice(2)}`, name: 'run_code', arguments: JSON.stringify({ code }) }],
        signal: new AbortController().signal,
      })

      const rPure = await runExec('const a = 20; const b = 22; return a + b;')
      assert.equal(rPure.results[0].result.isError, false)
      assert.equal(dryRunCalls, 0, 'pure tool-free script must skip redundant dry-run')

      const rTool = await runExec('return await tools.echo_val({ msg: "hi" });')
      assert.equal(rTool.results[0].result.isError, false)
      assert.equal(dryRunCalls, 1, 'script referencing tools must still run dry-run oracle')

      await fiber.dispose()
    } finally {
      await trackedPool.dispose()
      await root.fiber.dispose()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
