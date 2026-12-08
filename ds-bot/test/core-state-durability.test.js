// Crash durability of the core host state files (Sprint #12, track S12-2):
// store.js state.json, phone.js phone.json, cloud-auth.js cloud-auth.json and
// handoffs.js handoff-results files must publish atomically, flush file bytes
// before the rename, and fsync the containing directory after it.
//
// The four invariants pinned here:
//   1. `seen` in store.js stamps the identity of the file the save itself
//      published, captured before the rename — an outside overwrite of
//      state.json during the post-rename flush window is always detected as
//      external change, never adopted as this host's own write.
//   2. A directory-fsync failure AFTER the atomic rename can never un-publish
//      the write, so the save still resolves committed and transactional
//      callers (the im account swap) never half-rollback credentials for a
//      change that is already the truth on disk.
//   3. Revoking a paired phone drops its live tunnel even when the disk flush
//      fails — revocation is a security operation, never hostage to fsync.
//   4. Synchronous small-file writers (phone.json, cloud-auth.json,
//      handoff-results) flush bytes and fsync the directory through the same
//      files.js primitives, preserving private file permissions.
import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { RelayTransport, RpcClient, SecureTransport, deviceIdFor, generateKeyPair, parsePairingUri, randomToken } from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { install as installCloudAuth } from '../src/host/cloud-auth.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installStore } from '../src/host/store.js'
import { TEXT_KEPT } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const cjsFs = createRequire(import.meta.url)('node:fs')

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', capabilities: [], createdAt: 1 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const EIO = () => Object.assign(new Error('injected io error'), { code: 'EIO' })

