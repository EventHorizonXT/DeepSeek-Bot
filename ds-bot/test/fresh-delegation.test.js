import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { SOURCE_KIND } from '../src/host/constants.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block.text ?? '').join('\n') : String(content ?? ''))
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })

async function waitFor(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

function makeSeed(overrides = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Coordinator', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Reviewer', role: 'Code Review', sessionId: 'b', model: 'mock/review-1', permission: 'workspace-write', workDir: '/tmp/reviewer-ws', createdAt: 2 },
      c: { id: 'c', name: 'Helper', role: 'Worker', sessionId: 'c', createdAt: 3 },
    },
    rooms: {
      r1: { id: 'r1', name: 'DevGroup', mode: 'admin', admin: 'a', members: ['a', 'b'], sessions: { a: 'ra', b: 'rb' }, log: [], seq: 0 },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
    ...overrides,
  }
}

async function startHost(seed = makeSeed()) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-fresh-delegation-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  // Honor Cordis `{ prepend: true }` ordering so pre-step middleware tests match production.
  const origOn = ctx.on
  ctx.on = (name, listener, options) => {
    if (options?.prepend === true) {
      ctx.calls.push(`on ${name} (prepend)`)
      ctx.listeners.set(name, [listener, ...(ctx.listeners.get(name) ?? [])])
      return () => {}
    }
    return origOn(name, listener, options)
  }
  const agents = new Map()
  const createdSessions = []
  const archivedSessions = []
  const unarchivedSessions = []
  const selectedModels = []
  const permissionWrites = []
  const closedLocalAgents = []
  const forgottenLocalAgents = []
  let nextCreated = 0

  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      const registeredTools = new Map()
      const deniedTools = new Set()
      agents.set(sessionId, {
        session: { id: sessionId, header: { cwd: '/tmp/reviewer-ws' }, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        registeredTools,
        deniedTools,
        status: 'idle',
        ctx: {
          fiber: { uid: 1, disposed: false },
          effect: () => () => {},
          tools: {
            register(def) {
              registeredTools.set(def.name, def)
              return () => registeredTools.delete(def.name)
            },
            restrict({ deny = [] } = {}) {
              for (const name of deny) deniedTools.add(name)
              return () => { for (const name of deny) deniedTools.delete(name) }
            },
          },
        },
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }

  const archivedSet = new Set()
  const permissionPresets = {
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'full-access', name: 'Full access' },
      ],
    }),
    resolve: name => name,
    set(session, preset) { permissionWrites.push({ sessionId: session.id, preset }) },
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async path => ({ id: `ws:${path}`, path }),
      create: async path => ({ id: `ws:${path}`, path }),
      get archivedSessionIds() { return [...archivedSet] },
      archiveSession: async (sid, opts) => {
        archivedSet.add(sid)
        archivedSessions.push({ sid, opts })
      },
      unarchiveSession: async (sid) => {
        archivedSet.delete(sid)
        unarchivedSessions.push(sid)
      },
    },
    sessionController: {
      create: async (opts) => {
        const sessionId = `fresh-s${++nextCreated}`
        createdSessions.push({ sessionId, opts })
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async (req) => { selectedModels.push(req) },
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  ctx.get = key => (key === 'agents' ? agents : key === 'permissionPresets' ? permissionPresets : undefined)

  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }

  const rt = createRuntime(ctx, { home })
  const origCloseLocal = rt.closeLocalAgentSession
  const origForgetLocal = rt.forgetLocalAgentSession
  rt.closeLocalAgentSession = async (sid, reason) => {
    closedLocalAgents.push({ sid, reason })
    return origCloseLocal?.(sid, reason)
  }
  rt.forgetLocalAgentSession = (sid) => {
    forgottenLocalAgents.push(sid)
    return origForgetLocal?.(sid)
  }
  await rt.load()

  let seq = 0
  const emit = (id, type, data, extra) => {
    const agent = agentOf(id)
    if (type === 'turn/start') agent.status = 'running'
    if (type === 'turn/end') agent.status = 'idle'
    if (type === 'user/message') agent.session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agent.session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const guardCheck = (name, sessionId, args = {}) => {
    for (const fn of ctx.guards ?? []) {
      const verdict = fn({ name, arguments: args, agent: agentOf(sessionId) })
      if (verdict !== undefined) return verdict
    }
    return undefined
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return {
    rt, ctx, home, agents, agentOf, emit, tool, call, guardCheck, stop,
    createdSessions, archivedSessions, unarchivedSessions, selectedModels, permissionWrites,
    closedLocalAgents, forgottenLocalAgents, archivedSet,
  }
}

test('delegate_work defaults to fresh: false and preserves existing continuous main-chat delivery', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const receipt = await host.tool('delegate_work', { to: 'Reviewer', goal: 'Check PR #100 in continuous chat' }, 'a')
  assert.match(receipt, /Delegated work #W1 to Reviewer\./)
  assert.doesNotMatch(receipt, /fresh isolated context/)
  assert.equal(host.createdSessions.length, 0, 'fresh: false must not create an isolated session')

  const mainCalls = host.agentOf('b').calls.filter(([kind]) => kind === 'followup')
  assert.equal(mainCalls.length, 1, 'target main chat receives the delegated work')
  assert.match(textOf(mainCalls[0][1].content), /Check PR #100 in continuous chat/)
})

test('delegate_work({ fresh: true }) isolates context, survives save/indexSessions, enforces tool isolation, returns result, and auto-archives', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // Seed prior history on Reviewer's continuous main chat.
  host.agentOf('b').session.deriveMessages().push(
    { role: 'user', content: [{ type: 'text', text: 'Secret prior main chat topic' }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: 'Previous main chat reply' }] },
  )

  const receipt = await host.tool('delegate_work', {
    to: 'Reviewer',
    goal: 'Audit authentication middleware for race conditions',
    fresh: true,
  }, 'a')
  assert.match(receipt, /Delegated work #W1 to Reviewer in a fresh isolated context\./)
  assert.equal(host.createdSessions.length, 1)

  const freshSid = host.createdSessions[0].sessionId
  assert.notEqual(freshSid, 'b')

  // Reviewer's continuous main chat is completely untouched and no legacy bot.tasks[] is created.
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat must receive zero deliveries')
  assert.equal(host.rt.botOf('b').sessionId, 'b')
  assert.equal(host.rt.botOf('b').tasks, undefined, 'must not revive legacy bot.tasks[]')
  assert.equal(host.rt.botOf('b').segments, undefined)
  const stateView = (await host.call('state', {})).value
  const reviewerView = stateView.bots.find(bot => bot.id === 'b')
  assert.equal(reviewerView.sessionId, 'b')
  assert.equal(reviewerView.tasks, undefined)

  // Fresh session inherits permissions and receives the delegated work message.
  assert.ok(host.permissionWrites.some(entry => entry.sessionId === freshSid && entry.preset === 'workspace-write'))
  const freshFollowups = host.agentOf(freshSid).calls.filter(([kind]) => kind === 'followup')
  assert.equal(freshFollowups.length, 1)
  const msg = freshFollowups[0][1]
  assert.match(textOf(msg.content), /Audit authentication middleware for race conditions/)
  assert.equal(host.agentOf(freshSid).session.deriveMessages().length, 0, 'fresh session starts empty with no main-chat messages')

  // Ownership survives rt.save() -> store.js:indexSessions() -> syncScopedTools().
  assert.equal(host.rt.isBotSession(freshSid), true)
  assert.equal(host.rt.selfOf(freshSid), 'b')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), true)
  await host.rt.save()
  assert.equal(host.rt.isBotSession(freshSid), true, 'fresh session ownership must survive indexSessions()')
  assert.equal(host.rt.selfOf(freshSid), 'b')

  // Tool isolation: ask_back stays available; interactive user cards, schedules, and read_own_chat are hidden & guarded.
  const hiddenTeam = host.rt.hiddenTeamToolsFor(freshSid)
  const hiddenSession = host.rt.hiddenSessionTools(freshSid)
  assert.equal(hiddenTeam.has('ask_back'), false, 'ask_back must stay available in fresh delegation')
  assert.equal(hiddenTeam.has('bot_recall'), false, 'bot_recall must stay available to inherit memory')
  for (const name of ['read_own_chat', 'ask_user', 'show_view', 'request_secret', 'request_connector', 'browser_handoff', 'prepare_ds_bot_issue', 'open_canvas', 'open_reader', 'group_schedule_create']) {
    assert.equal(hiddenTeam.has(name), true, `${name} must be hidden from fresh delegation`)
    assert.ok(host.guardCheck(name, freshSid), `${name} must be refused by tools.guard`)
  }
  for (const name of ['plugin_manager', 'schedule_create', 'schedule_edit', 'mail_send', 'computer_handoff']) {
    assert.equal(hiddenSession.has(name), true, `${name} must be hidden from fresh delegation`)
    assert.ok(host.guardCheck(name, freshSid), `${name} must be refused by tools.guard`)
  }

  // Run the isolated turn on freshSid and verify foreground activity/workView stay clean.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: msg.content, source: msg.source })
  assert.equal(host.rt.taskOwners.get(freshSid)?.fresh, true)
  assert.equal(host.rt.taskOwners.get(freshSid)?.taskId, undefined, 'fresh session must never fabricate a legacy taskId')
  assert.equal(host.rt.activityView().b, undefined, 'fresh delegation must not clobber target Bot sidebar activity')
  assert.equal(host.rt.workView().b, undefined, 'fresh delegation must not clobber target Bot sidebar workView')
  host.emit(freshSid, 'assistant/message', assistantText('Found 0 P0 issues and 1 P1 locking gap in auth.js.'))
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Caller (Chief) receives the returned result, and freshSid auto-archives cleanly.
  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)), 'fresh session must auto-archive on settlement')
  assert.ok(await waitFor(() => host.agentOf('a').calls.some(([kind, m]) => kind === 'followup' && /Found 0 P0 issues/.test(textOf(m.content)))), 'caller must receive returned result')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), false)
  assert.equal(host.rt.isBotSession(freshSid), false)
  assert.equal(host.rt.taskOwners.has(freshSid), false)
  assert.equal(host.rt.state.exchangeTurns?.[freshSid], undefined, 'retired fresh session must not leave exchangeTurns residue')
  assert.equal(host.unarchivedSessions.includes(freshSid), false, 'keepCurrent must never unarchive a retired fresh session')
  assert.ok(host.closedLocalAgents.some(item => item.sid === freshSid))
  assert.ok(host.forgottenLocalAgents.includes(freshSid))
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat stays untouched through full lifecycle')
})

