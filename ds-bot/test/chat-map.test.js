import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CHAT_MAP_MARKER,
  applyBranchCollapse,
  buildHeuristicMap,
  computeFlowGraph,
  lineageOf,
  mergeTodos,
  parseAiChatMap,
} from '../src/shared/chat-map.js'
import { chatMapRoutes, install as installChatMap } from '../src/host/chat-map.js'

function makeTurn(turn, prompt, response, extra = {}) {
  return {
    turn,
    sessionId: extra.sessionId ?? 's1',
    messageId: extra.messageId ?? `event:${turn * 10}`,
    role: 'prompt',
    prompt,
    response,
    speaker: extra.speaker ?? null,
    partIndex: extra.partIndex ?? 0,
    isCurrentPart: extra.isCurrentPart ?? true,
    time: extra.time ?? 1_700_000_000_000 + turn * 60_000,
    snippet: prompt.slice(0, 120),
    group: Boolean(extra.group),
  }
}

test('buildHeuristicMap returns clean empty map when there are no turns while preserving manual to-dos', () => {
  const map = buildHeuristicMap({
    scopeId: 'b1',
    scopeKind: 'bot',
    sessionId: 's1',
    turns: [],
    existingTodos: [{ id: 'u1', text: 'Check billing dashboard', done: false, source: 'user' }],
    now: 1000,
  })
  assert.equal(map.origin, null)
  assert.deepEqual(map.nodes, [])
  assert.deepEqual(map.branches, [])
  assert.equal(map.todos.length, 1)
  assert.equal(map.todos[0].text, 'Check billing dashboard')
})

test('buildHeuristicMap detects Chinese & English branches, merges back to main, open tangents, and to-dos', () => {
  const turns = [
    makeTurn(1, '帮我排查 OAuth token 刷新死循环的问题', '我先检查一下 auth middleware 的 refresh 重试逻辑。'),
    makeTurn(2, '顺便问一下 CI 上 Node 24 偶发端口冲突怎么修', '这是因为测试硬编码了 8765 端口。\n- [ ] 给 CI 测试补动态端口分配'),
    makeTurn(3, '那先加个动态端口工具函数吧', '好的，已补充 port helper。'),
    makeTurn(4, '回到刚才的 OAuth token 刷新死循环，发现 401 并发触发了两次', '结论：我们需要 single-flight refresh lock。\nTODO: 补充多标签页并发 401 回归测试'),
    makeTurn(5, '另外深色模式下头像边框有一点发虚，稍后排查', '收到，先记下来稍后核查高分屏描边。'),
  ]
  const map = buildHeuristicMap({
    scopeId: 'b1',
    scopeKind: 'bot',
    sessionId: 's1',
    turns,
    now: 2000,
  })
  assert.equal(map.mode, 'heuristic')
  assert.equal(map.origin.turn, 1)
  assert.match(map.origin.title, /OAuth token/)
  assert.equal(map.nodes.length, 5)
  assert.equal(map.nodes[0].kind, 'origin')
  assert.equal(map.nodes[0].lane, 0)
  // Turn 2 & 3 fork onto a side branch, turn 4 merges back onto main.
  assert.equal(map.nodes[1].branchId, 'b1')
  assert.equal(map.nodes[1].lane, 1)
  assert.equal(map.nodes[2].branchId, 'b1')
  assert.equal(map.nodes[3].branchId, 'main')
  assert.equal(map.nodes[3].lane, 0)
  assert.equal(map.nodes[3].kind, 'merge')
  assert.equal(map.nodes[3].mergeFromBranchId, 'b1')
  assert.equal(map.nodes[3].mergeFromNodeId, map.nodes[2].id)
  const b1 = map.branches.find(b => b.id === 'b1')
  assert.equal(b1.status, 'merged')
  // Turn 5 opens a second unmerged side branch.
  assert.equal(map.nodes[4].branchId, 'b2')
  const b2 = map.branches.find(b => b.id === 'b2')
  assert.equal(b2.status, 'open')
  // Both checkbox and TODO line extracted.
  assert.ok(map.todos.some(td => td.text.includes('动态端口分配')))
  assert.ok(map.todos.some(td => td.text.includes('多标签页并发 401')))
  // Inline mid-sentence TODO / 待办 extraction.
  const inlineMap = buildHeuristicMap({
    scopeId: 'b1',
    sessionId: 's1',
    turns: [makeTurn(1, '检查端口冲突？TODO: 改用动态端口。待办：补 Windows 回归测试。', '好的')],
  })
  assert.ok(inlineMap.todos.some(td => td.text.includes('改用动态端口')))
  assert.ok(inlineMap.todos.some(td => td.text.includes('补 Windows 回归测试')))
})