// --- fs spy/injection harness -------------------------------------------------
// Patches the same module objects the modules under test import, then refreshes
// the builtin ESM named exports so `import { open } from 'node:fs/promises'` in
// files.js sees the patched function (the established pattern of
// atomic-write-flush.test.js and store.test.js).
function createCleanup(t) {
  const disposers = []
  const spies = []
  const dirs = []
  t.after(async () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) await disposers[i]()
    for (let i = spies.length - 1; i >= 0; i -= 1) spies[i]()
    for (let i = dirs.length - 1; i >= 0; i -= 1) rmSync(dirs[i], { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    dispose: fn => { disposers.push(fn) },
    restore: fn => { spies.push(fn) },
    dir: prefix => {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
  }
}

let cachedFhProto = null
async function getFileHandleProto(dir) {
  if (cachedFhProto !== null) return cachedFhProto
  const probe = join(dir, `.fh-probe-${process.pid}`)
  const fh = await fsp.open(probe, 'w')
  cachedFhProto = Object.getPrototypeOf(fh)
  await fh.close()
  rmSync(probe, { force: true })
  return cachedFhProto
}

// Records file-system events and offers two injection points:
//  - `onDirSync(fn)`: runs inside FileHandle.sync when the handle is open on a
//    directory path in `watchDirs` (the async syncDir path of store.js).
//  - `onSyncOpen(path, flags)`: may throw for sync fs.openSync calls (the
//    syncDirSync path of phone.js / cloud-auth.js / handoffs.js).
//  - `onWriteFileSync(path)`: may throw for sync writeFileSync calls.
async function spyFs(cleanup, probeDir) {
  const events = []
  const fhProto = await getFileHandleProto(probeDir)
  const handlePaths = new WeakMap()

  const origOpen = fsp.open
  const origRename = fsp.rename
  const origWriteFile = fsp.writeFile
  const origFhSync = fhProto.sync
  const origOpenSync = fs.openSync
  const origWriteFileSync = fs.writeFileSync
  const origRenameSync = fs.renameSync

  const hooks = {
    dirSync: null,
    syncOpen: null,
    writeFileSync: null,
  }

  fsp.open = async (path, flags, mode) => {
    const fh = await origOpen(path, flags, mode)
    handlePaths.set(fh, String(path))
    return fh
  }
  fsp.rename = async (src, dst) => {
    events.push({ op: 'rename', src: String(src), dst: String(dst) })
    return origRename(src, dst)
  }
  fsp.writeFile = async (path, data, options) => {
    events.push({
      op: 'writeFile',
      path: String(path),
      flush: typeof options === 'object' && options?.flush === true,
    })
    return origWriteFile(path, data, options)
  }
  fhProto.sync = async function (...args) {
    const path = handlePaths.get(this)
    events.push({ op: 'fsync', path })
    if (hooks.dirSync !== null && path !== undefined) await hooks.dirSync(path)
    return origFhSync.apply(this, args)
  }
  fs.openSync = function (path, flags, mode) {
    const p = String(path)
    if (hooks.syncOpen !== null) hooks.syncOpen(p, flags)
    const fd = origOpenSync.call(this, path, flags, mode)
    events.push({ op: 'openSync', path: p, flags })
    return fd
  }
  fs.writeFileSync = function (path, data, options) {
    const p = String(path)
    events.push({
      op: 'writeFileSync',
      path: p,
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
      mode: typeof options === 'object' ? options?.mode : undefined,
    })
    if (hooks.writeFileSync !== null) hooks.writeFileSync(p)
    return origWriteFileSync.call(this, path, data, options)
  }
  fs.renameSync = function (src, dst) {
    events.push({ op: 'renameSync', src: String(src), dst: String(dst) })
    return origRenameSync.call(this, src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fhProto.sync = origFhSync
    fsp.open = origOpen
    fsp.rename = origRename
    fsp.writeFile = origWriteFile
    fs.openSync = origOpenSync
    fs.writeFileSync = origWriteFileSync
    fs.renameSync = origRenameSync
    syncBuiltinESMExports()
  })
  return {
    events,
    clear: () => { events.length = 0 },
    setOnDirSync: fn => { hooks.dirSync = fn },
    setOnSyncOpen: fn => { hooks.syncOpen = fn },
    setOnWriteFileSync: fn => { hooks.writeFileSync = fn },
  }
}

// The order of durable publication: file bytes flushed, the atomic rename, then
// the directory fsync covering the rename's entry.
function assertPublishOrder(events, { tmpSuffix, target, dir, syncOp }) {
  const writeIdx = events.findIndex(e => e.op === 'writeFileSync' && e.path.endsWith(tmpSuffix))
  assert.ok(writeIdx !== -1, `a flushed temp write for ${target} must happen (writeFileSync on *${tmpSuffix})`)
  const renameIdx = events.findIndex((e, i) => i > writeIdx && e.op === 'renameSync' && e.dst === target)
  assert.ok(renameIdx !== -1, `the temp file must be atomically renamed onto ${target}`)
  const dirOpenIdx = events.findIndex((e, i) => i > renameIdx && e.op === 'openSync' && e.path === dir && syncOp(e))
  assert.ok(dirOpenIdx !== -1, `the directory ${dir} must be opened for an fsync after the rename`)
  return { writeIdx, renameIdx, dirOpenIdx }
}

async function settle(check, timeout = 4000, label = 'condition') {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(check(), `timed out waiting for ${label}`)
}

// --- store.js harness (the minimal runtime shape of store.test.js) ------------
function storeRuntime(t, cleanup, saved) {
  const home = cleanup.dir('ds-bot-csd-store-')
  const statePath = join(home, 'state.json')
  if (saved !== undefined) writeFileSync(statePath, typeof saved === 'string' ? saved : JSON.stringify(saved))
  const warnings = []
  const disposers = []
  const services = new Map()
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    provide: (name, value) => services.set(name, value),
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: (...args) => warnings.push(args),
  }
  installStore(rt)
  let disposed
  const dispose = () => {
    disposed ??= Promise.all(disposers.splice(0).map(cleanupFn => cleanupFn()))
    return disposed
  }
  cleanup.dispose(dispose)
  return { rt, home, statePath, warnings, dispose }
}

// --- store.js: state.json -----------------------------------------------------

test('store.js save() flushes state.json bytes, renames atomically, and fsyncs the directory after the rename', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()
  spy.clear()

  rt.state.bots.m1.role = 'Updated'
  await rt.save()

  const target = statePath
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.endsWith('.tmp'))
  assert.ok(writeIdx !== -1, 'the state snapshot must be written to a temp file first')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write flushes its bytes before the rename publishes them (#2238)')
  const renameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === target)
  assert.ok(renameIdx !== -1, 'the state snapshot must publish through an atomic rename')
  assert.ok(renameIdx > writeIdx, 'the rename publishes only after the flushed temp write completed')
  const dirSyncIdx = spy.events.findIndex((e, i) => i > renameIdx && e.op === 'fsync' && e.path === rt.home)
  assert.ok(dirSyncIdx !== -1, 'the home directory must be fsynced AFTER the atomic rename publishes state.json')
})

