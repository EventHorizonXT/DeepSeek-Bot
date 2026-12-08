// Crash durability of the core host state files (Sprint #12, track S12-2):
// store.js state.json, phone.js phone.json, cloud-auth.js cloud-auth.json and
// handoffs.js handoff-results files must publish atomically, flush file bytes
// before the rename, and fsync the containing directory after it.
//
// The invariants pinned here:
//   1. `seen` in store.js stamps the identity of the file the save itself
//      published, captured before the rename and discriminated by dev:ino —
//      an outside overwrite of state.json, even a same-length replacement with
//      the original mtime restored through utimes, is always detected as an
//      external change, never adopted as this host's own write.
//   2. A directory-fsync failure AFTER the atomic rename can never un-publish
//      the write, so the save still resolves committed and transactional
//      callers (the im account swap) never half-rollback credentials for a
//      change that is already the truth on disk. A save that explicitly asks
//      for the durability barrier (`requireDurable`) instead rejects with
//      `published: true` — committed everywhere, durability unproven, and the
//      caller aborts its NEXT step without ever rolling back the write.
//   3. Revoking a paired phone drops its live tunnel even when the disk flush
//      fails — revocation is a security operation, never hostage to fsync —
//      and the owed persistence can be retried instead of leaving the
//      pre-failure phone.json to re-pair the device on the next start.
//   4. Synchronous small-file writers (phone.json, cloud-auth.json,
//      handoff-results) flush bytes and fsync the directory through the same
//      files.js primitives, preserving private file permissions, and the first
//      creation of handoff-results/ also flushes its parent directory.
//
// Platform note: directory fsync is a documented no-op on Windows (see
// files.js), so every assertion and injection that needs a directory fsync is
// gated behind process.platform !== 'win32'; the cross-platform legs —
// flushed file bytes, atomic renames, revocations, cleanup — are asserted
// unconditionally.
import assert from 'node:assert/strict'
import fs, { mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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
import { EIO, assertPublishOrder, createCleanup, settle, skipOnWindows, spyFs } from './fs-durability-spy.js'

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
  const result = await rt.save()

  const target = statePath
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.endsWith('.tmp'))
  assert.ok(writeIdx !== -1, 'the state snapshot must be written to a temp file first')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write flushes its bytes before the rename publishes them (#2238)')
  const renameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === target)
  assert.ok(renameIdx !== -1, 'the state snapshot must publish through an atomic rename')
  assert.ok(renameIdx > writeIdx, 'the rename publishes only after the flushed temp write completed')
  if (process.platform !== 'win32') {
    const dirSyncIdx = spy.events.findIndex((e, i) => i > renameIdx && e.op === 'fsync' && e.path === rt.home)
    assert.ok(dirSyncIdx !== -1, 'the home directory must be fsynced AFTER the atomic rename publishes state.json')
    assert.equal(result?.durable, true, 'the save reports its directory flush as proven durable')
  }
})

test('store.js: a directory-fsync failure after the rename does not reject or roll back the published save', { skip: skipOnWindows }, async (t) => {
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

test('store.js: a requireDurable save whose directory flush fails rejects with published:true and never rolls back', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === rt.home) {
      injected = true
      throw EIO()
    }
  })

  // The barrier contract: `requireDurable` turns the post-publish flush into a
  // hard gate. The rejection MUST carry published:true — the commit stands in
  // memory and atomically on disk — so a transactional caller aborts whatever
  // step the barrier guarded without ever rolling the write back.
  let committed = false
  rt.state.bots.m1.role = 'Barrier'
  await assert.rejects(
    rt.save({
      required: true,
      stage: () => {
        rt.state.bots.m1.instructions = 'barrier-instructions'
        return () => { rt.state.bots.m1.instructions = '' }
      },
      commit: () => {
        committed = true
        rt.state.bots.m1.instructions = 'barrier-instructions'
      },
      syncRename: true,
      requireDurable: true,
    }),
    (error) => {
      assert.equal(error.code, 'EDURABILITY', 'the durability barrier failure is distinctly coded')
      assert.equal(error.published, true, 'the rejection must admit the write is published: rolling back is forbidden')
      assert.equal(error.durable, false)
      return true
    },
  )
  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(committed, true, 'the transaction commit landed: the write is published atomically')
  assert.equal(rt.state.bots.m1.instructions, 'barrier-instructions', 'the in-memory commit is never reverted')
  assert.equal(
    JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.instructions,
    'barrier-instructions',
    'the disk carries the committed state — a rollback would diverge memory from disk',
  )
  spy.setOnDirSync(null)

  // Once the flush can land again the same barrier resolves, reporting durable.
  rt.state.bots.m1.role = 'Recovered'
  const result = await rt.save({ required: true, requireDurable: true })
  assert.equal(result?.durable, true)
})

