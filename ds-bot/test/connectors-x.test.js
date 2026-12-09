import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  DISALLOWED_LOCAL_TOOLS,
  buildGetThreadQuery,
  buildGetUserQuery,
  buildGrokArgs,
  buildSearchPostsQuery,
  classifyGrokError,
  normalizeHandle,
  normalizePostTarget,
  parseGrokJsonOutput,
  probeGrokCli,
  runGrokHeadless,
  validateDateRange,
} from '../src/host/connectors/x/runner.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Scout', role: 'Research', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function setup({ probe, run, maxConcurrent } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-x-conn-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = createRuntime(ctx, {
    home,
    github: false,
    xConnector: {
      probe: probe ?? (async () => ({ installed: true, executable: '/usr/local/bin/grok', version: '0.2.40', signedIn: true })),
      run: run ?? (async () => ({
        data: {
          summary: 'Found 1 post.',
          posts: [{ author: 'xAI', handle: 'xai', text: 'Grok update', url: 'https://x.com/xai/status/1234567890', date: '2026-12-08' }],
          citations: ['https://x.com/xai/status/1234567890'],
        },
        text: '',
        citations: ['https://x.com/xai/status/1234567890'],
        structured: true,
      })),
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    },
  })
  return { ctx, home, rt }
}

async function call(ctx, endpoint, payload) {
  const response = await ctx.route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint, payload }),
  }))
  return response.json()
}

test('runner validates handles, dates, limits, and post targets', () => {
  assert.equal(normalizeHandle('@xAI_Dev'), 'xAI_Dev')
  assert.throws(() => normalizeHandle('bad handle!'), /Invalid X handle/)
  assert.throws(() => validateDateRange('2026-12-10', '2026-12-01'), /on or before/)
  assert.throws(() => validateDateRange('2026-02-30', undefined), /valid calendar date/)
  assert.throws(() => buildSearchPostsQuery({ query: '' }), /search query or at least one/)
  assert.throws(() => buildSearchPostsQuery({ query: 'ai', handles: ['a'], excludedHandles: ['b'] }), /both handles and excluded_handles/)

  const byId = normalizePostTarget('123456789012345')
  assert.equal(byId.id, '123456789012345')
  assert.equal(byId.url, 'https://x.com/i/web/status/123456789012345')
  const byUrl = normalizePostTarget('https://x.com/xai/status/987654321098?s=20')
  assert.equal(byUrl.id, '987654321098')
  assert.throws(() => normalizePostTarget('https://example.com/foo'), /valid x\.com/)

  const search = buildSearchPostsQuery({ query: 'deepseek', handles: ['@xai', 'xai'], fromDate: '2026-12-01', limit: 99, sort: 'top' })
  assert.equal(search.meta.limit, 30)
  assert.deepEqual(search.meta.handles, ['xai'])
  assert.match(search.prompt, /@xai/)
  assert.match(search.prompt, /2026-12-01/)

  const user = buildGetUserQuery({ handle: '@grok', includeRecentPosts: false })
  assert.equal(user.meta.handle, 'grok')
  assert.equal(user.meta.includeRecentPosts, false)

  const thread = buildGetThreadQuery({ urlOrId: '12345678901' })
  assert.equal(thread.meta.id, '12345678901')
})

test('parseGrokJsonOutput handles structured_output, structuredOutput, fenced JSON, plain fallback, and error envelopes', () => {
  const s1 = parseGrokJsonOutput(JSON.stringify({
    text: 'ignored',
    stopReason: 'end_turn',
    structured_output: {
      summary: 'ok',
      posts: [{ handle: 'xai', text: 'hi', url: 'https://x.com/xai/status/111111' }],
      citations: [],
    },
  }))
  assert.equal(s1.structured, true)
  assert.equal(s1.data.summary, 'ok')
  assert.deepEqual(s1.citations, ['https://x.com/xai/status/111111'])

  const s2 = parseGrokJsonOutput(JSON.stringify({
    text: '```json\n{"summary":"from fence","posts":[],"citations":["https://x.com/a/status/222222"]}\n```',
  }))
  assert.equal(s2.structured, true)
  assert.equal(s2.data.summary, 'from fence')
  assert.deepEqual(s2.citations, ['https://x.com/a/status/222222'])

  const s3 = parseGrokJsonOutput(JSON.stringify({
    text: 'Plain answer referencing https://x.com/foo/status/333333.',
  }))
  assert.equal(s3.structured, false)
  assert.deepEqual(s3.citations, ['https://x.com/foo/status/333333'])

  assert.throws(
    () => parseGrokJsonOutput(JSON.stringify({ type: 'error', message: 'Quota exceeded' })),
    /Quota exceeded/,
  )
})