test('buildHeuristicMap compacts long linear conversations while preserving origin and tail turn ranges', () => {
  const turns = Array.from({ length: 28 }, (_, i) =>
    makeTurn(i + 1, `Update OAuth middleware check step ${i + 1}`, `Finished OAuth middleware step ${i + 1}.`),
  )
  const map = buildHeuristicMap({ scopeId: 'b1', sessionId: 's1', turns })
  assert.ok(map.nodes.length <= 20, `expected <= 20 nodes, got ${map.nodes.length}`)
  assert.equal(map.nodes[0].turn, 1)
  assert.ok(map.nodes.some(n => Number.isInteger(n.endTurn) && n.endTurn > n.turn))
})

test('parseAiChatMap validates anchors against real turns, fixes bad DAG links, and strips code fences', () => {
  const turns = [
    makeTurn(1, 'Start migration', 'Planning steps', { messageId: 'm-1' }),
    makeTurn(2, 'Side question on fonts', 'Answered font fallback', { messageId: 'm-2' }),
    makeTurn(3, 'Back to migration', 'Completed schema update', { messageId: 'm-3' }),
  ]
  const raw = '```json\n' + JSON.stringify({
    origin: { title: 'Schema migration', summary: 'Migrate old config safely.', turn: 1 },
    branches: [
      { id: 'main', label: 'Migration', status: 'active' },
      { id: 'b1', label: 'Font fallback', status: 'merged', forkFromNodeId: 'n1', mergeIntoNodeId: 'n3' },
    ],
    nodes: [
      { id: 'n1', title: 'Kick off migration', summary: 'Initial plan', kind: 'origin', branchId: 'main', parentId: 'n3', turn: 1 },
      { id: 'n2', title: 'Font fallback check', summary: 'Checked CJK fallback', kind: 'branch', branchId: 'b1', parentId: 'n999', turn: 2 },
      { id: 'n3', title: 'Finish migration', summary: 'Applied schema', kind: 'step', branchId: 'main', parentId: 'n1', mergeFromBranchId: 'b1', turn: 99 },
    ],
    todos: [
      { text: 'Verify rollback script on staging', done: false, nodeId: 'n3', turn: 3 },
    ],
  }) + '\n```'

  const parsed = parseAiChatMap(raw, {
    scopeId: 'b1',
    sessionId: 's1',
    turns,
    model: { provider: 'deepseek', model: 'deepseek-chat' },
    now: 5000,
  })
  assert.ok(parsed)
  assert.equal(parsed.mode, 'ai')
  assert.equal(parsed.nodes[0].parentId, null, 'origin never gets a forward cycle parent')
  assert.equal(parsed.nodes[1].parentId, 'n1', 'invalid parent falls back to prior main node')
  assert.equal(parsed.nodes[2].turn, 3, 'out-of-range AI turn snaps to nearest real turn')
  assert.equal(parsed.nodes[2].messageId, 'm-3', 'inherits authoritative messageId from real turn')
  assert.equal(parsed.nodes[2].kind, 'merge', 'merging step promotes to merge kind')
  assert.equal(parsed.nodes[2].mergeFromNodeId, 'n2')
  assert.equal(parsed.todos.length, 1)
  assert.equal(parsed.todos[0].messageId, 'm-3')
  assert.equal(parseAiChatMap('not json at all', { scopeId: 'b1', sessionId: 's1', turns }), null)
})

