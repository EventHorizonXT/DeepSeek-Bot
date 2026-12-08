import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as zlib from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { ROOM_EMPTY_SCAN_PAGES, isUnreadableHistoryPartError } from '../src/host/mobile.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const userEvent = (seq, text, time = seq) => ({
  seq,
  time,
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

const zstdFrame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
})

function startUnit(config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-backfill-'))
  const ctx = fakeContext({ services: { attachments: fakeAttachments(config.attachmentDirectory) } })
  const history = {}
  const pageErrors = new Map()
  const workspaces = new Map()
  let sessions = 0
  const warnings = []

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({
        agent: { session: { id: sessionId, seq: (history[sessionId]?.at(-1)?.seq ?? 0) + 1 }, followup: () => {} },
      }),
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async ({ address, beforeSeq, throughSeq, maxMessages }, signal) => {
        const failure = pageErrors.get(address.sessionId)
        if (failure !== undefined) {
          throw typeof failure === 'function' ? failure({ address, beforeSeq, throughSeq, maxMessages }, signal) : failure
        }
        const all = (history[address.sessionId] ?? []).filter(event => (
          (throughSeq === undefined || event.seq <= throughSeq)
          && (beforeSeq === undefined || event.seq < beforeSeq)
        ))
        const events = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { get: () => undefined, flush: async () => true },
  })

  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }

  const rt = createRuntime(ctx, { home, ...config })
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args)
    return origWarn?.(...args)
  }

  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }

  return { ctx, rt, call, history, pageErrors, warnings, stop }
}

async function createTeam(call) {
  const chief = (await call('state', {})).value.mainBotId
  const writer = (await call('create-bot', { name: 'Writer' })).value
  const room = (await call('create-room', { name: 'Launch', members: [chief, writer.id] })).value
  await call('update-room', { id: room.id, mode: 'everyone' })
  return { chief, writer, room }
}

// Boots a real DSH 0.2.2-rc.5 SessionController + JSONL persistence + SQLite SessionQuery
// stack and attaches it to DS Bot runtime so tests verify the live DSH error contract.
async function startRealDsh(t) {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-backfill-'))
  const sessionsRoot = join(base, 'sessions')
  const projectDir = join(base, 'proj')
  mkdirSync(projectDir, { recursive: true })

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(base, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: sessionsRoot })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)
  await mountAgentLoopTestHarness(root)
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'p', model: 'm' }),
    saveSelection: async () => {},
  })
  root.provide('connection', { fetch: { register: () => () => {} }, listen: () => () => {} })
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: {
      maxImageBytes: 1_000_000,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 1_000_000,
      maxImagePixels: 1_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
    },
    admitPromptContent: async content => content,
  })
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController, { nativeOpen: false })

  const unit = startUnit()
  const origResolveAgent = unit.ctx.sessionController.resolveAgent
  unit.ctx.sessionController.page = (req, signal) => root.sessionController.page(req, signal)
  unit.ctx.sessionController.resolveAgent = async (sessionId) => {
    if (String(sessionId).startsWith('s-real-')) {
      throw new RemoteError('session/not-found', 'cold archived part', { sessionId })
    }
    return origResolveAgent(sessionId)
  }

  t.after(async () => {
    await unit.stop()
    await root.fiber.dispose()
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })

  const makeHeaderLine = (id, version = 4) => `${JSON.stringify({
    type: 'session',
    version,
    id,
    createdAt: 1000,
    cwd: projectDir,
    isSeeded: false,
    delegationDepth: 0,
  })}\n`

  async function persistSession(id, events = []) {
    const header = { version: 4, id, createdAt: 1000, cwd: projectDir, isSeeded: false, delegationDepth: 0 }
    const handle = await root.sessionPersistence.create(header, [])
    if (events.length > 0) handle.append(events)
    await handle.flush()
    await handle.close()
    const st = await root.sessionPersistence.stat(id)
    return st.location.path
  }

  return { ...unit, root, projectDir, persistSession, makeHeaderLine }
}

