import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'

function setupAuth(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-priv-reauth-'))
  const bots = {
    X: { id: 'X', name: 'FlipBot', private: false },
    P1: { id: 'P1', name: 'PublicOne', private: false },
    Y: { id: 'Y', name: 'PublicTwo', private: false },
    Z: { id: 'Z', name: 'ConfirmedPrivate', private: true },
    W: { id: 'W', name: 'OtherPrivate', private: true },
  }
  const rooms = {
    r1: { id: 'r1', name: 'RoomOne' },
    r2: { id: 'r2', name: 'RoomTwo' },
  }
  const auth = createApiAuth({
    home,
    botOf: id => bots[id],
    roomOf: id => rooms[id],
  })
  t.after(async () => {
    await auth.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const authPrincipal = async token => {
    const res = await auth.authenticate({
      url: '/v1/bots',
      headers: { host: '127.0.0.1', authorization: `Bearer ${token}` },
      socket: { remoteAddress: '127.0.0.1' },
    })
    assert.equal(res.ok, true)
    return res.token
  }
  return { auth, bots, rooms, authPrincipal }
}

test('editing roomIds or targetScope after a Bot turns private never silently re-authorizes it', async t => {
  const { auth, bots, authPrincipal } = setupAuth(t)
  const created = auth.createToken({
    name: 'ScopedToken',
    scopes: ['read', 'message'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
    roomIds: [],
  })

  // Before privacy flip, X is accessible as a public Bot.
  let principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('X'), true)
  assert.equal(principal.canAccessBot('P1'), true)

  // Turning X private immediately revokes access.
  bots.X.private = true
  principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('X'), false)
  assert.equal(principal.assertBotAccess('X').status, 404)

  // Editing roomIds without confirmPrivate must keep X revoked and strip it from botIds.
  const afterRoomEdit = auth.updateToken(created.meta.keyId, { roomIds: ['r1'] })
  assert.deepEqual(afterRoomEdit.roomIds, ['r1'])
  assert.deepEqual(afterRoomEdit.botIds, ['P1'])
  assert.deepEqual(afterRoomEdit.privateBotIds, [])
  principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('X'), false)
  assert.equal(principal.assertBotAccess('X').status, 404)
  assert.equal(principal.canAccessBot('P1'), true)
  assert.equal(principal.canAccessRoom('r1'), true)

  // Fresh token where X is still lingering in entry.botIds when targetScope changes.
  bots.X.private = false
  const scopeTok = auth.createToken({
    name: 'ScopeSwitchToken',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
  })
  bots.X.private = true

  const afterAllPublic = auth.updateToken(scopeTok.meta.keyId, { targetScope: 'all_public' })
  assert.equal(afterAllPublic.targetScope, 'all_public')
  assert.deepEqual(afterAllPublic.botIds, ['P1'])
  assert.deepEqual(afterAllPublic.privateBotIds, [])
  principal = await authPrincipal(scopeTok.token)
  assert.equal(principal.canAccessBot('X'), false)

  const afterSelected = auth.updateToken(scopeTok.meta.keyId, { targetScope: 'selected' })
  assert.equal(afterSelected.targetScope, 'selected')
  assert.deepEqual(afterSelected.privateBotIds, [])
  principal = await authPrincipal(scopeTok.token)
  assert.equal(principal.canAccessBot('X'), false)
  assert.equal(principal.canAccessBot('P1'), true)
})

test('explicit botIds containing a newly private or unconfirmed private Bot requires confirmPrivate', async t => {
  const { auth, bots, authPrincipal } = setupAuth(t)
  const created = auth.createToken({
    name: 'BotListToken',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
  })

  bots.X.private = true

  // Replaying botIds or appending a new public Bot while still passing X without confirmPrivate must fail.
  for (const patch of [
    { botIds: ['X', 'P1'] },
    { botIds: ['X', 'P1', 'Y'] },
    { botIds: [' X ', 'P1'] },
    { botIds: ['P1', 'W'] },
    { botIds: ['X'], confirmPrivate: 'true' },
  ]) {
    assert.throws(
      () => auth.updateToken(created.meta.keyId, patch),
      err => err?.code === 'bot/invalid' && /explicit confirmation/i.test(err.message),
    )
    const meta = auth.tokenById(created.meta.keyId)
    assert.deepEqual(meta.privateBotIds, [])
    const principal = await authPrincipal(created.token)
    assert.equal(principal.canAccessBot('X'), false)
    assert.equal(principal.canAccessBot('W'), false)
  }

  // Passing only public Bots (removing X and adding Y) succeeds without confirmPrivate.
  const updated = auth.updateToken(created.meta.keyId, { botIds: ['P1', 'Y'] })
  assert.deepEqual(updated.botIds, ['P1', 'Y'])
  assert.deepEqual(updated.privateBotIds, [])
  const principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('X'), false)
  assert.equal(principal.canAccessBot('P1'), true)
  assert.equal(principal.canAccessBot('Y'), true)
})