test('store.js: an external overwrite of state.json inside the post-rename flush window is never stamped as our own write', { skip: skipOnWindows }, async (t) => {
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

test('store.js: a same-length external replacement with the mtime restored is still detected through the inode', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // The adversarial case behind the dev:ino stamp: an outside writer replaces
  // state.json atomically (temp + rename — a NEW inode), with content padded
  // to the exact byte length of what this host published, and restores the
  // original mtime through utimes. mtimeMs+size alone can never tell this
  // replacement apart from the host's own write; the inode can.
  const externalOfLength = (length) => {
    // Padding lives inside a string field so the result stays valid JSON at
    // every length adjustment. The base document is deliberately minimal so
    // the padding fits inside any real state.json.
    const build = (pad) => JSON.stringify({
      version: 1,
      mainBotIds: ['m1'],
      revision: 77,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'External Same Size', instructions: pad, capabilities: [], createdAt: 1 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    })
    let body = build('')
    if (body.length > length) return undefined
    body = build('x'.repeat(length - body.length))
    return body.length === length ? body : undefined
  }

  // The replacement lands inside the post-rename flush window of the save —
  // the true race window: our rename is already published, the directory
  // flush has not completed, and the host must still not stamp the usurper as
  // its own write. The collision is crafted against the file THIS save just
  // published (it sits in state.json when the hook runs), so mtimeMs+size
  // match the host's own write exactly.
  let replaced = false
  let targetStat
  let targetIno
  spy.setOnDirSync(async (path) => {
    if (!replaced && path === rt.home) {
      replaced = true
      const currentBytes = readFileSync(statePath, 'utf8')
      targetStat = statSync(statePath)
      targetIno = targetStat.ino
      const external = externalOfLength(Buffer.byteLength(currentBytes, 'utf8'))
      assert.ok(external !== undefined, 'the external state must be paddable to the exact published length')
      const foreign = `${statePath}.foreign-${process.pid}.tmp`
      writeFileSync(foreign, external)
      renameSync(foreign, statePath)
      // Restore the mtime the published file carried: mtimeMs and size now
      // collide exactly with the host's own write — only dev:ino separates them.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        utimesSync(statePath, targetStat.atimeMs / 1000, targetStat.mtimeMs / 1000)
        if (statSync(statePath).mtimeMs === targetStat.mtimeMs) break
      }
    }
  })
  rt.state.bots.m1.role = 'Collision Write'
  await rt.save()
  assert.equal(replaced, true, 'the external replacement must land inside the flush window')
  spy.setOnDirSync(null)

  const usurper = statSync(statePath)
  assert.equal(usurper.size, targetStat.size, 'the replacement collides on size')
  assert.equal(usurper.mtimeMs, targetStat.mtimeMs, 'the replacement collides on mtime — only the inode can discriminate')
  assert.notEqual(usurper.ino, targetIno, 'the replacement is a different inode')
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.role, 'External Same Size')

  // seen stamps dev:ino of the file this host published: the collision-proof
  // replacement is an outside edit and the required save must refuse to
  // trample it, adopting instead of overwriting.
  await assert.rejects(rt.save({ required: true }), { code: 'ELOCKLOST' })
  await settle(
    () => rt.state.bots.m1?.role === 'External Same Size',
    4000,
    'the host adopting the external same-size replacement',
  )
})

