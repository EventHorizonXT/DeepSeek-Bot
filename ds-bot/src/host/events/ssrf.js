// SSRF-hardened HTTP URL validation, redirect-safe fetching, and bounded response reading
// for native Pull Event Probes.
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_REDIRECTS = 5
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024
export const MAX_ALLOWED_BODY_BYTES = 2 * 1024 * 1024

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a >= 224) return true // multicast / reserved
  return false
}

function expandIpv6Hextets(ip) {
  let text = ip
  const lastColon = text.lastIndexOf(':')
  if (lastColon !== -1 && text.slice(lastColon + 1).includes('.')) {
    const v4 = text.slice(lastColon + 1)
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map(Number)
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (missing < 0) return null
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8) return null
  const nums = groups.map(g => Number.parseInt(g, 16))
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null
  return nums
}

export function isLoopbackIp(rawIp) {
  const ip = String(rawIp ?? '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  const kind = isIP(ip)
  if (kind === 4) return ip.startsWith('127.')
  if (kind === 6) {
    const h = expandIpv6Hextets(ip)
    if (!h) return false
    const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    if (allZero5 && h[5] === 0 && h[6] === 0 && h[7] === 1) return true
    if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
      const a = h[6] >> 8
      return a === 127
    }
  }
  return false
}

export function isPrivateIp(rawIp) {
  const ip = String(rawIp ?? '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  const kind = isIP(ip)
  if (kind === 4) return isPrivateIpv4(ip)
  if (kind === 6) {
    const h = expandIpv6Hextets(ip)
    if (!h) return true
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    // Unspecified (::) and loopback (::1)
    if (allZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
    // IPv4-mapped (::ffff:0:0/96) or deprecated IPv4-compatible (::a.b.c.d)
    if (allZeroPrefix && (h[5] === 0xffff || h[5] === 0)) {
      const v4 = `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`
      return isPrivateIpv4(v4)
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 0x0001) return true
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        const v4 = `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`
        return isPrivateIpv4(v4)
      }
    }
    if ((h[0] & 0xfe00) === 0xfc00) return true // ULA fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    if ((h[0] & 0xff00) === 0xff00) return true // multicast ff00::/8
    return false
  }
  return true
}

export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  return host === 'localhost' || isLoopbackIp(host)
}

export function checkProbeUrlSyntax(raw, { allowLoopbackHttp = false } = {}) {
  let parsed
  try {
    parsed = new URL(String(raw ?? ''))
  } catch {
    return 'Enter a valid https:// URL'
  }
  if (parsed.username || parsed.password) {
    return 'Probe URL must not embed credentials'
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (host === '') return 'Enter a valid https:// URL'

  const loopbackAllowed = allowLoopbackHttp === true && isLoopbackHost(host)
  if (parsed.protocol !== 'https:' && !(loopbackAllowed && parsed.protocol === 'http:')) {
    return 'Event probes only allow https:// URLs'
  }
  if (!loopbackAllowed) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      return 'Event probes cannot target loopback or private network addresses'
    }
    if (isIP(host) !== 0 && isPrivateIp(host)) {
      return 'Event probes cannot target loopback or private network addresses'
    }
  }
  return null
}

export async function assertSafeProbeUrl(raw, { lookup = dnsLookup, allowLoopbackHttp = false, skipDns = false } = {}) {
  const syntaxErr = checkProbeUrlSyntax(raw, { allowLoopbackHttp })
  if (syntaxErr) throw invalid(syntaxErr)
  const parsed = new URL(raw)
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (allowLoopbackHttp === true && isLoopbackHost(host)) return parsed
  if (skipDns) return parsed
  if (isIP(host) !== 0) {
    if (isPrivateIp(host)) throw invalid('Event probes cannot target loopback or private network addresses')
    return parsed
  }
  let records
  try {
    records = await lookup(host, { all: true })
  } catch {
    throw new Error(`Could not resolve host ${host}`)
  }
  if (!Array.isArray(records) || records.length === 0) throw new Error(`Could not resolve host ${host}`)
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw invalid('Event probes cannot target loopback or private network addresses')
    }
  }
  return parsed
}

export async function fetchSafeProbe(initialUrl, {
  method = 'GET',
  headers = {},
  fetchImpl = globalThis.fetch,
  lookup = dnsLookup,
  allowLoopbackHttp = false,
  skipDns = false,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
} = {}) {
  const initialSyntaxErr = checkProbeUrlSyntax(initialUrl, { allowLoopbackHttp })
  if (initialSyntaxErr) throw invalid(initialSyntaxErr)
  let current = initialUrl
  const initialOrigin = new URL(initialUrl).origin
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    await assertSafeProbeUrl(current, { lookup, allowLoopbackHttp, skipDns })
    const hopHeaders = { ...headers }
    // Never forward Authorization across cross-origin redirects.
    if (new URL(current).origin !== initialOrigin) {
      for (const key of Object.keys(hopHeaders)) {
        if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'cookie') {
          delete hopHeaders[key]
        }
      }
    }
    const res = await fetchImpl(current, {
      method,
      headers: hopHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const location = res.headers?.get?.('location')
      await res.body?.cancel?.().catch(() => {})
      if (!location) throw new Error(`HTTP redirect (${res.status}) missing Location header`)
      if (hop === maxRedirects) throw new Error('Event probe exceeded redirect limit')
      current = new URL(location, current).toString()
      continue
    }
    return { response: res, finalUrl: current }
  }
  throw new Error('Event probe exceeded redirect limit')
}

export async function readBoundedText(res, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const cap = Math.max(1024, Math.min(MAX_ALLOWED_BODY_BYTES, Number(maxBytes) || DEFAULT_MAX_BODY_BYTES))
  const lenHeader = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(lenHeader) && lenHeader > cap) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error(`HTTP response exceeds ${cap} bytes limit`)
  }
  if (!res.body?.getReader) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > cap) throw new Error(`HTTP response exceeds ${cap} bytes limit`)
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > cap) {
        await reader.cancel().catch(() => {})
        throw new Error(`HTTP response exceeds ${cap} bytes limit`)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)).toString('utf8')
}