test('runGrokHeadless isolates empty temp cwd, disables local tools, and falls back on legacy CLI flags', async () => {
  const seen = []
  let tempDirSeen = null
  const result = await runGrokHeadless({
    executable: '/usr/local/bin/grok',
    prompt: 'search x',
    schema: { type: 'object' },
    model: 'grok-4.7',
    launch: (file, args) => ({ file, args }),
    runCommand: async (file, args, opts) => {
      seen.push({ file, args, cwd: opts.spawnOptions.cwd })
      tempDirSeen = opts.spawnOptions.cwd
      assert.equal(existsSync(tempDirSeen), true, 'temp cwd exists during execution')
      if (seen.length === 1) {
        return { ok: false, aborted: false, timedOut: false, stdout: '', stderr: 'error: unexpected argument \'--no-wait-for-background\'', code: 2 }
      }
      return {
        ok: true,
        aborted: false,
        timedOut: false,
        stdout: JSON.stringify({ text: '{"summary":"legacy ok","posts":[],"citations":[]}' }),
        stderr: '',
        code: 0,
      }
    },
  })
  assert.equal(existsSync(tempDirSeen), false, 'temp cwd is removed after execution')
  assert.equal(seen.length, 2)
  assert.ok(seen[0].args.includes('--disallowed-tools'))
  assert.ok(seen[0].args.includes(DISALLOWED_LOCAL_TOOLS))
  assert.ok(seen[0].args.includes('--disable-web-search'))
  assert.ok(seen[0].args.includes('--no-wait-for-background'))
  assert.ok(seen[0].args.includes('--json-schema'))
  assert.ok(seen[0].args.includes('-m'))
  assert.ok(seen[0].args.includes('grok-4.7'))
  assert.ok(!seen[1].args.includes('--no-wait-for-background'))
  assert.ok(!seen[1].args.includes('--json-schema'))
  assert.equal(result.data.summary, 'legacy ok')

  assert.equal(buildGrokArgs({ prompt: 'p', legacy: true }).includes('--json-schema'), false)
  assert.equal(classifyGrokError({ aborted: false, timedOut: false, stderr: '401 Unauthorized: please sign in' }).code, 'x/needs-sign-in')
  assert.equal(classifyGrokError({ timedOut: true }).code, 'x/timeout')
})

test('probeGrokCli reports missing binary, signed-out state, and ready state', async () => {
  const missing = await probeGrokCli({ find: () => undefined })
  assert.equal(missing.installed, false)
  assert.equal(missing.signedIn, false)

  const signedOut = await probeGrokCli({
    find: () => '/bin/grok',
    versionProbe: async () => '0.2.39',
    signInProbe: async () => false,
  })
  assert.equal(signedOut.installed, true)
  assert.equal(signedOut.version, '0.2.39')
  assert.equal(signedOut.signedIn, false)

  const ready = await probeGrokCli({
    find: () => '/bin/grok',
    versionProbe: async () => '0.2.40',
    signInProbe: async () => true,
  })
  assert.equal(ready.installed, true)
  assert.equal(ready.signedIn, true)
  assert.equal(ready.error, undefined)
})