test('isUnreadableHistoryPartError accepts only permanent DSH missing/corrupt errors and rejects aborts, timeouts, OS errno, and unknown failures', () => {
  // Permanent DSH 0.2.2-rc.5 unreadable-log contract errors -> true.
  const permanent = [
    new RemoteError('session/not-found', 'session "s1" not found', { sessionId: 's1' }),
    new SessionQueryError('session "s1" not found', 'SESSION_QUERY_SESSION_NOT_FOUND'),
    new SessionPersistenceNotFoundError('s1'),
    new SessionQueryError(
      'stored session "s1" is corrupt: bad frame',
      'SESSION_QUERY_CORRUPT_SESSION',
      { cause: new SessionPersistenceCorruptionError('bad frame', { cause: Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 }) }) },
    ),
    new SessionPersistenceCorruptionError('stored log is corrupt'),
    Object.assign(new Error('invalid v4 record'), { name: 'SessionFormatError' }),
    new SessionFormatUnsupportedError('session "s1" uses log format v99'),
    new SessionQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new SessionFormatUnsupportedError('session "s1" uses log format v99'),
    }),
    new SessionQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('corrupt session log "/tmp/s1": requested id "s1" does not match header id "s2"'),
    }),
    new SessionQueryError('failed to observe session "s1": version mismatch', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('session generation filename identifies v4, but its header identifies v99'),
    }),
    new SessionQueryError('failed to observe session "s1": retired', 'SESSION_QUERY_PERSISTENCE_FAILED', {
      cause: new Error('session header uses retired policy baseline fields'),
    }),
    new SessionQueryError('invalid session surface', 'SESSION_QUERY_INVALID_SURFACE'),
    new SessionQueryError('source conflict', 'SESSION_QUERY_SOURCE_CONFLICT'),
    Object.assign(new Error('unreadable log'), { code: 'session/log_unreadable' }),
  ]
  for (const error of permanent) {
    assert.equal(isUnreadableHistoryPartError(error), true, `expected permanent unreadable: ${error.name} / ${error.code} / ${error.message}`)
  }

  // Anti-contract: aborts, timeouts, OS I/O errors, transient/unknown failures -> false.
  const transient = [
    new DOMException('aborted', 'AbortError'),
    new DOMException('timed out', 'TimeoutError'),
    new RemoteError('gateway/cancelled', 'session observation was aborted', {}, {
      cause: new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    }),
    new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' }),
    Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }),
    Object.assign(new Error('EIO: input/output error'), { code: 'EIO', errno: -5, syscall: 'read' }),
    new SessionQueryError(
      'failed to observe session "s1": EACCES: permission denied, open "/tmp/corrupt session log/s1"',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EACCES: permission denied, open "/tmp/corrupt session log/s1"'), { code: 'EACCES', errno: -13, syscall: 'open' }) },
    ),
    new SessionQueryError(
      'failed to observe session "s1": EMFILE: too many open files',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }) },
    ),
    new SessionQueryError(
      'failed to observe session "s1": temporary storage stall',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error('temporary storage stall') },
    ),
    new RemoteError('gateway/internal', 'internal host error', {}),
    new RemoteError('gateway/bad-request', 'session history cut 10 exceeds 5', {}),
    new Error('temporary read error'),
    new TypeError('cannot read property of undefined'),
  ]
  for (const error of transient) {
    assert.equal(isUnreadableHistoryPartError(error), false, `must NOT swallow transient error: ${error.name} / ${error.code} / ${error.message}`)
  }

  // When the shared deadline signal has already aborted, even a permanent error must not be swallowed.
  const aborted = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
  assert.equal(isUnreadableHistoryPartError(new RemoteError('session/not-found', 'session "s1" not found', { sessionId: 's1' }), aborted), false)
  assert.equal(isUnreadableHistoryPartError(new SessionQueryError('stored session "s1" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'), aborted), false)
})