test('delegate_work({ fresh: true }) supports ask_back -> answer_work -> completion on the same isolated session', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Verify schema migration rollback', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  // Turn 1 on freshSid calls ask_back and yields.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })
  const askRes = await host.tool('ask_back', { question: 'Should rollback drop the staging table?' }, freshSid)
  assert.match(askRes, /Sent your question on work #W1 to Chief/)
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'yielded' } })

  // Wait a tick: freshSid MUST stay active and NOT archived while waiting for answer_work.
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(host.archivedSessions.length, 0, 'fresh session must not archive while waiting on ask_back')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), true)
  assert.equal(host.rt.isBotSession(freshSid), true)

  // Chief receives the ask_back wake on its own chat, answers it, and closes its turn.
  assert.ok(await waitFor(() => host.agentOf('a').calls.some(([kind, m]) => kind === 'followup' && /Should rollback drop the staging table/.test(textOf(m.content)))), 'caller must receive ask_back question')
  const askWakeMsg = host.agentOf('a').calls.find(([kind, m]) => kind === 'followup' && /Should rollback drop the staging table/.test(textOf(m.content)))[1]
  host.emit('a', 'turn/start', { turn: 1 })
  host.emit('a', 'user/message', { content: askWakeMsg.content, source: askWakeMsg.source })
  const ansRes = await host.tool('answer_work', { work_id: 'W1', answer: 'Yes, drop the staging table.' }, 'a')
  assert.match(ansRes, /Answered Reviewer on work #W1/)
  host.emit('a', 'assistant/message', assistantText('[PASS]'))
  host.emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(host.agentOf('b').calls.length, 0, 'answer_work must not deliver to Reviewer main chat')
  const answerFollowups = host.agentOf(freshSid).calls.filter(([kind]) => kind === 'followup')
  assert.equal(answerFollowups.length, 2, 'answer_work must deliver to the isolated fresh session')
  const ansMsg = answerFollowups[1][1]
  assert.match(textOf(ansMsg.content), /Yes, drop the staging table/)

  // Turn 2 on freshSid finishes the work.
  host.emit(freshSid, 'turn/start', { turn: 2 })
  host.emit(freshSid, 'user/message', { content: ansMsg.content, source: ansMsg.source })
  host.emit(freshSid, 'assistant/message', assistantText('Verified rollback drops staging table cleanly.'))
  host.emit(freshSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.ok(await waitFor(() => host.agentOf('a').calls.some(([kind, m]) => kind === 'followup' && /Verified rollback drops staging table/.test(textOf(m.content)))))
})