test('mergeTodos preserves manual entries, completion ticks, dismissed tombstones, and room todos', () => {
  const existing = [
    { id: 'u1', text: 'Manual reminder', done: false, source: 'user' },
    { id: 'td1', text: 'Add regression test', done: true, source: 'ai' },
    { id: 'td2', text: 'Dismissed noise', dismissed: true },
  ]
  const extracted = [
    { text: 'Add regression test', done: false, source: 'ai', turn: 4 },
    { text: 'Dismissed noise', done: false, source: 'ai', turn: 2 },
    { text: 'Fresh follow-up', done: false, source: 'ai', turn: 5 },
  ]
  const roomTodos = [
    { id: 'rt-9', text: 'Group launch checklist', done: false },
  ]
  const { visible, stored } = mergeTodos(existing, extracted, { roomTodos, now: 100 })
  assert.ok(visible.some(t => t.id === 'u1' && t.source === 'user'))
  assert.ok(visible.some(t => t.text === 'Add regression test' && t.done === true))
  assert.equal(visible.some(t => t.text === 'Dismissed noise'), false)
  assert.ok(visible.some(t => t.text === 'Fresh follow-up' && t.done === false))
  assert.ok(visible.some(t => t.syncedRoomTodoId === 'rt-9' && t.source === 'room'))
  assert.ok(stored.some(t => t.dismissed === true && t.text === 'Dismissed noise'))
})

test('computeFlowGraph, applyBranchCollapse, and lineageOf produce aligned curves and stubs', () => {
  const nodes = [
    { id: 'n1', branchId: 'main', lane: 0, kind: 'origin', status: 'done', parentId: null },
    { id: 'n2', branchId: 'b1', lane: 1, kind: 'branch', status: 'done', parentId: 'n1' },
    { id: 'n3', branchId: 'b1', lane: 1, kind: 'branch', status: 'done', parentId: 'n2' },
    { id: 'n4', branchId: 'main', lane: 0, kind: 'merge', status: 'done', parentId: 'n1', mergeFromBranchId: 'b1', mergeFromNodeId: 'n3' },
    { id: 'n5', branchId: 'b2', lane: 1, kind: 'open', status: 'open', parentId: 'n4' },
  ]
  const centers = { n1: 20, n2: 76, n3: 132, n4: 188, n5: 244 }
  const graph = computeFlowGraph(nodes, centers, { openBranches: new Set(['b2']) })
  assert.equal(graph.maxLane, 1)
  assert.ok(graph.edges.some(e => e.kind === 'main' && e.fromId === 'n1' && e.toId === 'n4'))
  assert.ok(graph.edges.some(e => e.kind === 'fork' && e.fromId === 'n1' && e.toId === 'n2' && e.d.includes('C ')))
  assert.ok(graph.edges.some(e => e.kind === 'branch' && e.fromId === 'n2' && e.toId === 'n3'))
  assert.ok(graph.edges.some(e => e.kind === 'merge' && e.fromId === 'n3' && e.toId === 'n4' && e.d.includes('C ')))
  assert.equal(graph.stubs.length, 1)
  assert.equal(graph.stubs[0].branchId, 'b2')

  const focus = lineageOf(nodes, graph.edges, 'n2')
  assert.ok(focus.nodeIds.has('n1') && focus.nodeIds.has('n2') && focus.nodeIds.has('n3') && focus.nodeIds.has('n4'))
  assert.equal(focus.nodeIds.has('n5'), false)

  // Collapsing b1 folds n3 away, yet merge edge still reconnects cleanly from n2 to n4.
  const collapsed = applyBranchCollapse(nodes, new Set(['b1']))
  assert.equal(collapsed.visibleNodes.length, 4)
  assert.equal(collapsed.hiddenCountByHead.get('n2'), 1)
  const foldedGraph = computeFlowGraph(collapsed.visibleNodes, centers, { openBranches: new Set(['b2']) })
  assert.ok(foldedGraph.edges.some(e => e.kind === 'merge' && e.fromId === 'n2' && e.toId === 'n4'))
})