test('store.js: a directory-fsync failure after the rename does not reject or roll back the published save', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath, warnings } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // Inject exactly one EIO into the async directory fsync, armed only for the
  // next save's post-rename flush of the home directory.
  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === rt.home) {
      injected = true
      throw EIO()
    }
  })

  // Invariant #2: post-publish directory fsync failure resolves committed.
  // A transactional save in the exact shape im/index.js uses for the account
  // swap — stage applies the mutation and returns its revert, commit re-applies
  // it through the same path — must run its commit, never half-rollback for a
  // write already published on disk.
  let committed = false
  let staged = false
  const applySwap = () => { rt.state.bots.m1.instructions = 'swapped-instructions' }
  rt.state.bots.m1.role = 'Swapped'
  const savePromise = rt.save({
    required: true,
    stage: () => {
      staged = true
      const prev = rt.state.bots.m1.instructions
      applySwap()
      return () => { rt.state.bots.m1.instructions = prev }
    },
    commit: () => {
      committed = true
      applySwap()
    },
    syncRename: true,
  })
  await assert.doesNotReject(savePromise, 'a post-publish directory fsync failure must never reject the save')
  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(staged, true)
  assert.equal(committed, true, 'the transaction commit must land: the write is already published atomically')
  assert.equal(rt.state.bots.m1.instructions, 'swapped-instructions', 'in-memory commit must not be rolled back')
  const onDisk = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(onDisk.bots.m1.instructions, 'swapped-instructions', 'disk and memory agree: the committed state is the truth on disk')
  assert.equal(onDisk.bots.m1.role, 'Swapped')
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('directory could not be flushed')),
    'a durability warning must surface instead of a silent swallow',
  )
  spy.setOnDirSync(null)

  // After the degraded save the host still owns the lock and `seen` matches its
  // own write: the very next save must not mistake the published file for an
  // external change.
  rt.state.bots.m1.role = 'After'
  await rt.save({ required: true })
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.role, 'After')
})