test('real DSH 0.2.2-rc.5 contract: room-chat skips on-disk missing and corrupt parts to backfill earlier intact history, while propagating real EACCES', async (t) => {
  const { call, rt, persistSession, makeHeaderLine } = await startRealDsh(t)
  const { room } = await createTeam(call)

  // Part 0: intact persisted v4 session log with visible user messages.
  const intactPart = 's-real-intact-0'
  await persistSession(intactPart, [
    {
      seq: 0,
      time: 1010,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'm0',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Surviving message in part 0' }],
      },
    },
  ])

  // Part 1: completely missing from persistence (never created -> RemoteError session/not-found).
  const missingPart = 's-real-missing-1'

  // Part 2: corrupt zstd magic/header -> SessionQueryError SESSION_QUERY_CORRUPT_SESSION.
  const garbagePart = 's-real-garbage-2'
  writeFileSync(await persistSession(garbagePart), Buffer.from('not-a-zstd-session-log'))

  // Part 3: corrupt JSON event line inside zstd frame -> SessionQueryError SESSION_QUERY_CORRUPT_SESSION.
  const badEventPart = 's-real-bad-event-3'
  writeFileSync(
    await persistSession(badEventPart),
    Buffer.concat([zstdFrame(makeHeaderLine(badEventPart)), zstdFrame('{broken json event\n')]),
  )

  // Part 4: header id mismatch -> SessionQueryError SESSION_QUERY_PERSISTENCE_FAILED (non-errno corrupt cause).
  const mismatchPart = 's-real-mismatch-4'
  writeFileSync(await persistSession(mismatchPart), zstdFrame(makeHeaderLine('s-different-id')))

  // Part 5: 0-byte file -> RemoteError session/not-found.
  const emptyFilePart = 's-real-empty-5'
  writeFileSync(await persistSession(emptyFilePart), Buffer.alloc(0))

  // Part 6 (head): intact empty persisted log (0 events).
  const headPart = 's-real-head-6'
  await persistSession(headPart)

  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: intactPart, endedAt: 10 },
    { sessionId: missingPart, endedAt: 20 },
    { sessionId: garbagePart, endedAt: 30 },
    { sessionId: badEventPart, endedAt: 40 },
    { sessionId: mismatchPart, endedAt: 50 },
    { sessionId: emptyFilePart, endedAt: 60 },
  ]
  saved.sessionId = headPart
  await rt.save()
  await rt.load()

  const res = await rt.mobileEndpoint('room-chat', { roomId: room.id })
  assert.deepEqual(res.items.map(item => [item.sessionId, item.text]), [
    [intactPart, 'Surviving message in part 0'],
  ])
  assert.equal(res.cursor, null)
  assert.equal(res.tip.sessionId, headPart, 'tip stays anchored to the head part')
  assert.equal(res.tip.part, 6)

  // Anti-contract with real OS EACCES on POSIX non-root: must propagate, never skip to part 0.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const eaccesPart = 's-real-eacces-part'
    const eaccesPath = await persistSession(eaccesPart)
    chmodSync(eaccesPath, 0o000)
    t.after(() => { try { chmodSync(eaccesPath, 0o600) } catch {} })

    saved.parts = [
      { sessionId: intactPart, endedAt: 10 },
      { sessionId: eaccesPart, endedAt: 20 },
    ]
    saved.sessionId = headPart
    await rt.save()
    await rt.load()

    await assert.rejects(
      rt.mobileEndpoint('room-chat', { roomId: room.id }),
      (error) => error?.code === 'SESSION_QUERY_PERSISTENCE_FAILED' && error?.cause?.code === 'EACCES',
      'real OS EACCES must propagate instead of silently skipping the part',
    )
  }
})