test('host chat-map lifecycle: read heuristic, AI analyze + atomic persist, stale count, todo CRUD, group sync, and cleanup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-chat-map-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  let events = [
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
    { seq: 2, type: 'user/message', time: 1001, data: { turn: 1, text: 'Investigate slow startup with SECRET_VALUE' } },
    { seq: 3, type: 'assistant/message', time: 1002, data: { turn: 1, text: 'Checking boot profiler.\n- [ ] Trim cold CSS' } },
    { seq: 4, type: 'turn/start', time: 2000, data: { turn: 2 } },
    { seq: 5, type: 'user/message', time: 2001, data: { turn: 2, text: 'btw check tray icon padding on macOS' } },
    { seq: 6, type: 'assistant/message', time: 2002, data: { turn: 2, text: 'Adjusted padding by 2px.' } },
  ]
  const deleteHooks = []
  const roomTodos = []
  const bot = { id: 'b1', sessionId: 's1', name: 'Chief', model: 'deepseek/chat' }
  const room = { id: 'r1', sessionId: 'rs1', name: 'Design', members: ['b1'], admin: 'b1', todos: roomTodos }
  let capturedPrompt = ''

  const rt = {
    home,
    config: {},
    ctx: {
      sessionController: {
        page: async ({ address }) => ({
          records: (address.sessionId === 's1' || address.sessionId === 'rs1' ? events : []).map(event => ({ event })),
          hasMore: false,
        }),
      },
      llm: { resolveModelInfo: async () => ({ defaultMaxTokens: 4096, reasoning: { efforts: [{ id: 'off' }] } }) },
      effect: () => {},
    },
    botOf: id => (id === 'b1' ? bot : undefined),
    chatOf: id => (id === 'b1' ? 's1' : undefined),
    chatOwners: new Map([['s1', 'b1']]),
    roomOf: id => (id === 'r1' ? room : undefined),
    roomOwners: new Map([['rs1', 'r1']]),
    sessionOfRoom: r => r.sessionId,
    pastOwners: new Map(),
    partsOf: (botId, roomId) => (roomId === 'r1' ? [{ sessionId: 'rs1' }] : botId === 'b1' ? [{ sessionId: 's1' }] : []),
    desiredModel: async () => 'deepseek/chat',
    defaultModel: async () => 'deepseek/chat',
    redactGroupVault: (_sid, value) => String(value).replaceAll('SECRET_VALUE', '[redacted]'),
    tagUsage: msgs => msgs,
    assembleLlm: async (opts) => {
      capturedPrompt = opts.messages[0].content[0].text
      return {
        finish: { kind: 'stop' },
        blocks: () => [{
          type: 'text',
          text: JSON.stringify({
            origin: { title: 'Slow startup investigation', summary: 'Profile cold boot.', turn: 1 },
            branches: [
              { id: 'main', label: 'Startup perf', status: 'active' },
              { id: 'b1', label: 'Tray padding', status: 'open', forkFromNodeId: 'n1' },
            ],
            nodes: [
              { id: 'n1', title: 'Profile cold startup', summary: 'Inspect eager modules', kind: 'origin', branchId: 'main', parentId: null, turn: 1 },
              { id: 'n2', title: 'Check tray icon padding', summary: 'Adjusted by 2px', kind: 'branch', status: 'open', branchId: 'b1', parentId: 'n1', turn: 2 },
            ],
            todos: [
              { text: 'Trim cold CSS bundle', done: false, nodeId: 'n1', turn: 1 },
            ],
          }),
        }],
      }
    },
    addRoomTodo: async (_roomId, text) => {
      const entry = { id: `rt-${roomTodos.length + 1}`, text, done: false }
      roomTodos.push(entry)
      return entry
    },
    setRoomTodoDone: async (_roomId, id, done) => {
      const found = roomTodos.find(item => item.id === id)
      if (found) found.done = done
      return found
    },
    onBotDelete: fn => deleteHooks.push(fn),
    load: async () => {},
    warn: () => {},
  }

  installChatMap(rt)
  const routes = chatMapRoutes(rt)
  assert.equal(routes['chat-map-read'].readOnly, true)
  assert.equal(routes['chat-map-analyze'].readOnly, false)

  // 1. Instant heuristic read with secret redacted.
  const initial = await routes['chat-map-read'].handler({ body: { sessionId: 'b1' } })
  assert.equal(initial.map.mode, 'heuristic')
  assert.equal(initial.staleCount, 0)
  assert.equal(JSON.stringify(initial.map).includes('SECRET_VALUE'), false)
  assert.ok(initial.map.todos.some(item => item.text.includes('Trim cold CSS')))

  // 2. Add manual todo before AI analyze.
  const added = await routes['chat-map-todo'].handler({ body: { sessionId: 'b1', action: 'add', text: 'Measure M4 cold boot' } })
  const manual = added.todos.find(item => item.source === 'user')
  assert.ok(manual)

  // 3. AI analyze runs through assembleLlm, redacts secret, persists to <home>/chat-map/b1.json, keeps manual todo.
  const analyzed = await routes['chat-map-analyze'].handler({ body: { sessionId: 's1', lang: 'en' } })
  assert.equal(analyzed.map.mode, 'ai')
  assert.ok(capturedPrompt.startsWith(CHAT_MAP_MARKER))
  assert.equal(capturedPrompt.includes('SECRET_VALUE'), false)
  assert.ok(existsSync(join(home, 'chat-map', 'b1.json')))
  assert.ok(analyzed.map.todos.some(item => item.text === 'Measure M4 cold boot'))
  assert.ok(analyzed.map.todos.some(item => item.text === 'Trim cold CSS bundle'))
  const disk = JSON.parse(readFileSync(join(home, 'chat-map', 'b1.json'), 'utf8'))
  assert.equal(disk.maps.current.mode, 'ai')

  // 4. Re-reading cached AI map preserves BOTH open AI to-dos and manual to-dos.
  const cachedRead = await routes['chat-map-read'].handler({ body: { sessionId: 'b1' } })
  assert.equal(cachedRead.map.mode, 'ai')
  assert.ok(cachedRead.map.todos.some(item => item.text === 'Trim cold CSS bundle'), 'open AI todo must survive chat-map-read')
  assert.ok(cachedRead.map.todos.some(item => item.text === 'Measure M4 cold boot'), 'manual todo must survive chat-map-read')

  // 5. New turn makes cached AI map report staleCount = 1.
  events = [
    ...events,
    { seq: 7, type: 'turn/start', time: 3000, data: { turn: 3 } },
    { seq: 8, type: 'user/message', time: 3001, data: { turn: 3, text: 'back to startup profiler results' } },
  ]
  const stale = await routes['chat-map-read'].handler({ body: { sessionId: 'b1' } })
  assert.equal(stale.map.mode, 'ai')
  assert.equal(stale.staleCount, 1)

  // 5. Dismissing an AI todo adds tombstone so it stays hidden after re-analyze.
  const aiTodo = analyzed.map.todos.find(item => item.text === 'Trim cold CSS bundle')
  await routes['chat-map-todo'].handler({ body: { sessionId: 'b1', action: 'remove', id: aiTodo.id } })
  const reAnalyzed = await routes['chat-map-analyze'].handler({ body: { sessionId: 'b1' } })
  assert.equal(reAnalyzed.map.todos.some(item => item.text === 'Trim cold CSS bundle'), false)

  // 6. Toggle, clear-done, and reset preserve open manual todos.
  await routes['chat-map-todo'].handler({ body: { sessionId: 'b1', action: 'toggle', id: manual.id, done: true } })
  const afterClear = await routes['chat-map-todo'].handler({ body: { sessionId: 'b1', action: 'clear-done' } })
  assert.equal(afterClear.todos.some(item => item.id === manual.id), false)
  await routes['chat-map-todo'].handler({ body: { sessionId: 'b1', action: 'add', text: 'Keep after reset' } })
  const reset = await routes['chat-map-reset'].handler({ body: { sessionId: 'b1' } })
  assert.equal(reset.map.mode, 'heuristic')
  assert.ok(reset.map.todos.some(item => item.text === 'Keep after reset'))

  // 7. Group chat sync-room & toggle mirror into room.todos.
  const rAdded = await routes['chat-map-todo'].handler({ body: { sessionId: 'r1', action: 'add', text: 'Finalize hero icon' } })
  const rItem = rAdded.todos[0]
  const rSynced = await routes['chat-map-todo'].handler({ body: { sessionId: 'r1', action: 'sync-room', id: rItem.id } })
  assert.equal(roomTodos.length, 1)
  assert.equal(roomTodos[0].text, 'Finalize hero icon')
  assert.equal(rSynced.todos[0].syncedRoomTodoId, roomTodos[0].id)
  await routes['chat-map-todo'].handler({ body: { sessionId: 'r1', action: 'toggle', id: rItem.id, done: true } })
  assert.equal(roomTodos[0].done, true)

  // 8. Deleting bot removes its chat-map JSON file.
  for (const hook of deleteHooks) await hook('b1')
  assert.equal(existsSync(join(home, 'chat-map', 'b1.json')), false)
  await rt.chatMapDropScope('r1')
  assert.equal(existsSync(join(home, 'chat-map', 'r1.json')), false)
})