test('store.js: an external overwrite of state.json inside the post-rename flush window is never stamped as our own write', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // Arm: the next directory fsync over the home directory (the post-rename
  // flush of the targeted save) synchronously overwrites state.json with an
  // external team's bytes — different size, so no stamp collision is possible —
  // before the fsync completes. This is exactly the race window invariant #1
  // closes: `seen` must name the identity of the file THIS save published
  // (captured from the temp file before the rename), not whatever file a later
  // re-stat of state.json happens to find.
  let overwritten = false
  spy.setOnDirSync(async (path) => {
    if (!overwritten && path === rt.home) {
      overwritten = true
      const external = {
        ...TEAM,
        revision: 99,
        bots: {
          m1: { id: 'm1', sessionId: 'm1', name: 'External Overwrite', role: 'Injected', instructions: 'padding-padding-padding', capabilities: [], createdAt: 1 },
        },
        padding: 'x'.repeat(256),
      }
      writeFileSync(statePath, JSON.stringify(external))
    }
  })

  rt.state.bots.m1.role = 'Our Write'
  await rt.save()
  assert.equal(overwritten, true, 'the external overwrite must land inside the post-rename flush window')
  spy.setOnDirSync(null)

  // The overwrite happened after our publish: on disk the external bytes stand.
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.name, 'External Overwrite')

  // Invariant #1: `seen` binds the file identity this host published, so the
  // external replacement is detected as an outside edit. The next required save
  // must refuse to stamp over it (ELOCKLOST) and the host adopts the external
  // state instead of silently discarding it.
  await assert.rejects(rt.save({ required: true }), { code: 'ELOCKLOST' })
  await settle(
    () => rt.state.bots.m1?.name === 'External Overwrite',
    4000,
    'the host adopting the external state.json instead of overwriting it',
  )
  assert.equal(rt.state.bots.m1?.role, 'Injected', 'the external team is adopted, not lost under our stale write')
})

// --- phone.js: phone.json -----------------------------------------------------

const relay = await startRelayServer()
after(() => relay.close())

function openDesk(home) {
  const ctx = fakeContext()
  const warnings = []
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  return { ctx, rt, call, warnings }
}

async function until(read, check) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out')
}

function phoneClient(offer, hello, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const transport = new RelayTransport(offer.server, { deviceId: self.deviceId, identityKey: self.publicKey, accessToken: token, targetDeviceId: offer.hostDeviceId })
  const secure = new SecureTransport(transport, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, { hello, handshakeTimeoutMs: 2_000 })
  const client = new RpcClient(secure, 5_000)
  return { client, keys, token }
}

async function pairPhone(t, home) {
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = openDesk(home)
  t.after(async () => { await desk.ctx.dispose() })
  await desk.call('phone-set', { server: relay.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.uri)
  const link = phoneClient(offer, { pairingCode: offer.code, name: 'Pixel' })
  await link.client.connect()
  t.after(async () => { await link.client.close().catch(() => {}) })
  return { desk, offer, link }
}

test('phone.js: phone.json publishes flushed bytes through an atomic rename plus a directory fsync, keeping 0600', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const desk = openDesk(home)
  cleanup.dispose(async () => { await desk.ctx.dispose() })

  await desk.call('phone-set', { server: relay.url, on: false })

  const target = join(home, 'phone.json')
  assertPublishOrder(spy.events, {
    tmpSuffix: '.tmp',
    target,
    dir: home,
    syncOp: e => e.flags === 'r' || e.flags === undefined,
  })
  const write = spy.events.find(e => e.op === 'writeFileSync' && e.path.endsWith('.tmp'))
  assert.equal(write.isBuffer, true, 'the flushed write goes through writeFileFlushedSync (Buffer payload, real fsync)')
  if (process.platform !== 'win32') {
    assert.equal(statSync(target).mode & 0o777, 0o600, 'the published phone.json keeps private 0600 permissions')
  }
})

test('phone.js: revoking a phone drops its live tunnel even when the post-publish directory fsync fails', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  const { desk, link, offer } = await pairPhone(t, home)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const listed = (await desk.call('state', {})).value.phone
  assert.equal(listed.phones.length, 1)
  const deviceId = listed.phones[0].id

  // Inject EIO into the SYNC directory fsync only (syncDirSync inside phone.js
  // write()); the store's async path uses fsp.open and is untouched.
  let injected = false
  spy.setOnSyncOpen((path, flags) => {
    if (!injected && path === home && flags === 'r') {
      injected = true
      throw EIO()
    }
  })

  const closed = new Promise(resolve => link.client.onClose(resolve))
  const removed = await desk.call('phone-remove', { id: deviceId })
  spy.setOnSyncOpen(null)
  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')

  // Invariants #3+#4: the revocation is already published atomically, so the
  // endpoint reports success, the paired device is gone from memory and disk —
  // and the live tunnel is cut regardless of the flush failure.
  assert.equal(removed.error, undefined, `phone-remove must succeed past a post-publish fsync failure: ${JSON.stringify(removed.error)}`)
  assert.deepEqual(removed.value.phones, [])
  await closed
  const onDisk = JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
  assert.deepEqual(onDisk.devices, [], 'the revocation is the truth on disk')
  assert.ok(
    desk.warnings.some(args => args.map(String).join(' ').includes('phone.json')),
    'a durability warning names phone.json instead of failing the revocation',
  )
  // The revoked device cannot reconnect either: memory and disk agree.
  await assert.rejects(phoneClient(offer, {}, link.keys, link.token).client.connect(), { code: 'NOT_PAIRED' })
})