test('cancel_work on a fresh: true delegation aborts, auto-archives, and leaves zero cancel note in target main chat', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Long audit task to cancel', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })

  const cancelRes = await host.tool('cancel_work', { target: 'W1', reason: 'Superseded by new PR' }, 'a')
  assert.match(cancelRes, /Cancelled #W1 silently/)

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.ok(host.agentOf(freshSid).calls.some(([kind]) => kind === 'cancel'), 'in-flight fresh turn must be cancelled')
  assert.equal(host.agentOf('b').calls.length, 0, 'target main chat must receive zero cancel notes')
  const fg = host.rt.coordDb.getForegroundWork('b')
  const fgInbox = fg ? host.rt.coordDb.listInbox(fg.workId, { unreadOnly: true }) : []
  assert.equal(fgInbox.length, 0, 'target foreground inbox must not receive a cancel note for a fresh work')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), false)
})

test('fresh: true terminal failure auto-archives session and cleans up bot.failures and bot.blocked', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Task that hits fatal error', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'INPUT_CONTENT_BLOCKED', message: 'Blocked content' } } })

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.equal(host.rt.botOf('b').failures?.[freshSid], undefined, 'fresh session failure must not linger on bot.failures')
  assert.equal(host.rt.botOf('b').blocked, undefined, 'fresh session blocking error must not linger on bot.blocked')
  assert.equal(host.rt.isFreshDelegationSession(freshSid), false)
  assert.equal(host.rt.taskOwners.has(freshSid), false)
})

