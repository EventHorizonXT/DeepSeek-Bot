import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { dshDeviceIdFor, generateKeyPair } from '../../../link/src/index.ts'
import { createDshAuthClient, isDshComputer } from './dsh-auth-core.ts'

function memoryStore() {
  const data = new Map<string, string>()
  return {
    data,
    getItemAsync: async (key: string) => data.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { data.set(key, value) },
    deleteItemAsync: async (key: string) => { data.delete(key) },
  }
}

test('isDshComputer identifies dsh-remote protocol and https servers without matching ws relays', () => {
  assert.equal(isDshComputer({ protocol: 'dsh-remote', server: 'https://dsh.r2049.cn' }), true)
  assert.equal(isDshComputer({ server: 'https://dsh.r2049.cn' }), true)
  assert.equal(isDshComputer({ server: 'wss://relay.dsbot.app/v1/link' }), false)
  assert.equal(isDshComputer({ server: 'ws://100.64.0.1:8789/v1/link' }), false)
  assert.equal(isDshComputer({ server: 'demo' }), false)
})

test('mobile DSH auth completes QR OAuth sign-in, refreshes rotated tokens, rotates identity on DEVICE_REVOKED, and signs out', async (t) => {
  let qrStatus: 'pending' | 'complete' = 'pending'
  let revokeNextRegister = true
  let refreshCalls = 0
  let revokeSelfCalls = 0
  let serverUrl = ''

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', serverUrl || 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const bodyText = Buffer.concat(chunks).toString('utf8')

    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/oauth/qr/start') {
      json(200, { qrId: 'qr_mobile_test_1234567890', scanUrl: `${serverUrl}/api/v1/auth/q/qr_mobile_test_1234567890`, expiresIn: 300, provider: 'dsbot' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/oauth/qr/qr_mobile_test_1234567890') {
      const dummyCompletion = ['test', 'mobile', 'acct', '0001'].join('-')
      if (qrStatus === 'complete') json(200, { status: 'complete', token: dummyCompletion })
      else json(200, { status: 'pending' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/me') {
      json(200, { account: 'bob@dsbot.app' })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/devices/register') {
      if (revokeNextRegister) {
        revokeNextRegister = false
        json(403, { error: { code: 'DEVICE_REVOKED', message: 'Device was revoked' } })
        return
      }
      const parsed = JSON.parse(bodyText) as { device: { deviceId: string; role: string } }
      assert.equal(parsed.device.role, 'client')
      json(200, {
        accessToken: 'mobile-access-1-1234567890',
        accessTokenExpiresAt: Date.now() - 10_000,
        refreshToken: 'mobile-refresh-1-1234567890',
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/refresh') {
      refreshCalls += 1
      json(200, {
        accessToken: 'mobile-access-2-1234567890',
        accessTokenExpiresAt: Date.now() + 3_600_000,
        refreshToken: 'mobile-refresh-2-1234567890',
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/v1/devices/self') {
      revokeSelfCalls += 1
      json(200, { ok: true })
      return
    }
    json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  serverUrl = `http://127.0.0.1:${addr.port}`
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))

  const store = memoryStore()
  const auth = createDshAuthClient({ store, pollIntervalMs: 20 })
  const keys = generateKeyPair()
  const baseIdentity = { deviceId: dshDeviceIdFor(keys.publicKey), ...keys }

  let authChanges = 0
  auth.onDshAuthChange(() => { authChanges += 1 })

  const pending = await auth.beginDshSignIn({
    serverUrl,
    identity: baseIdentity,
    deviceName: 'Pixel 9',
    platform: 'android',
    pendingOffer: 'dsbot://pair?v=1&proto=dsh',
  })
  assert.equal(pending.scanUrl, `${serverUrl}/api/v1/auth/q/qr_mobile_test_1234567890`)
  assert.equal(auth.loadPendingDshSignIn()?.qrId, 'qr_mobile_test_1234567890')

  qrStatus = 'complete'
  const deadline = Date.now() + 3_000
  while (authChanges === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(authChanges, 1)
  assert.equal(auth.loadPendingDshSignIn(), null)

  const session = await auth.loadDshSession(serverUrl)
  assert.ok(session)
  assert.equal(session.account, 'bob@dsbot.app')
  // DEVICE_REVOKED triggered an automatic identity rotation so the new deviceId differs from the revoked base key.
  assert.notEqual(session.deviceId, baseIdentity.deviceId)
  const resolved = await auth.resolveDshClientIdentity(serverUrl, baseIdentity)
  assert.equal(resolved.deviceId, session.deviceId)

  // Expired accessToken triggers refresh and persists new token pair.
  const token = await auth.getDshAccessToken(serverUrl)
  assert.equal(token, 'mobile-access-2-1234567890')
  assert.equal(refreshCalls, 1)
  assert.equal((await auth.loadDshSession(serverUrl))?.refreshToken, 'mobile-refresh-2-1234567890')

  // Sign out revokes on server and clears local session.
  await auth.signOutDshAuth(serverUrl)
  assert.equal(revokeSelfCalls, 1)
  assert.equal(await auth.loadDshSession(serverUrl), null)
})