test('phone.js: revoking a phone still drops its live tunnel when the pre-publish write itself fails', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  const { desk, link } = await pairPhone(t, home)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const listed = (await desk.call('state', {})).value.phone
  const deviceId = listed.phones[0].id

  // Inject EIO into the temp write itself: the publish never happens, the error
  // must surface — but the tunnel must drop all the same.
  let injected = false
  spy.setOnWriteFileSync((path) => {
    if (!injected && path.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  const closed = new Promise(resolve => link.client.onClose(resolve))
  const removed = await desk.call('phone-remove', { id: deviceId })
  spy.setOnWriteFileSync(null)
  assert.equal(injected, true, 'the injected write failure must actually have fired')

  assert.equal(removed.ok, false, 'a pre-publish write failure must surface as an endpoint error, never a silent half-write')
  // Invariant #3: the security operation does not depend on the disk flush.
  await closed
  assert.deepEqual((await desk.call('state', {})).value.phone.phones, [], 'the revoked device is out of the in-memory registry even though the disk write failed')
})

// --- cloud-auth.js: cloud-auth.json -------------------------------------------

function cloudAuthRuntime(t, cleanup, { seed } = {}) {
  const home = cleanup.dir('ds-bot-csd-auth-')
  if (seed !== undefined) writeFileSync(join(home, 'cloud-auth.json'), JSON.stringify(seed))
  const warnings = []
  const secretBag = new Map()
  const cleanups = []
  const rt = {
    home,
    config: {},
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    warn: (...args) => warnings.push(args),
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }
  installCloudAuth(rt)
  cleanup.dispose(async () => { for (const stop of cleanups) await stop?.() })
  return { rt, home, warnings, secretBag }
}

test('cloud-auth.js: cloud-auth.json publishes flushed bytes atomically with a directory fsync, keeping 0600', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, secretBag } = cloudAuthRuntime(t, cleanup, {
    seed: { issuer: 'https://auth.example.test', user: { id: 'u1', displayName: 'Tester' }, updatedAt: 1 },
  })
  secretBag.set('CLOUD_AUTH_REFRESH_TOKEN', 'dsbr_test')
  spy.clear()

  await rt.cloudAuthEndpoint('cloud-auth-signout')

  const target = join(home, 'cloud-auth.json')
  assertPublishOrder(spy.events, {
    tmpSuffix: '.tmp',
    target,
    dir: home,
    syncOp: e => e.flags === 'r' || e.flags === undefined,
  })
  const write = spy.events.find(e => e.op === 'writeFileSync' && e.path.endsWith('.tmp'))
  assert.equal(write.isBuffer, true, 'the flushed write goes through writeFileFlushedSync (Buffer payload, real fsync)')
  assert.equal(write.mode, 0o600, 'the temp file is written with private 0600 permissions')
  if (process.platform !== 'win32') {
    assert.equal(statSync(target).mode & 0o777, 0o600, 'the published cloud-auth.json keeps private 0600 permissions')
  }
  const onDisk = JSON.parse(readFileSync(target, 'utf8'))
  assert.equal(onDisk.user, undefined, 'the sign-out removed the user from disk')
  assert.equal(secretBag.has('CLOUD_AUTH_REFRESH_TOKEN'), false)
})