test('host chat-map-analyze supports local-agent routes via localAgentAsk', async () => {
  const bot = { id: 'b2', sessionId: 's2', name: 'Codex', model: 'codex/gpt-5' }
  let asked = false
  const rt = {
    config: {},
    ctx: {
      sessionController: {
        page: async () => ({
          records: [
            { event: { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } } },
            { event: { seq: 2, type: 'user/message', time: 1001, data: { turn: 1, text: 'Fix parser crash' } } },
          ],
          hasMore: false,
        }),
      },
      effect: () => {},
    },
    botOf: id => (id === 'b2' ? bot : undefined),
    chatOf: () => 's2',
    chatOwners: new Map([['s2', 'b2']]),
    partsOf: () => [{ sessionId: 's2' }],
    desiredModel: async () => 'codex/gpt-5',
    isLocalAgentRoute: provider => provider === 'codex',
    localAgentAsk: async (_sid, opts) => {
      asked = true
      assert.equal(opts.kind, 'chat-map')
      return JSON.stringify({
        origin: { title: 'Fix parser crash', summary: 'Handle empty tokens.', turn: 1 },
        branches: [{ id: 'main', label: 'Parser fix', status: 'active' }],
        nodes: [{ id: 'n1', title: 'Fix parser crash', summary: 'Reproduce crash', kind: 'origin', branchId: 'main', turn: 1 }],
        todos: [],
      })
    },
    load: async () => {},
  }
  installChatMap(rt)
  const res = await rt.chatMapEndpoint('chat-map-analyze', { sessionId: 'b2' })
  assert.equal(asked, true)
  assert.equal(res.map.mode, 'ai')
  assert.equal(res.map.origin.title, 'Fix parser crash')
})