test('confirmPrivate for another private Bot does not smuggle a newly private Bot from legacy botIds', async t => {
  const { auth, bots, authPrincipal } = setupAuth(t)
  const created = auth.createToken({
    name: 'SmuggleGuardToken',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
  })

  bots.X.private = true

  // Caller confirms W via privateBotIds without sending botIds: X must NOT be pulled into privateBotIds.
  const updated = auth.updateToken(created.meta.keyId, {
    privateBotIds: ['W'],
    confirmPrivate: true,
  })
  assert.deepEqual(updated.privateBotIds, ['W'])
  assert.deepEqual(updated.botIds, ['P1'])
  const principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('W'), true)
  assert.equal(principal.canAccessBot('X'), false)
  assert.equal(principal.canAccessBot('P1'), true)
})

test('explicit confirmPrivate: true still authorizes a newly private Bot as intended', async t => {
  const { auth, bots, authPrincipal } = setupAuth(t)
  const tokA = auth.createToken({
    name: 'ExplicitPrivateList',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
  })
  const tokB = auth.createToken({
    name: 'ExplicitBotList',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
  })

  bots.X.private = true

  const metaA = auth.updateToken(tokA.meta.keyId, {
    privateBotIds: ['X'],
    confirmPrivate: true,
  })
  assert.deepEqual(metaA.privateBotIds, ['X'])
  assert.deepEqual(metaA.botIds, ['P1'])
  let principal = await authPrincipal(tokA.token)
  assert.equal(principal.canAccessBot('X'), true)
  assert.equal(principal.canAccessBot('P1'), true)

  const metaB = auth.updateToken(tokB.meta.keyId, {
    botIds: ['X', 'P1'],
    confirmPrivate: true,
  })
  assert.deepEqual(metaB.privateBotIds, ['X'])
  assert.deepEqual(metaB.botIds, ['P1'])
  principal = await authPrincipal(tokB.token)
  assert.equal(principal.canAccessBot('X'), true)
  assert.equal(principal.canAccessBot('P1'), true)
})

test('already confirmed private Bot Z remains authorized across unrelated edits without re-confirming', async t => {
  const { auth, bots, authPrincipal } = setupAuth(t)
  const created = auth.createToken({
    name: 'MixedPrivateToken',
    scopes: ['read'],
    targetScope: 'selected',
    botIds: ['X', 'P1'],
    privateBotIds: ['Z'],
    confirmPrivate: true,
  })

  bots.X.private = true

  // Editing roomIds without confirmPrivate preserves Z and keeps newly private X revoked.
  const afterRoom = auth.updateToken(created.meta.keyId, { roomIds: ['r1'] })
  assert.deepEqual(afterRoom.privateBotIds, ['Z'])
  assert.deepEqual(afterRoom.botIds, ['P1'])
  assert.deepEqual(afterRoom.roomIds, ['r1'])
  let principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('Z'), true)
  assert.equal(principal.canAccessBot('X'), false)
  assert.equal(principal.canAccessBot('P1'), true)
  assert.equal(principal.canAccessRoom('r1'), true)

  // Adding public Bot Y without confirmPrivate still preserves Z.
  const afterBot = auth.updateToken(created.meta.keyId, { botIds: ['P1', 'Y'] })
  assert.deepEqual(afterBot.privateBotIds, ['Z'])
  assert.deepEqual(afterBot.botIds, ['P1', 'Y'])
  principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('Z'), true)
  assert.equal(principal.canAccessBot('Y'), true)
  assert.equal(principal.canAccessBot('X'), false)

  // Explicitly revoking Z removes it cleanly.
  const afterRevokeZ = auth.updateToken(created.meta.keyId, { privateBotIds: [] })
  assert.deepEqual(afterRevokeZ.privateBotIds, [])
  principal = await authPrincipal(created.token)
  assert.equal(principal.canAccessBot('Z'), false)
})