test('cloud-auth.js: a directory-fsync failure after the publish neither rejects nor undoes the sign-out', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = cloudAuthRuntime(t, cleanup, {
    seed: { issuer: 'https://auth.example.test', user: { id: 'u1', displayName: 'Tester' }, updatedAt: 1 },
  })

  let injected = false
  spy.setOnSyncOpen((path, flags) => {
    if (!injected && path === home && flags === 'r') {
      injected = true
      throw EIO()
    }
  })
  const view = await rt.cloudAuthEndpoint('cloud-auth-signout')
  spy.setOnSyncOpen(null)

  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(view.signedIn, false, 'the sign-out completes: the publish already landed atomically')
  const onDisk = JSON.parse(readFileSync(join(home, 'cloud-auth.json'), 'utf8'))
  assert.equal(onDisk.user, undefined)
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('cloud-auth.json')),
    'a durability warning names cloud-auth.json instead of failing the sign-out',
  )
})

// --- handoffs.js: handoff-results ---------------------------------------------

function handoffsRuntime(t, cleanup) {
  const home = cleanup.dir('ds-bot-csd-handoff-')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {} },
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args),
  }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  return { rt, home, warnings }
}

test('handoffs.js: large result files publish flushed bytes atomically with a directory fsync', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  const name = rt.keepResultFile('w-test', body)
  assert.equal(name, 'w-test.txt')

  const dir = join(home, 'handoff-results')
  assertPublishOrder(spy.events, {
    tmpSuffix: '.tmp',
    target: join(dir, 'w-test.txt'),
    dir,
    syncOp: e => e.flags === 'r' || e.flags === undefined,
  })
  const write = spy.events.find(e => e.op === 'writeFileSync' && e.path.endsWith('.tmp'))
  assert.equal(write.isBuffer, true, 'the flushed write goes through writeFileFlushedSync (Buffer payload, real fsync)')
  assert.equal(readFileSync(join(dir, 'w-test.txt'), 'utf8'), body, 'the whole result survives on disk')
})

test('handoffs.js: a directory-fsync failure after the publish still counts the result as kept', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = handoffsRuntime(t, cleanup)
  const dir = join(home, 'handoff-results')
  mkdirSync(dir, { recursive: true })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  let injected = false
  spy.setOnSyncOpen((path, flags) => {
    if (!injected && path === dir && flags === 'r') {
      injected = true
      throw EIO()
    }
  })
  const name = rt.keepResultFile('w-flaky', body)
  spy.setOnSyncOpen(null)

  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(name, 'w-flaky.txt', 'the result is kept: the atomic publish already landed, the flush failure cannot un-publish it')
  assert.equal(readFileSync(join(dir, 'w-flaky.txt'), 'utf8'), body)
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('w-flaky')),
    'a durability warning names the result instead of dropping it',
  )
})

test('handoffs.js: a pre-publish write failure cleans the temp file and returns undefined', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  let injected = false
  spy.setOnWriteFileSync((path) => {
    if (!injected && path.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  const name = rt.keepResultFile('w-broken', body)
  spy.setOnWriteFileSync(null)

  assert.equal(injected, true, 'the injected write failure must actually have fired')
  assert.equal(name, undefined, 'a pre-publish failure never counts the result as kept')
  const dir = join(home, 'handoff-results')
  const leftovers = fs.readdirSync(dir).filter(entry => entry.includes('w-broken'))
  assert.deepEqual(leftovers, [], 'the temp file is cleaned up after a pre-publish failure')
  assert.equal(cjsFs.existsSync(join(dir, 'w-broken.txt')), false)
  assert.ok(warnings.some(args => args.map(String).join(' ').includes('w-broken')), 'the failure is warned, not silent')
})