test('fresh: true runs concurrently without blocking on target Bot active main-chat turn', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // Target Bot main chat is actively running a user turn.
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'user/message', { content: [{ type: 'text', text: 'Busy main task' }], source: { kind: 'user' } })

  const receipt = await host.tool('delegate_work', { to: 'Reviewer', goal: 'Parallel fresh audit', fresh: true }, 'a')
  assert.match(receipt, /fresh isolated context/)
  const freshSid = host.createdSessions[0].sessionId
  const freshFollowups = host.agentOf(freshSid).calls.filter(([kind]) => kind === 'followup')
  assert.equal(freshFollowups.length, 1, 'fresh delegation must dispatch immediately onto its own session')
  assert.equal(host.agentOf('b').calls.length, 0, 'busy main chat must remain undisturbed')
})

test('fresh: true validation, request_id conflict, wait-cycle refusal, and rollback create zero leaked sessions', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // 1. deliver_to: 'user' + fresh: true refused
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Say hi', deliver_to: 'user', fresh: true }, 'a'),
    /cannot be combined with deliver_to "user"/,
  )
  // 2. group chat + fresh: true refused
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Review in group', fresh: true }, 'ra'),
    /in a group chat, leave fresh false/,
  )
  // 3. non-boolean fresh refused
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Invalid type', fresh: 'true' }, 'a'),
    /"?fresh"? must be a boolean/,
  )
  assert.equal(host.createdSessions.length, 0)

  // 4. request_id conflict when fresh differs
  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Dedup test task', fresh: false, request_id: 'req-fresh-1' }, 'a')
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Reviewer', goal: 'Dedup test task', fresh: true, request_id: 'req-fresh-1' }, 'a'),
    /already used for a different request/,
  )
  assert.equal(host.createdSessions.length, 0)

  // 5. wait-cycle refusal happens BEFORE opening a fresh session
  const workToReviewer = host.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.ok(workToReviewer)
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'user/message', {
    content: [{ type: 'text', text: '[Work #W1 from Chief]\nDedup test task' }],
    source: { kind: SOURCE_KIND, role: 'request', coordWorkId: workToReviewer.workId, exchangeId: workToReviewer.workId, senderSessionId: 'a' },
  })
  const cycleMsg = await host.tool('delegate_work', { to: 'Chief', goal: 'Cycle back with fresh', fresh: true }, 'b')
  assert.match(cycleMsg, /waiting for the result of the work you are doing/)
  assert.equal(host.createdSessions.length, 0, 'wait-cycle refusal must not create any fresh session')

  // 6. rollback archives newly created fresh session if recordPairExchange throws
  const origRecord = host.rt.recordPairExchange
  host.rt.recordPairExchange = async () => { throw new Error('simulated pair-log failure') }
  await assert.rejects(
    () => host.tool('delegate_work', { to: 'Helper', goal: 'Rollback fresh test', fresh: true }, 'a'),
    /simulated pair-log failure/,
  )
  host.rt.recordPairExchange = origRecord
  assert.equal(host.createdSessions.length, 1)
  const rolledBackSid = host.createdSessions[0].sessionId
  assert.ok(host.archivedSessions.some(item => item.sid === rolledBackSid), 'failed fresh dispatch must roll back and archive session')
  assert.equal(host.rt.isFreshDelegationSession(rolledBackSid), false)
  assert.equal(host.rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).filter(w => w.kind === 'task').length, 0)
})

