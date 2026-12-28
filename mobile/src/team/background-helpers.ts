import {
  deviceIdFor,
  isDshServerUrl,
  openPushEnvelope,
  type DeviceIdentity,
  type PushEnvelope,
} from '../../../link/src/index.ts'
import type { SavedComputer } from '../store.ts'
import { isDshComputer } from './dsh-auth-core.ts'

export function isDialableComputerServer(computer: Pick<SavedComputer, 'protocol' | 'server'> | null | undefined): boolean {
  if (!computer || typeof computer.server !== 'string') return false
  const server = computer.server.trim()
  if (server === '' || server === 'demo') return false
  if (isDshComputer(computer)) return isDshServerUrl(server)
  try {
    const parsed = new URL(server)
    return (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && parsed.host.length > 0
  } catch {
    return false
  }
}

function safeLegacyHostId(hostKey: string): string | null {
  try { return deviceIdFor(hostKey) } catch { return null }
}

/**
 * Matches a sealed UnifiedPush envelope (`envelope.h = deviceIdFor(hostPublicKey)`)
 * against saved computers, covering both legacy `d-...` pairings and DSH Remote
 * pairings whose `hostDeviceId` is a UUIDv8 derived from the same X25519 `hostKey`.
 */
export function findComputerForPushEnvelope<T extends Pick<SavedComputer, 'hostDeviceId' | 'hostKey'>>(
  computers: readonly T[],
  envelopeHostId: string,
): T | undefined {
  return computers.find(item =>
    item.hostDeviceId === envelopeHostId
    || (Boolean(item.hostKey) && safeLegacyHostId(item.hostKey) === envelopeHostId),
  )
}

/**
 * Decrypts and authenticates a push envelope for a paired computer, resolving the
 * per-server rotated phone identity for DSH Remote computers and returning the
 * saved `computer.hostDeviceId` so notification dedupe and tap routing stay consistent.
 */
export async function openPushForComputer(
  computer: Pick<SavedComputer, 'protocol' | 'server' | 'hostDeviceId' | 'hostKey'>,
  baseIdentity: DeviceIdentity,
  envelope: PushEnvelope,
  resolveDshIdentity: (serverUrl: string, base: DeviceIdentity) => Promise<DeviceIdentity>,
): Promise<{ opened: ReturnType<typeof openPushEnvelope>; hostId: string }> {
  const recipient = isDshComputer(computer)
    ? await resolveDshIdentity(computer.server, baseIdentity)
    : baseIdentity
  const opened = openPushEnvelope(recipient.privateKey, recipient.publicKey, computer.hostKey, envelope)
  return { opened, hostId: computer.hostDeviceId }
}