test('store.js: a failed stat of the flushed temp file rejects the write before anything is published', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()
  await rt.save()
  const original = readFileSync(statePath, 'utf8')

  // stat(temp) failing must NOT fall back to re-statting statePath after the
  // rename: that fallback reopens exactly the race window the pre-rename stamp
  // exists to close. The write fails instead, before the rename — nothing is
  // published and the error keeps its honest "never written" meaning.
  let injected = false
  spy.setOnStat((path) => {
    if (!injected && path.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  rt.state.bots.m1.role = 'Never Written'
  spy.clear()
  await assert.rejects(rt.save({ required: true }), { code: 'EIO' })
  assert.equal(injected, true, 'the injected stat failure must actually have fired')
  spy.setOnStat(null)

  assert.equal(readFileSync(statePath, 'utf8'), original, 'the saved file is untouched: the write never published')
  assert.equal(
    spy.events.some(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === statePath),
    false,
    'no rename of the failed write ever ran',
  )
  assert.equal(
    fs.readdirSync(rt.home).some(entry => entry.endsWith('.tmp')),
    false,
    'the temp file of the rejected write is cleaned up',
  )

  // The host is not wedged: with the fault cleared the same save lands.
  await rt.save({ required: true })
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.role, 'Never Written')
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
  assert.equal(write.mode, 0o600, 'the temp file is created with private 0600 permissions')
  if (process.platform !== 'win32') {
    assert.equal(statSync(target).mode & 0o777, 0o600, 'the published phone.json keeps private 0600 permissions')
  }
})

test('phone.js: revoking a phone drops its live tunnel even when the post-publish directory fsync fails', { skip: skipOnWindows }, async (t) => {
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

test('phone.js: a revocation whose disk write failed can be retried — the owed persistence is not lost', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  const { desk, link } = await pairPhone(t, home)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const listed = (await desk.call('state', {})).value.phone
  const deviceId = listed.phones[0].id

  // The first revoke hits a broken disk write: the device leaves memory and its
  // tunnel drops, but the pre-failure phone.json still carries it — a restart
  // here would re-pair the device. The revocation must stay retryable instead
  // of dead-ending on "not paired".
  let failWrites = true
  spy.setOnWriteFileSync((path) => {
    if (failWrites && path.endsWith('.tmp')) throw EIO()
  })
  const closed = new Promise(resolve => link.client.onClose(resolve))
  const first = await desk.call('phone-remove', { id: deviceId })
  assert.equal(first.ok, false, 'the first revoke surfaces the disk failure')
  await closed
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8')).devices.map(d => d.deviceId), [deviceId],
    'the pre-failure phone.json still carries the device — the exact restart hazard the retry exists for')

  // A retry while the disk is still broken fails again, still without lying
  // about pairing state, and keeps the security properties.
  const second = await desk.call('phone-remove', { id: deviceId })
  assert.equal(second.ok, false, 'the retry surfaces the still-failing write instead of reporting not-paired')
  assert.deepEqual((await desk.call('state', {})).value.phone.phones, [], 'the device stays revoked in memory through every failed write')

  // Once the write can land, the retry persists the revocation for real.
  failWrites = false
  const third = await desk.call('phone-remove', { id: deviceId })
  spy.setOnWriteFileSync(null)
  assert.equal(third.error, undefined, `the retry of the owed revocation succeeds: ${JSON.stringify(third.error)}`)
  assert.deepEqual(third.value.phones, [])
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8')).devices, [],
    'the retried write persists the revocation — a restart no longer re-pairs the device')

  // And a further remove of the same id is honestly "not paired" again, now
  // that nothing is owed.
  const fourth = await desk.call('phone-remove', { id: deviceId })
  assert.equal(fourth.ok, false)
  assert.match(String(fourth.error?.message ?? ''), /not paired/i)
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

test('cloud-auth.js: a directory-fsync failure after the publish neither rejects nor undoes the sign-out', { skip: skipOnWindows }, async (t) => {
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

test('handoffs.js: large result files publish flushed bytes atomically with a directory fsync and 0600', async (t) => {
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
  assert.equal(write.mode, 0o600, 'result bodies are user content: the temp file is created private, never 0644')
  assert.equal(readFileSync(join(dir, 'w-test.txt'), 'utf8'), body, 'the whole result survives on disk')
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'w-test.txt')).mode & 0o777, 0o600, 'the published result file keeps private permissions')
  }
})

test('handoffs.js: the first creation of handoff-results/ flushes its parent directory, later writes do not repeat it', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  rt.keepResultFile('w-first', body)

  // The new handoff-results/ entry lives in rt.home: without this flush a
  // power loss after the file's own durable publish can lose the whole
  // directory and every result inside it, while the coordination row's
  // resultRef still points there.
  const homeFsync = spy.events.find(e => e.op === 'fsyncSync' && e.path === home)
  assert.ok(homeFsync !== undefined, 'the parent directory rt.home must be fsynced when handoff-results/ is first created')
  const resultsFsync = spy.events.find(e => e.op === 'fsyncSync' && e.path === join(home, 'handoff-results'))
  assert.ok(resultsFsync !== undefined, 'the results directory itself is fsynced after the rename')

  spy.clear()
  rt.keepResultFile('w-second', body)
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    false,
    'an already-existing results directory does not pay the parent flush again',
  )
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === join(home, 'handoff-results')),
    'the results directory flush still covers every rename',
  )
})

test('handoffs.js: a directory-fsync failure after the publish still counts the result as kept', { skip: skipOnWindows }, async (t) => {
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

  // The hook throws AFTER the real writeFileSync, so the temp file genuinely
  // exists on disk when the failure hits — the cleanup assertion below proves
  // the leftover is removed, not that it never existed.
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
  assert.equal(fs.existsSync(join(dir, 'w-broken.txt')), false)
  assert.ok(warnings.some(args => args.map(String).join(' ').includes('w-broken')), 'the failure is warned, not silent')
})

test('handoffs.js: a rename failure after the flushed write also cleans the temp file', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // The publish leg itself fails: the temp file is flushed and real on disk,
  // the rename never happens, and the same cleanup path must reap it.
  let injected = false
  spy.setOnRenameSync((src) => {
    if (!injected && src.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  const name = rt.keepResultFile('w-renfail', body)
  spy.setOnRenameSync(null)

  assert.equal(injected, true, 'the injected rename failure must actually have fired')
  assert.equal(name, undefined)
  const dir = join(home, 'handoff-results')
  assert.deepEqual(fs.readdirSync(dir).filter(entry => entry.includes('w-renfail')), [], 'the flushed temp file is cleaned even when the rename never ran')
})