test('room-chat skips corrupt/missing middle, head, mid-cursor, and earliest parts within the bounded scan budget', async (t) => {
  const { call, history, pageErrors, rt, warnings, stop } = startUnit()
  t.after(stop)
  const { room } = await createTeam(call)

  // 1. Mid-part cursor on a part that became corrupt advances cleanly to the earlier intact part.
  history['s-p0'] = [userEvent(1, 'Earliest intact message', 10)]
  pageErrors.set('s-p1-corrupt', new SessionQueryError('stored session "s-p1-corrupt" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  history['s-p2-head'] = [userEvent(1, 'Head message', 30)]

  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: 's-p0', endedAt: 15 },
    { sessionId: 's-p1-corrupt', endedAt: 25 },
  ]
  saved.sessionId = 's-p2-head'
  await rt.save()
  await rt.load()

  const midCursor = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 1, beforeSeq: 50 } })
  assert.deepEqual(midCursor.items.map(item => [item.sessionId, item.text]), [['s-p0', 'Earliest intact message']])
  assert.equal(midCursor.cursor, null)
  assert.ok(warnings.length > 0)

  // 2. Corrupt earliest part (part 0) terminates cleanly with empty items and null cursor.
  pageErrors.set('s-p0', new RemoteError('session/not-found', 'session "s-p0" not found', { sessionId: 's-p0' }))
  const earliestMissing = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: { part: 0 } })
  assert.deepEqual(earliestMissing.items, [])
  assert.equal(earliestMissing.cursor, null)

  // 3. More than ROOM_EMPTY_SCAN_PAGES consecutive corrupt parts stops at scan budget with resumable cursor.
  delete pageErrors.delete('s-p0')
  const manyParts = [{ sessionId: 's-p0', endedAt: 1 }]
  for (let i = 1; i <= ROOM_EMPTY_SCAN_PAGES + 1; i += 1) {
    const sid = `s-corrupt-${i}`
    manyParts.push({ sessionId: sid, endedAt: i + 1 })
    pageErrors.set(sid, new SessionPersistenceCorruptionError(`session "${sid}" is corrupt`))
  }
  saved.parts = manyParts
  saved.sessionId = 's-corrupt-head'
  pageErrors.set('s-corrupt-head', new SessionPersistenceNotFoundError('s-corrupt-head'))
  await rt.save()
  await rt.load()

  const first = await rt.mobileEndpoint('room-chat', { roomId: room.id })
  assert.deepEqual(first.items, [])
  assert.deepEqual(first.cursor, { part: manyParts.length - ROOM_EMPTY_SCAN_PAGES })

  const resumed = await rt.mobileEndpoint('room-chat', { roomId: room.id, cursor: first.cursor })
  assert.deepEqual(resumed.items.map(item => [item.sessionId, item.text]), [['s-p0', 'Earliest intact message']])
  assert.equal(resumed.cursor, null)
})