test('X connector lifecycle: connect, query tools, per-Bot offFor gating, model override, and disconnect', async (t) => {
  const calls = []
  let probeState = { installed: true, executable: '/usr/local/bin/grok', version: '0.2.40', signedIn: false }
  const { ctx, home, rt } = setup({
    probe: async () => probeState,
    run: async (req) => {
      calls.push(req)
      if (req.prompt.includes('Look up the public X (Twitter) profile')) {
        return {
          data: {
            handle: 'Fei2411',
            name: 'FeiZ',
            bio: 'Building DS Bot',
            followers: '12.3K',
            following: '2.8K',
            verified: true,
            url: 'https://x.com/Fei2411',
            summary: 'AI tools builder.',
            recent_posts: [{ text: 'Hello X', date: '2026-12-08', url: 'https://x.com/Fei2411/status/99999' }],
            citations: ['https://x.com/Fei2411'],
          },
          text: '',
          citations: ['https://x.com/Fei2411'],
          structured: true,
        }
      }
      if (req.prompt.includes('Fetch the public X (Twitter) post and thread')) {
        return {
          data: {
            author: 'FeiZ',
            handle: 'Fei2411',
            url: 'https://x.com/Fei2411/status/12345678',
            summary: 'Announcement thread.',
            posts: [{ author: 'FeiZ', handle: 'Fei2411', text: '1/ Thread start', date: '2026-12-09', url: 'https://x.com/Fei2411/status/12345678' }],
            citations: ['https://x.com/Fei2411/status/12345678'],
          },
          text: '',
          citations: ['https://x.com/Fei2411/status/12345678'],
          structured: true,
        }
      }
      return {
        data: {
          summary: 'Latest DeepSeek discussions on X.',
          posts: [{ author: 'Fei', handle: 'Fei2411', text: 'Shipping DS Bot X connector!', url: 'https://x.com/Fei2411/status/12345678', date: '2026-12-09' }],
          citations: ['https://x.com/Fei2411/status/12345678'],
        },
        text: '',
        citations: ['https://x.com/Fei2411/status/12345678'],
        structured: true,
      }
    },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const toolOf = name => rt.teamTools.find(d => d.name === name)

  // 1. Before connect, X is listed in catalog as off and tools are not registered.
  const initial = await call(ctx, 'state')
  const xRow0 = initial.value.connectors.connectors.find(c => c.id === 'x')
  assert.equal(xRow0.state, 'off')
  assert.equal(xRow0.tools, 0)
  assert.equal(toolOf('x_search_posts'), undefined)

  // 2. Connect fails cleanly when Grok CLI is not signed in.
  const failConnect = await call(ctx, 'connector-connect', { id: 'x' })
  assert.equal(failConnect.ok, false)
  assert.match(failConnect.error.message, /grok login/i)

  // 3. Sign in and connect -> state becomes ready and all 3 tools are registered.
  probeState = { installed: true, executable: '/usr/local/bin/grok', version: '0.2.40', signedIn: true }
  const connected = await call(ctx, 'connector-connect', { id: 'x' })
  assert.equal(connected.ok, true)
  const xRow1 = connected.value.connectors.find(c => c.id === 'x')
  assert.equal(xRow1.state, 'ready')
  assert.equal(xRow1.tools, 3)
  assert.equal(xRow1.account, 'Grok CLI 0.2.40')

  const searchTool = toolOf('x_search_posts')
  const userTool = toolOf('x_get_user')
  const threadTool = toolOf('x_get_thread')
  assert.ok(searchTool && userTool && threadTool, 'all 3 X connector tools should be registered')

  // 4. Configure model override and per-Bot offFor for b2.
  const updated = await call(ctx, 'connector-set', { id: 'x', model: 'grok-4.7', offFor: ['b2'] })
  assert.equal(updated.ok, true)
  assert.equal(updated.value.connectors.find(c => c.id === 'x').cli.model, 'grok-4.7')
  assert.deepEqual(updated.value.connectors.find(c => c.id === 'x').offFor, ['b2'])
  assert.deepEqual(rt.connectorOffFor('b2'), ['x_'])
  assert.deepEqual(rt.connectorOffFor('m1'), [])

  // 5. Authorized bot (m1) executes x_search_posts, x_get_user, and x_get_thread.
  const out = await searchTool.execute({ query: 'DS Bot', handles: ['@Fei2411'] }, { agent: { id: 'm1' } })
  assert.match(out, /Shipping DS Bot X connector/)
  assert.match(out, /https:\/\/x\.com\/Fei2411\/status\/12345678/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, 'grok-4.7')

  const userOut = await userTool.execute({ handle: '@Fei2411' }, { agent: { id: 'm1' } })
  assert.match(userOut, /FeiZ \(@Fei2411\)/)
  assert.match(userOut, /Building DS Bot/)

  const threadOut = await threadTool.execute({ url_or_id: 'https://x.com/Fei2411/status/12345678' }, { agent: { id: 'm1' } })
  assert.match(threadOut, /1\/ Thread start/)

  // 6. Excluded bot (b2) is denied by offFor defense-in-depth.
  const blocked = await searchTool.execute({ query: 'DS Bot' }, { agent: { id: 'b2' } })
  assert.match(blocked, /turned off for you/i)
  assert.equal(calls.length, 3)

  // 7. list_connectors and request_connector reflect X connector status and native tool names.
  const listTool = toolOf('list_connectors')
  const listed = await listTool.execute({}, { agent: { id: 'm1' } })
  assert.match(listed, /X \(x\).*connected/)
  const reqTool = toolOf('request_connector')
  const already = await reqTool.execute({ id: 'x', purpose: 'Check mentions' }, { agent: { id: 'm1' } })
  assert.match(already, /x_search_posts/)

  // 8. Disconnect removes tools and resets state to off.
  const disc = await call(ctx, 'connector-disconnect', { id: 'x' })
  assert.equal(disc.ok, true)
  assert.equal(disc.value.connectors.find(c => c.id === 'x').state, 'off')
  assert.equal(toolOf('x_search_posts'), undefined)
  assert.equal(toolOf('x_get_user'), undefined)
  assert.equal(toolOf('x_get_thread'), undefined)
})

test('X connector transitions to needs-sign-in on runtime auth failure and recovers on retry', async (t) => {
  let signedIn = true
  let failAuth = true
  const { ctx, home, rt } = setup({
    probe: async () => ({ installed: true, executable: '/usr/local/bin/grok', version: '0.2.40', signedIn }),
    run: async () => {
      if (failAuth) throw Object.assign(new Error('Grok CLI session expired'), { code: 'x/needs-sign-in' })
      return { data: { summary: 'Back online', posts: [], citations: [] }, text: '', citations: [], structured: true }
    },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const toolOf = name => rt.teamTools.find(d => d.name === name)

  await call(ctx, 'connector-connect', { id: 'x' })
  const tool = toolOf('x_search_posts')
  await assert.rejects(() => tool.execute({ query: 'hello' }, { agent: { id: 'm1' } }), /session expired/i)

  const afterFail = await call(ctx, 'state')
  assert.equal(afterFail.value.connectors.connectors.find(c => c.id === 'x').state, 'needs-sign-in')
  assert.equal(toolOf('x_search_posts'), undefined)

  failAuth = false
  signedIn = true
  const retried = await call(ctx, 'connector-retry', { id: 'x' })
  assert.equal(retried.ok, true)
  assert.equal(retried.value.connectors.find(c => c.id === 'x').state, 'ready')
  assert.ok(toolOf('x_search_posts'))
})
