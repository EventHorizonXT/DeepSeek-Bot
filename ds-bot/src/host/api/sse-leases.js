// Shared active-SSE-connection lease manager for the external API gateway.
// One manager instance is shared by every SSE transport of one API server
// (/v1/runs/:id/events, /v1/events/stream, streaming POST message endpoints,
// and the OpenAI-compatible streaming adapter), so a burst of concurrent
// streams on any one transport cannot exhaust sockets, memory, or listeners.
// The MCP endpoints intentionally take no lease: /mcp answers plain POST
// request/response cycles (Streamable HTTP without server-initiated SSE
// streams), so they never hold a connection open beyond one response.
export const DEFAULT_MAX_SSE_CONNECTIONS = 64
// Upper sanity bound for configured values: each lease is one live socket, so
// anything beyond this is a configuration mistake, not a real capacity target.
export const MAX_SSE_CONNECTIONS_LIMIT = 4096
// After a server-initiated teardown end(), a stalled socket gets this long to
// flush and close before it is destroyed. The lease MUST be evicted at the
// same instant even when the platform never emits 'close' afterwards, or a
// zombie socket would keep occupying the capped connection slot forever.
export const SSE_DESTROY_GRACE_MS = 1_500
const SSE_LIMIT_RETRY_AFTER_MS = 1_000

function validateLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SSE_CONNECTIONS_LIMIT) {
    throw new TypeError(`maxSseConnections must be an integer from 1 to ${MAX_SSE_CONNECTIONS_LIMIT}`)
  }
  return value
}

// A lease tracks one active SSE connection's lifecycle, independently from
// event production: transport teardown stops producing events immediately,
// while the lease is held until the response finishes, the response or its
// socket closes, or teardown destroys the stalled socket — the slot reflects
// the real connection, so half-closed clients cannot bypass the cap.
export function createSseLeaseManager({ maxSseConnections = DEFAULT_MAX_SSE_CONNECTIONS } = {}) {
  const limit = validateLimit(maxSseConnections)
  const outstanding = new Set()

  function acquire() {
    if (outstanding.size >= limit) {
      return {
        ok: false,
        status: 429,
        code: 'api/sse-connection-limit',
        message: `Too many active SSE connections (limit ${limit}); close a stream or retry shortly`,
        details: { retryAfterMs: SSE_LIMIT_RETRY_AFTER_MS, limit, active: outstanding.size },
      }
    }
    // `self` exists from the start because bind() can release synchronously
    // (an already-dead response) before the acquire call frame has finished
    // assembling the public lease object.
    const self = { release: null, bind: null, released: () => released }
    let released = false
    let detach = null

    const release = () => {
      if (released) return
      released = true
      detach?.()
      detach = null
      outstanding.delete(self)
    }

    // Binds release to the connection's real end signals. Both 'finish' and
    // 'close' are needed: Node ≥ 19 does not guarantee 'close' after a clean
    // finish on a keep-alive socket, while only 'close' fires for a premature
    // disconnect. res.socket can still be unattached in some pipelined paths,
    // so the socket listener is added only when one is already present.
    const bind = (res) => {
      if (released || res == null) return
      // A response that is already finished or destroyed — for example a
      // client that disconnected while the run was still launching — can
      // never emit the lifecycle events below, so the lease ends here.
      if (res.writableEnded === true || res.destroyed === true || res.closed === true) {
        release()
        return
      }
      const listeners = []
      const listen = (emitter, event, fn) => {
        if (typeof emitter?.once !== 'function') return
        emitter.once(event, fn)
        listeners.push([emitter, event, fn])
      }
      listen(res, 'finish', release)
      listen(res, 'close', release)
      const socket = res.socket ?? res.connection ?? null
      if (socket && socket !== res) listen(socket, 'close', release)
      detach = () => {
        for (const [emitter, event, fn] of listeners) emitter.removeListener?.(event, fn)
        listeners.length = 0
      }
    }

    self.release = release
    self.bind = bind
    outstanding.add(self)
    return { ok: true, lease: self }
  }

  // Evicts the lease of a torn-down stream whose socket is about to be (or
  // has just been) destroyed after the teardown grace window. Idempotent and
  // independent from the socket's own events: when the destroy path delivers
  // 'close' normally this is a no-op, and when it does not, the slot is still
  // freed instead of leaking behind a zombie half-open socket.
  function evict(lease) {
    lease?.release()
  }

  // Force-frees every lease still outstanding when the API server stops or
  // restarts: the listener sockets are being closed at the same time, so no
  // lease may survive into the next server generation. Production teardown
  // itself stays with the per-stream close() paths, and every lease's own
  // release stays idempotent afterwards.
  function drain() {
    for (const lease of Array.from(outstanding)) lease.release()
  }

  return {
    limit,
    activeCount: () => outstanding.size,
    acquire,
    evict,
    drain,
  }
}