test('reconcileFreshDelegations restores active fresh ownership and archives orphaned terminal fresh sessions after restart', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  const db = host.rt.coordDb
  db.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
  db.ensureForegroundWork({ botId: 'b', sessionId: 'b' })

  // Active fresh work surviving a restart (e.g. mid-ask_back)
  db.createWork({
    workId: 'w-active-fresh',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:w-active-fresh',
    status: 'waiting',
    sessionId: 'orphan-active-fresh',
    meta: { fresh: true, freshSessionId: 'orphan-active-fresh' },
  })
  // Terminal fresh work whose session was not archived before crash
  db.createWork({
    workId: 'w-done-fresh',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:w-done-fresh',
    status: 'done',
    sessionId: 'orphan-done-fresh',
    meta: { fresh: true, freshSessionId: 'orphan-done-fresh' },
  })
  // Defensive guard: a corrupted work pointing at bot's foreground chat must NEVER archive 'b'
  db.createWork({
    workId: 'w-corrupt-fg',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:w-corrupt-fg',
    status: 'done',
    sessionId: 'b',
    meta: { fresh: true },
  })

  await host.rt.reconcileFreshDelegations()

  assert.equal(host.rt.isFreshDelegationSession('orphan-active-fresh'), true)
  assert.equal(host.rt.isBotSession('orphan-active-fresh'), true)
  assert.equal(host.rt.selfOf('orphan-active-fresh'), 'b')
  assert.ok(host.archivedSessions.some(item => item.sid === 'orphan-done-fresh'), 'unarchived terminal fresh session must be archived on reconcile')
  assert.equal(host.archivedSessions.some(item => item.sid === 'b'), false, 'bot main chat must never be archived by reconcile')
})