test('room-chat anti-contract: transient, abort, timeout, OS errno, and unknown errors always propagate instead of skipping parts', async (t) => {
  const { call, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { room } = await createTeam(call)

  history['s-intact'] = [userEvent(1, 'Must not be reached by swallowing transient failures', 10)]
  history['s-head-empty'] = []
  const saved = rt.state.rooms[room.id]
  saved.parts = [
    { sessionId: 's-intact', endedAt: 15 },
    { sessionId: 's-transient', endedAt: 25 },
  ]
  saved.sessionId = 's-head-empty'
  await rt.save()
  await rt.load()

  const fatalErrors = [
    ['AbortError', () => new DOMException('aborted', 'AbortError')],
    ['TimeoutError', () => new DOMException('timed out', 'TimeoutError')],
    ['gateway/cancelled', () => new RemoteError('gateway/cancelled', 'session observation was aborted', {}, {
      cause: new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED'),
    })],
    ['EACCES', () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' })],
    ['EMFILE', () => Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' })],
    ['SESSION_QUERY_PERSISTENCE_FAILED(EACCES)', () => new SessionQueryError(
      'failed to observe session "s-transient": EACCES',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES', errno: -13, syscall: 'open' }) },
    )],
    ['SESSION_QUERY_PERSISTENCE_FAILED(unknown)', () => new SessionQueryError(
      'failed to observe session "s-transient": temporary I/O glitch',
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: new Error('temporary I/O glitch') },
    )],
    ['gateway/internal', () => new RemoteError('gateway/internal', 'unexpected backend failure', {})],
    ['unknown Error', () => new Error('unexpected read failure')],
  ]

  for (const [label, makeError] of fatalErrors) {
    pageErrors.set('s-transient', makeError)
    await assert.rejects(
      rt.mobileEndpoint('room-chat', { roomId: room.id }),
      error => error instanceof Error,
      `room-chat must rethrow ${label}`,
    )
    const viaApi = await call('room-chat', { roomId: room.id })
    assert.equal(viaApi.ok, false, `/api/bot room-chat must return ok:false on ${label}`)
  }
})

test('room-chat incremental fast path fails closed to backfill on permanent unreadable head part, but rethrows transient errors', async (t) => {
  const { call, ctx, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { room } = await createTeam(call)

  history['s-old'] = [userEvent(1, 'Old intact message', 10)]
  history['s-head'] = [userEvent(1, 'Initial head message', 20)]
  const saved = rt.state.rooms[room.id]
  saved.parts = [{ sessionId: 's-old', endedAt: 15 }]
  saved.sessionId = 's-head'
  await rt.save()
  await rt.load()

  let headSeq = 2
  ctx.sessionController.resolveAgent = async sessionId => ({
    agent: { session: { id: sessionId, seq: sessionId === 's-head' ? headSeq : 2 } },
  })

  const initial = await rt.mobileEndpoint('room-chat', { roomId: room.id })
  assert.equal(initial.tip.seq, 1)

  // Advance headSeq so incremental delta path triggers (`currentSeq > after.seq`).
  headSeq = 3

  // Transient error on delta read must propagate.
  pageErrors.set('s-head', Object.assign(new Error('EMFILE'), { code: 'EMFILE', errno: -24, syscall: 'open' }))
  await assert.rejects(
    rt.mobileEndpoint('room-chat', { roomId: room.id, after: initial.tip }),
    { code: 'EMFILE' },
  )

  // Permanent corrupt head part on delta read falls through to full backfill and returns intact older part.
  pageErrors.set('s-head', new SessionQueryError('stored session "s-head" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const recovered = await rt.mobileEndpoint('room-chat', { roomId: room.id, after: initial.tip })
  assert.equal(recovered.incremental, undefined)
  assert.deepEqual(recovered.items.map(item => [item.sessionId, item.text]), [['s-old', 'Old intact message']])
  assert.equal(recovered.cursor, null)
})

test('image and file-download skip permanently unreadable parts when scanning multi-part history, while rethrowing transient errors', async (t) => {
  const { call, ctx, history, pageErrors, rt, stop } = startUnit()
  t.after(stop)
  const { chief } = await createTeam(call)

  const photo = await ctx.get('attachments').saveImage({
    data: Buffer.from('PNG bytes'),
    mediaType: 'image/png',
    width: 4,
    height: 4,
  })
  const fileRef = await ctx.get('attachments').saveFile({
    data: Buffer.from('archived attachment body'),
    name: 'report.txt',
  })

  const part1 = rt.chatOf(chief)
  const part2 = 's-part-2'
  rt.state.bots[chief].segments = [{ sessionId: part1, endedAt: 10 }]
  rt.state.bots[chief].sessionId = part2
  rt.chatOwners.set(part2, chief)
  rt.pastOwners.set(part1, { botId: chief })
  history[part1] = [{
    seq: 1,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: photo }] },
  }]
  history[part2] = [{
    seq: 1,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'file', attachment: fileRef }] },
  }]
  ctx.sessionController.resolveAgent = async () => {
    throw new RemoteError('session/not-found', 'cold', {})
  }

  // `image` scans newest-first (`part2` then `part1`): corrupt `part2` is skipped so `part1` serves the image.
  pageErrors.set(part2, new SessionQueryError('stored session is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const img = await rt.mobileEndpoint('image', { sessionId: part2, attachmentId: photo.attachmentId })
  assert.equal(Buffer.from(img.data, 'base64').toString(), 'PNG bytes')

  // Transient error on `part2` must propagate for `image`.
  pageErrors.set(part2, Object.assign(new Error('EACCES'), { code: 'EACCES', errno: -13, syscall: 'open' }))
  await assert.rejects(
    rt.mobileEndpoint('image', { sessionId: part2, attachmentId: photo.attachmentId }),
    { code: 'EACCES' },
  )
  pageErrors.delete(part2)

  // `file-download` scans `[...owned].reverse()` (`part1` then `part2`): corrupt `part1` is skipped so `part2` serves the file.
  pageErrors.set(part1, new SessionQueryError('stored session is corrupt', 'SESSION_QUERY_CORRUPT_SESSION'))
  const file = await rt.mobileEndpoint('file-download', { sessionId: part2, attachmentId: fileRef.attachmentId })
  assert.equal(file.name, 'report.txt')
  assert.equal(Buffer.from(file.bytes, 'base64').toString(), 'archived attachment body')

  // Transient error on `part1` must propagate for `file-download`.
  pageErrors.set(part1, Object.assign(new Error('EACCES'), { code: 'EACCES', errno: -13, syscall: 'open' }))
  await assert.rejects(
    rt.mobileEndpoint('file-download', { sessionId: part2, attachmentId: fileRef.attachmentId }),
    { code: 'EACCES' },
  )
})
