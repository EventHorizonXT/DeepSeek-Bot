import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRealDshWebHost } from './web-dm-send-durability-helpers.js'

async function setup(t) {
  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const bot = roster.bots.find(b => b.id === roster.mainBotId)
  return { host, bot, db: host.rt.coordDb }
}

function newPart(host, bot) {
  return host.postBot('new-part', { botId: bot.id, sessionId: bot.sessionId, manual: true, clean: true }).then(res => res.body)
}

function wedgedForeground(db, bot) {
  const { workId } = db.ensureForegroundWork({ botId: bot.id, sessionId: bot.sessionId }).work
  db.parkWaiting(workId)
  return workId
}

test('manual new-part recovers a wedged 1:1 foreground work with no open waits (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  assert.equal(db.getWork(fg).status, 'waiting')

  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  assert.equal(db.getWork(fg).status, 'idle', 'the recovered wedged foreground work must yield back to idle')
})

test('manual new-part still waits for a live delegated call wait on a 1:1 foreground work (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  const child = db.createWork({
    botId: 'other-bot',
    kind: 'task',
    logicalAddress: 'task:other-bot:4836',
    title: 'Live child',
    originKind: 'bot_call',
  }).work
  db.addWait({
    workId: fg,
    kind: 'call',
    targetId: `call:${child.workId}`,
    targetWorkId: child.workId,
    required: true,
  })

  const blocked = await newPart(host, bot)
  assert.equal(blocked.ok, false)
  assert.match(blocked.error.message, /Wait for the/)
  assert.equal(db.getWork(fg).status, 'waiting')
})

test('restart clears orphan user_question waits, preserves live cards, and releases new-part (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const orphanFg = wedgedForeground(db, bot)
  db.addWait({
    workId: orphanFg,
    kind: 'user_question',
    targetId: 'question:orphan-4836',
    required: true,
    meta: { cardKind: 'question', sessionId: bot.sessionId, questionId: 'orphan-4836', question: 'Orphan?' },
  })
  const other = (await host.postBot('create-bot', { name: 'Writer', role: 'Writer' })).body.value
  const liveFg = wedgedForeground(db, other)
  db.addWait({
    workId: liveFg,
    kind: 'user_question',
    targetId: 'question:live-4836',
    required: true,
    meta: { cardKind: 'question', sessionId: other.sessionId, questionId: 'live-4836', question: 'Live?' },
  })
  host.rt.state.questions[other.sessionId] = {
    id: 'live-4836',
    question: 'Live?',
    options: [{ label: 'Yes' }],
    askedAt: Date.now(),
  }
  await host.rt.save({ required: true })
  const baseDir = host.snapshotCrashDisk()
  await host.dispose()

  const restarted = await createRealDshWebHost(t, { baseDir })
  await restarted.rt.adoptLiveWork()
  const restored = restarted.rt.coordDb
  assert.deepEqual(
    restored.listWaits({ kind: 'user_question', status: 'open' }).map(w => w.targetId),
    ['question:live-4836'],
  )
  assert.equal(restored.getWork(orphanFg).status, 'idle')
  assert.equal(restored.getWork(liveFg).status, 'waiting')

  const moved = await newPart(restarted, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  const stillBlocked = await newPart(restarted, other)
  assert.equal(stillBlocked.ok, false)
  assert.match(stillBlocked.error.message, /Wait for the/)
})