test('fresh: true pre-step strips unread foreground notes so main-chat notes never leak or get acked', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  // Queue a silent foreground note for Reviewer's continuous main chat.
  await host.tool('note_bot', { to: 'Reviewer', note: 'Private foreground FYI for Reviewer main chat only' }, 'a')
  const fg = host.rt.coordDb.getForegroundWork('b')
  assert.ok(fg)
  const beforeUnread = host.rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
  assert.equal(beforeUnread.length, 1, 'foreground note must be queued unread before fresh delegation')

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Isolated fresh audit without foreground notes', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const freshMsg = host.agentOf(freshSid).calls.find(([kind]) => kind === 'followup')[1]

  // Run the full agent/pre-step middleware chain (outermost parts.js -> dsh-adapter.js -> terminal).
  const preStepListeners = host.ctx.listeners.get('agent/pre-step') ?? []
  const runPreStepChain = async (payload) => {
    let idx = 0
    const next = async () => {
      if (idx >= preStepListeners.length) return { kind: 'enter', messages: payload.messages }
      const fn = preStepListeners[idx++]
      return fn(payload, next)
    }
    return next()
  }
  const decision = await runPreStepChain({
    agent: host.agentOf(freshSid),
    step: 1,
    messages: [freshMsg],
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(decision.kind, 'enter')
  const joined = decision.messages.map(m => textOf(m?.content)).join('\n')
  assert.match(joined, /Isolated fresh audit without foreground notes/)
  assert.doesNotMatch(joined, /Private foreground FYI for Reviewer main chat only/, 'foreground silent notes must never leak into fresh delegation')

  // Emitting the admitted messages must keep the foreground note unread for Reviewer's main chat.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  for (const m of decision.messages) host.emit(freshSid, 'user/message', { content: m.content, source: m.source })
  host.emit(freshSid, 'assistant/message', assistantText('Clean isolated audit complete.'))
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  const afterUnread = host.rt.coordDb.listInbox(fg.workId, { unreadOnly: true })
  assert.equal(afterUnread.length, 1, 'foreground note must remain unread for Reviewer main chat')
})

test('fresh: true supports nested sub-delegation returning to the fresh session and stop_bot reporting isolated fresh work', async (t) => {
  const host = await startHost()
  t.after(host.stop)

  await host.tool('delegate_work', { to: 'Reviewer', goal: 'Audit database migrations with Helper', fresh: true }, 'a')
  const freshSid = host.createdSessions[0].sessionId
  const reqMsg = host.agentOf(freshSid).calls[0][1]

  // Reviewer runs inside freshSid and delegates sub-work to Helper.
  host.emit(freshSid, 'turn/start', { turn: 1 })
  host.emit(freshSid, 'user/message', { content: reqMsg.content, source: reqMsg.source })
  const subReceipt = await host.tool('delegate_work', { to: 'Helper', goal: 'Inspect lock table schema' }, freshSid)
  assert.match(subReceipt, /Delegated work #W2 to Helper/)
  host.emit(freshSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Helper finishes #W2 -> result returns to freshSid (NEVER to Reviewer main chat 'b').
  const helperMsg = host.agentOf('c').calls.find(([kind]) => kind === 'followup')[1]
  host.emit('c', 'turn/start', { turn: 1 })
  host.emit('c', 'user/message', { content: helperMsg.content, source: helperMsg.source })
  host.emit('c', 'assistant/message', assistantText('Lock table uses WAL with busy_timeout=5000.'))
  host.emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.ok(await waitFor(() => host.agentOf(freshSid).calls.some(([kind, m]) => kind === 'followup' && /Lock table uses WAL/.test(textOf(m.content)))), 'sub-work result must return to freshSid')
  assert.equal(host.agentOf('b').calls.length, 0, 'Reviewer main chat must receive zero sub-work replies')

  // Verify stop_bot targeting a Bot running ONLY an isolated fresh work reports the right place and leaves zero stop note on main chat.
  const subReplyMsg = host.agentOf(freshSid).calls.find(([kind, m]) => kind === 'followup' && /Lock table uses WAL/.test(textOf(m.content)))[1]
  host.emit(freshSid, 'turn/start', { turn: 2 })
  host.emit(freshSid, 'user/message', { content: subReplyMsg.content, source: subReplyMsg.source })
  const stopMsg = await host.tool('stop_bot', { bot: 'Reviewer', reason: 'No longer needed' }, 'a')
  assert.match(stopMsg, /an isolated fresh work/, 'stop_bot must report stopping an isolated fresh work')
  assert.match(stopMsg, /stopped and archived/)
  assert.ok(await waitFor(() => host.archivedSessions.some(item => item.sid === freshSid)))
  assert.equal(host.agentOf('b').calls.length, 0, 'stop_bot on only-fresh work must leave main chat untouched')
})
