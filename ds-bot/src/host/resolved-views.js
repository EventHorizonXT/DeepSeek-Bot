// Per-session durable storage and on-demand lookup for resolved show_view snapshots.
//
// In-place updated cards (`@turn:viewId`) stay valid for the life of their chat part
// so old cards never split back into duplicates when scrolling up, while keeping large
// view ASTs and HTML documents out of `state.json` and out of every `/api/bot/state`
// broadcast.
//
// Files live under `<home>/resolved-views/<safe-session>.json`, written atomically
// under the team write lease. Active sessions are warmed on load so synchronous host
// readers (`displayItems` on live events/feed) stay zero-latency; archived earlier
// parts load lazily on demand (`partPage` / `earlierPage` / `resolved-views` endpoint)
// with a bounded in-memory LRU cache. Revisions pair a per-boot epoch with a strictly
// monotonic per-session sequence so open clients never drop fresher snapshots after a
// host restart, plugin reload, or delete/recreate cycle, and read-only secondary hosts
// revalidate disk file stamps instead of serving stale cached snapshots.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'
import { isActiveTask } from './threads.js'

const SAFE_SESSION_ID = /^[a-z0-9_-]{1,120}$/
const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MAX_CACHED_SESSIONS = 128
const MAX_QUERY_KEYS = 64
const MAX_QUERY_PREFIXES = 32

export function resolvedViewsFile(sessionId) {
  const raw = String(sessionId ?? '')
  if (SAFE_SESSION_ID.test(raw) && !WIN_RESERVED.test(raw)) return `${raw}.json`
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32)
  return `h.${digest}.json`
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const sessionIdOf = id => (typeof id === 'string' && id !== '' ? id : undefined)
const stampOf = info => `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`

function sanitizeMap(raw) {
  if (!isPlainObject(raw)) return undefined
  const out = {}
  let count = 0
  for (const key of Object.keys(raw)) {
    if (UNSAFE_MAP_KEYS.has(key)) continue
    const value = raw[key]
    if (!isPlainObject(value)) continue
    out[key] = value
    count += 1
  }
  return count > 0 ? out : undefined
}

export function install(rt) {
  const { ctx, home, state, warn } = rt
  const dir = typeof home === 'string' && home !== '' ? join(home, 'resolved-views') : undefined
  const epoch = `${Date.now()}-${randomUUID().slice(0, 8)}`

  /** @type {Map<string, Record<string, any> | null>} */
  const cache = new Map()
  /** @type {Map<string, string>} */
  const diskStamps = new Map()
  /** @type {Map<string, number>} Monotonic per-session sequence within this host boot; never decremented or reset. */
  const revSeq = new Map()
  /** @type {Set<string>} Sessions known to hold non-empty persisted views (including optimistic writes). */
  const present = new Set()
  /** @type {Set<string>} Sessions confirmed present on disk (authoritative baseline for lease-loss rollback). */
  const committedPresent = new Set()
  /** @type {Map<string, unknown>} Legacy `state.resolvedViews[sid]` refs hidden while a write/delete is uncommitted. */
  const supersededLegacy = new Map()
  /** @type {Set<string>} Sessions with unpersisted in-memory writes awaiting disk recovery/flush. */
  const dirtySnapshots = new Set()
  /** @type {Set<string>} Tombstones for sessions whose unlink failed, preventing disk resurrection until overwritten. */
  const failedDeletes = new Set()
  /** @type {Set<string>} Sessions whose last disk read hit a non-ENOENT I/O error; guards against clobbering disk history. */
  const readErrors = new Set()
  /** @type {Map<string, { job: Promise<Record<string, any> | undefined>, seq: number, token: number }>} */
  const inFlightReads = new Map()
  /** @type {Map<string, number>} Count of all active loadResolvedViews jobs per session (including superseded ones). */
  const activeReadCount = new Map()
  /** @type {Map<string, number>} Latest read token per session so superseded reads never mutate cache/state. */
  const latestReadToken = new Map()
  let nextReadToken = 0
  /** @type {Map<string, Promise<unknown>>} */
  const pendingOps = new Map()
  /** @type {Map<string, number>} */
  const opSeq = new Map()
  let stopped = false

  const activeSessionIds = () => {
    const ids = new Set()
    for (const bot of Object.values(state.bots ?? {})) {
      const current = sessionIdOf(rt.chatOf?.(bot?.id) ?? bot?.sessionId ?? bot?.id)
      if (current !== undefined) ids.add(current)
      if (Array.isArray(bot?.tasks)) {
        for (const task of bot.tasks) {
          if (!isActiveTask(task)) continue
          const sid = sessionIdOf(task?.sessionId)
          if (sid !== undefined) ids.add(sid)
        }
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      const roomSid = sessionIdOf(rt.sessionOfRoom?.(room) ?? room?.sessionId ?? room?.id)
      if (roomSid !== undefined) ids.add(roomSid)
      if (isPlainObject(room?.sessions)) {
        for (const sid of Object.values(room.sessions)) {
          const clean = sessionIdOf(sid)
          if (clean !== undefined) ids.add(clean)
        }
      }
    }
    if (rt.chatOwners !== undefined) {
      for (const sid of rt.chatOwners.keys()) ids.add(sid)
    }
    if (rt.groupOwners !== undefined) {
      for (const sid of rt.groupOwners.keys()) ids.add(sid)
    }
    if (rt.roomOwners !== undefined) {
      for (const sid of rt.roomOwners.keys()) ids.add(sid)
    }
    return ids
  }

  const touchCache = (sid, value) => {
    cache.delete(sid)
    cache.set(sid, value)
    if (cache.size <= MAX_CACHED_SESSIONS) return
    const active = activeSessionIds()
    for (const key of cache.keys()) {
      if (cache.size <= MAX_CACHED_SESSIONS) break
      if (key === sid || active.has(key) || pendingOps.has(key) || dirtySnapshots.has(key)) continue
      cache.delete(key)
      diskStamps.delete(key)
    }
  }

  const cleanupSeq = (sid) => {
    if (!pendingOps.has(sid) && (activeReadCount.get(sid) ?? 0) === 0) opSeq.delete(sid)
  }

  const queueOp = (sid, run) => {
    const prev = pendingOps.get(sid) ?? Promise.resolve()
    const next = prev.then(run, run)
    const settled = next.catch(() => {})
    pendingOps.set(sid, settled)
    settled.finally(() => {
      if (pendingOps.get(sid) === settled) {
        pendingOps.delete(sid)
        cleanupSeq(sid)
      }
    })
    return next
  }

  const drainPendingOps = async () => {
    while (pendingOps.size > 0) {
      await Promise.allSettled(pendingOps.values())
    }
  }

  const bumpRev = (sid) => {
    const next = (revSeq.get(sid) ?? 0) + 1
    revSeq.set(sid, next)
    return next
  }

  const ensureRev = (sid) => {
    const current = revSeq.get(sid) ?? 0
    if (current > 0) return current
    revSeq.set(sid, 1)
    return 1
  }

  const notifyLiveViews = () => {
    if (typeof rt.notifyLive === 'function') rt.notifyLive('resolvedViewsRev')
    else rt.bumpLive?.('resolvedViewsRev')
  }

  const inlineOf = (sid) => {
    const raw = rt.own(state.resolvedViews, sid)
    if (raw === undefined) return undefined
    if (supersededLegacy.has(sid) && supersededLegacy.get(sid) === raw) return undefined
    return sanitizeMap(raw)
  }

  const clearLegacyIfMatched = (sid, expectedLegacy) => {
    if (expectedLegacy !== undefined
      && state.resolvedViews !== undefined
      && Object.hasOwn(state.resolvedViews, sid)
      && state.resolvedViews[sid] === expectedLegacy) {
      delete state.resolvedViews[sid]
    }
    if (supersededLegacy.has(sid) && (expectedLegacy === undefined || supersededLegacy.get(sid) === expectedLegacy)) {
      supersededLegacy.delete(sid)
    }
  }

  const hasStored = (sid) => {
    if (failedDeletes.has(sid)) return inlineOf(sid) !== undefined
    if (cache.has(sid)) {
      if (isPlainObject(cache.get(sid))) return true
      return inlineOf(sid) !== undefined
    }
    return present.has(sid) || inlineOf(sid) !== undefined
  }

  const revSeqOf = (sid) => {
    if (revSeq.has(sid)) return revSeq.get(sid)
    return hasStored(sid) ? 1 : 0
  }

  // Synchronous read used by `displayItems()` and `show_view`. Combines cached disk
  // state with any legacy/in-memory `state.resolvedViews[sid]` overlay.
  const resolvedViewsOf = (sessionId) => {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return undefined
    const inline = inlineOf(sid)
    if (failedDeletes.has(sid)) return inline
    const cached = cache.get(sid)
    const disk = isPlainObject(cached) ? cached : undefined
    if (disk === undefined) return inline
    if (inline === undefined) return disk
    return { ...disk, ...inline }
  }

  const resolvedViewsRevOf = (sessionId) => {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined || !hasStored(sid)) return ''
    return `${epoch}:${ensureRev(sid)}`
  }

  async function statDisk(sid) {
    if (dir === undefined) return 'missing'
    try {
      return stampOf(await stat(join(dir, resolvedViewsFile(sid))))
    } catch (error) {
      if (error?.code === 'ENOENT') return 'missing'
      return null
    }
  }

  // Distinguishes:
  // - 'ok': valid JSON map read from disk
  // - 'missing': file does not exist (ENOENT)
  // - 'corrupt': file exists but is invalid JSON (degrades to empty per storage-manifest)
  // - 'error': transient/OS I/O error (EACCES/EBUSY/EMFILE/EIO); must NOT poison cache or allow overwriting disk history
  async function readFromDisk(sid) {
    if (dir === undefined) return { status: 'missing', data: null, stamp: 'missing' }
    const file = join(dir, resolvedViewsFile(sid))
    let handle
    try {
      handle = await open(file, 'r')
      const info = await handle.stat()
      const stamp = stampOf(info)
      const text = await handle.readFile('utf8')
      try {
        return { status: 'ok', data: sanitizeMap(JSON.parse(text)) ?? null, stamp }
      } catch (parseError) {
        warn?.('ds-bot: resolved views for %s contained corrupt JSON: %s', sid, parseError?.message ?? parseError)
        return { status: 'corrupt', data: null, stamp }
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return { status: 'missing', data: null, stamp: 'missing' }
      warn?.('ds-bot: resolved views for %s could not be read: %s', sid, error?.code ?? error)
      return { status: 'error', data: null, stamp: null }
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  // Loads one session's resolved views from disk on demand (coalescing concurrent reads).
  // Awaits any queued writes/deletes for `sid` before reading disk so uncommitted writes are
  // never served as settled revisions and deleted files cannot resurrect, preserves valid
  // cache on transient I/O errors, flushes unpersisted dirty writes upon disk recovery, and
  // revalidates disk stamps when running as a read-only secondary host.
  async function loadResolvedViews(sessionId, { forceReload = false, _retried = false } = {}) {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return undefined
    if (failedDeletes.has(sid)) return inlineOf(sid)
    const isReadOnly = rt.readOnly?.() !== undefined
    if (!forceReload && !isReadOnly && cache.has(sid) && !readErrors.has(sid) && !pendingOps.has(sid)) {
      touchCache(sid, cache.get(sid))
      return resolvedViewsOf(sid)
    }
    const curSeq = opSeq.get(sid) ?? 0
    const existing = inFlightReads.get(sid)
    if (!forceReload && existing !== undefined && existing.seq === curSeq) return existing.job
    const readToken = ++nextReadToken
    latestReadToken.set(sid, readToken)
    activeReadCount.set(sid, (activeReadCount.get(sid) ?? 0) + 1)
    const isCurrentRead = () => !stopped && latestReadToken.get(sid) === readToken
    let job
    const followSuperseded = async () => {
      while (pendingOps.has(sid)) await pendingOps.get(sid)
      if (!stopped) {
        const newer = inFlightReads.get(sid)
        // Strictly monotonic `readToken` guarantees delegating to `newer.token > readToken` cannot cycle.
        if (newer !== undefined && newer.token > readToken) return newer.job
        if (!_retried && !failedDeletes.has(sid) && !readErrors.has(sid) && !cache.has(sid) && dir !== undefined) {
          if (inFlightReads.get(sid)?.job === job) inFlightReads.delete(sid)
          return loadResolvedViews(sid, { forceReload, _retried: true })
        }
      }
      return resolvedViewsOf(sid)
    }
    job = (async () => {
      while (pendingOps.has(sid)) {
        await pendingOps.get(sid)
      }
      if (!isCurrentRead()) return followSuperseded()
      if (failedDeletes.has(sid)) return inlineOf(sid)
      const readOnlyNow = rt.readOnly?.() !== undefined
      if (!forceReload && !readOnlyNow && cache.has(sid) && !readErrors.has(sid)) {
        touchCache(sid, cache.get(sid))
        return resolvedViewsOf(sid)
      }
      const seqAtStart = opSeq.get(sid) ?? 0
      if (!forceReload && readOnlyNow && cache.has(sid) && !readErrors.has(sid)) {
        const currentStamp = await statDisk(sid)
        if (!isCurrentRead()) return followSuperseded()
        if (currentStamp !== null && currentStamp === diskStamps.get(sid)) {
          touchCache(sid, cache.get(sid))
          return resolvedViewsOf(sid)
        }
      }
      const { status, data: disk, stamp } = await readFromDisk(sid)
      const stillCurrent = isCurrentRead() && (opSeq.get(sid) ?? 0) === seqAtStart
      if (!stillCurrent) return followSuperseded()
      if (status === 'error') {
        readErrors.add(sid)
        return resolvedViewsOf(sid)
      }
      if (!failedDeletes.has(sid)) {
        const recoveringFromError = readErrors.delete(sid)
        const hadPrev = cache.has(sid)
        const prev = cache.get(sid)
        const prevNorm = isPlainObject(prev) ? prev : null
        const hasDirty = dirtySnapshots.has(sid) && prevNorm !== null
        const shouldMergeDirty = !readOnlyNow && (recoveringFromError || forceReload) && hasDirty
        const effective = shouldMergeDirty
          ? (disk !== null ? { ...disk, ...prevNorm } : prevNorm)
          : disk
        const changed = hadPrev && JSON.stringify(prevNorm) !== JSON.stringify(effective)
        if (disk !== null) committedPresent.add(sid)
        else committedPresent.delete(sid)

        if (shouldMergeDirty && dir !== undefined) {
          // Persist merged unpersisted writes to disk before stamping diskStamps/committedPresent.
          touchCache(sid, effective)
          present.add(sid)
          if (changed) {
            bumpRev(sid)
            notifyLiveViews()
          } else if (!revSeq.has(sid)) {
            ensureRev(sid)
          }
          const persistSeq = (opSeq.get(sid) ?? 0) + 1
          opSeq.set(sid, persistSeq)
          const lease = rt.teamWriteLease?.()
          const expectedLegacy = supersededLegacy.get(sid)
          let outcome = 'skipped'
          await queueOp(sid, async () => {
            if (stopped || rt.readOnly?.() !== undefined) {
              rollbackUncommitted(sid, persistSeq)
              outcome = 'lease-lost'
              return
            }
            if ((opSeq.get(sid) ?? 0) !== persistSeq) return
            try {
              const result = await persistFile(sid, effective, lease)
              if (result.saved) {
                committedPresent.add(sid)
                clearLegacyIfMatched(sid, expectedLegacy)
                if ((opSeq.get(sid) ?? 0) === persistSeq) {
                  dirtySnapshots.delete(sid)
                  if (result.stamp !== null) diskStamps.set(sid, result.stamp)
                }
                outcome = 'saved'
              }
            } catch (error) {
              const isLeaseError = error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only'
              if (isLeaseError) {
                rollbackUncommitted(sid, persistSeq)
                outcome = 'lease-lost'
              } else {
                warn?.('ds-bot: recovered resolved views for %s not saved: %s', sid, error?.code ?? error)
                outcome = 'io-error'
              }
            }
          })
          if (!isCurrentRead()) return followSuperseded()
          // If the write lease was lost during recovery persist, reload authoritative disk once
          // so callers do not observe empty state after rollbackUncommitted cleared cache.
          if (outcome === 'lease-lost' && (opSeq.get(sid) ?? 0) === persistSeq && !failedDeletes.has(sid)) {
            const fresh = await readFromDisk(sid)
            if (!isCurrentRead()) return followSuperseded()
            if ((opSeq.get(sid) ?? 0) === persistSeq && !failedDeletes.has(sid)) {
              if (fresh.status === 'error') {
                readErrors.add(sid)
              } else {
                touchCache(sid, fresh.data)
                if (fresh.stamp !== null) diskStamps.set(sid, fresh.stamp)
                if (fresh.data !== null) {
                  present.add(sid)
                  committedPresent.add(sid)
                } else {
                  present.delete(sid)
                  committedPresent.delete(sid)
                }
              }
            }
          }
          return resolvedViewsOf(sid)
        }

        if (shouldMergeDirty && dir === undefined) {
          dirtySnapshots.delete(sid)
          if (effective !== null) committedPresent.add(sid)
        } else if (readOnlyNow && dirtySnapshots.has(sid)) {
          dirtySnapshots.delete(sid)
          supersededLegacy.delete(sid)
        }

        touchCache(sid, effective)
        if (stamp !== null) diskStamps.set(sid, stamp)
        if (effective !== null) {
          present.add(sid)
          if (readOnlyNow && changed) {
            bumpRev(sid)
            notifyLiveViews()
          } else if (!revSeq.has(sid)) {
            ensureRev(sid)
          }
        } else {
          present.delete(sid)
          if (readOnlyNow && changed) {
            bumpRev(sid)
            notifyLiveViews()
          }
        }
      }
      return resolvedViewsOf(sid)
    })().finally(() => {
      if (inFlightReads.get(sid)?.job === job) inFlightReads.delete(sid)
      const nextCount = (activeReadCount.get(sid) ?? 1) - 1
      if (nextCount <= 0) {
        activeReadCount.delete(sid)
        latestReadToken.delete(sid)
      } else {
        activeReadCount.set(sid, nextCount)
      }
      cleanupSeq(sid)
    })
    inFlightReads.set(sid, { job, seq: curSeq, token: readToken })
    return job
  }

  async function persistFile(sid, data, lease) {
    if (dir === undefined || stopped) return { saved: false, stamp: null }
    const check = () => {
      if (stopped) throw Object.assign(new Error('Host stopped'), { code: 'ELOCKLOST' })
      if (typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(lease, `resolved-views:${sid}`)
      } else if (rt.readOnly?.() !== undefined) {
        throw Object.assign(new Error('Read-only host'), { code: 'bot/read-only' })
      }
    }
    const target = join(dir, resolvedViewsFile(sid))
    if (data === null) {
      check()
      await unlink(target).catch((error) => {
        if (error?.code !== 'ENOENT') throw error
      })
      return { saved: true, stamp: 'missing' }
    }
    const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      check()
      await mkdir(dir, { recursive: true })
      check()
      await writeFile(temp, JSON.stringify(data), { encoding: 'utf8', flush: true })
      await replaceFile(temp, target, check)
      return { saved: true, stamp: await statDisk(sid) }
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }

  const rollbackUncommitted = (sid, expectedSeq) => {
    if ((opSeq.get(sid) ?? 0) !== expectedSeq) return
    cache.delete(sid)
    diskStamps.delete(sid)
    supersededLegacy.delete(sid)
    dirtySnapshots.delete(sid)
    if (committedPresent.has(sid)) present.add(sid)
    else present.delete(sid)
    bumpRev(sid)
    notifyLiveViews()
  }

  // Updates one session's resolved views in memory, bumps its monotonic live revision,
  // and persists atomically to `<home>/resolved-views/<safe-session>.json` without
  // bloating `state.json`. Keeps any legacy `state.resolvedViews[sid]` intact until disk
  // persistence succeeds (hiding it from `resolvedViewsOf` via `supersededLegacy`), and
  // preserves unpersisted in-memory writes via `dirtySnapshots` if disk is temporarily unreadable.
  function setResolvedViews(sessionId, next) {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return Promise.resolve(false)
    if (dir !== undefined && (stopped || rt.readOnly?.() !== undefined)) return Promise.resolve(false)
    const clean = sanitizeMap(next) ?? null
    const seq = (opSeq.get(sid) ?? 0) + 1
    opSeq.set(sid, seq)
    failedDeletes.delete(sid)
    const hadReadError = readErrors.has(sid)
    const prevCached = cache.get(sid)
    const prevNorm = isPlainObject(prevCached) ? prevCached : null
    const prevInline = hadReadError ? inlineOf(sid) : undefined
    const prevMerged = hadReadError
      ? (prevNorm !== null && prevInline !== undefined ? { ...prevInline, ...prevNorm } : (prevNorm ?? prevInline ?? null))
      : prevNorm
    // While disk is known unreadable, merge into any prior valid in-memory cache/inline history
    // rather than discarding it, and defer deleting legacy `state.resolvedViews[sid]` until commit.
    const memValue = hadReadError && prevMerged !== null
      ? (clean !== null ? { ...prevMerged, ...clean } : prevMerged)
      : clean
    const legacyRef = state.resolvedViews !== undefined && Object.hasOwn(state.resolvedViews, sid)
      ? state.resolvedViews[sid]
      : undefined
    if (legacyRef !== undefined) supersededLegacy.set(sid, legacyRef)
    touchCache(sid, memValue)
    if (memValue === null) present.delete(sid)
    else present.add(sid)
    bumpRev(sid)
    notifyLiveViews()
    if (dir === undefined) {
      if (memValue === null) committedPresent.delete(sid)
      else committedPresent.add(sid)
      dirtySnapshots.delete(sid)
      clearLegacyIfMatched(sid, legacyRef)
      return Promise.resolve(false)
    }
    const lease = rt.teamWriteLease?.()
    return queueOp(sid, async () => {
      if (stopped || rt.readOnly?.() !== undefined) {
        rollbackUncommitted(sid, seq)
        return false
      }
      let toWrite = memValue
      try {
        if (hadReadError || readErrors.has(sid)) {
          const existing = await readFromDisk(sid)
          if (existing.status === 'error') {
            readErrors.add(sid)
            if (memValue !== null && (opSeq.get(sid) ?? 0) === seq) dirtySnapshots.add(sid)
            warn?.('ds-bot: skipped overwriting resolved views for %s because existing disk snapshot is unreadable', sid)
            return false
          }
          readErrors.delete(sid)
          if (existing.status === 'ok' && existing.data !== null) {
            toWrite = memValue === null ? existing.data : { ...existing.data, ...memValue }
            if ((opSeq.get(sid) ?? 0) === seq) {
              touchCache(sid, toWrite)
              present.add(sid)
            }
          }
        }
        const result = await persistFile(sid, toWrite, lease)
        if (result.saved) {
          if (toWrite === null) committedPresent.delete(sid)
          else committedPresent.add(sid)
          clearLegacyIfMatched(sid, legacyRef)
          if ((opSeq.get(sid) ?? 0) === seq) {
            dirtySnapshots.delete(sid)
            if (result.stamp !== null) diskStamps.set(sid, result.stamp)
          }
        }
        return result.saved
      } catch (error) {
        const isLeaseError = error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only'
        if (isLeaseError) {
          // Write was aborted due to lost lease or read-only mode; drop uncommitted
          // cache/diskStamps, restore `present`/legacy visibility, and bump revSeq.
          rollbackUncommitted(sid, seq)
        } else {
          if (toWrite !== null && (opSeq.get(sid) ?? 0) === seq) dirtySnapshots.add(sid)
          warn?.('ds-bot: resolved views for %s not saved: %s', sid, error?.code ?? error)
        }
        return false
      }
    })
  }

  function deleteResolvedViews(sessionIds) {
    const raw = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
    const ids = [...new Set(raw.map(sessionIdOf).filter(Boolean))]
    if (ids.length === 0) return Promise.resolve()
    if (dir !== undefined && (stopped || rt.readOnly?.() !== undefined)) return Promise.resolve()
    const seqBySid = new Map()
    const legacyBySid = new Map()
    let notified = false
    for (const sid of ids) {
      const seq = (opSeq.get(sid) ?? 0) + 1
      opSeq.set(sid, seq)
      seqBySid.set(sid, seq)
      const had = hasStored(sid)
      readErrors.delete(sid)
      dirtySnapshots.delete(sid)
      const legacyRef = state.resolvedViews !== undefined && Object.hasOwn(state.resolvedViews, sid)
        ? state.resolvedViews[sid]
        : undefined
      if (legacyRef !== undefined) {
        legacyBySid.set(sid, legacyRef)
        supersededLegacy.set(sid, legacyRef)
      }
      // Keep a negative cache entry (rather than deleting the key) so concurrent reads
      // see empty state immediately while the disk unlink is pending.
      touchCache(sid, null)
      present.delete(sid)
      bumpRev(sid)
      if (had) notified = true
    }
    if (notified) notifyLiveViews()
    if (dir === undefined) {
      for (const sid of ids) {
        committedPresent.delete(sid)
        clearLegacyIfMatched(sid, legacyBySid.get(sid))
      }
      return Promise.resolve()
    }
    const lease = rt.teamWriteLease?.()
    return Promise.all(ids.map(sid => queueOp(sid, async () => {
      const expectedSeq = seqBySid.get(sid)
      const legacyRef = legacyBySid.get(sid)
      if (stopped || rt.readOnly?.() !== undefined) {
        rollbackUncommitted(sid, expectedSeq)
        return
      }
      // A newer setResolvedViews superseded this delete; do not unlink its file.
      if ((opSeq.get(sid) ?? 0) !== expectedSeq) return
      try {
        const result = await persistFile(sid, null, lease)
        if (result.saved) {
          committedPresent.delete(sid)
          clearLegacyIfMatched(sid, legacyRef)
        }
        if ((opSeq.get(sid) ?? 0) === expectedSeq) {
          failedDeletes.delete(sid)
          if (result.stamp !== null) diskStamps.set(sid, result.stamp)
        }
      } catch (error) {
        const isLeaseError = error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only'
        if (isLeaseError) {
          // Unlink was rejected because the write lease was lost (delete aborted);
          // drop uncommitted negative cache/diskStamps, restore `present`/legacy, and bump revSeq.
          rollbackUncommitted(sid, expectedSeq)
        } else {
          if ((opSeq.get(sid) ?? 0) === expectedSeq) failedDeletes.add(sid)
          warn?.('ds-bot: resolved views for %s could not be deleted: %s', sid, error?.code ?? error)
        }
      }
    }))).then(() => {})
  }

  // Migrates legacy `state.resolvedViews` entries out of `state.json` into per-session
  // files under `<home>/resolved-views/` so subsequent `rt.save()` calls stay small.
  // Serialized per session via `queueOp` + `opSeq` so concurrent writes/deletes win.
  async function migrateLegacyResolvedViews() {
    if (stopped || rt.readOnly?.() !== undefined || !isPlainObject(state.resolvedViews)) return false
    const sids = Object.keys(state.resolvedViews)
    if (sids.length === 0) return false
    const lease = rt.teamWriteLease?.()
    let changed = false
    for (const sid of sids) {
      if (stopped || rt.readOnly?.() !== undefined) break
      let stopAll = false
      await queueOp(sid, async () => {
        if (stopped || rt.readOnly?.() !== undefined) return
        if (!isPlainObject(state.resolvedViews) || !Object.hasOwn(state.resolvedViews, sid)) return
        const legacy = sanitizeMap(state.resolvedViews[sid])
        if (legacy === undefined) {
          delete state.resolvedViews[sid]
          changed = true
          return
        }
        const seqAtStart = opSeq.get(sid) ?? 0
        const existingRes = await readFromDisk(sid)
        if (existingRes.status === 'error') {
          readErrors.add(sid)
          return
        }
        if (stopped || rt.readOnly?.() !== undefined || (opSeq.get(sid) ?? 0) !== seqAtStart
          || !isPlainObject(state.resolvedViews) || !Object.hasOwn(state.resolvedViews, sid)) return
        // Disk entries written by newer versions win over stale legacy state.json keys,
        // and any unpersisted in-memory dirty snapshot wins over both.
        const dirtyMem = dirtySnapshots.has(sid) && isPlainObject(cache.get(sid)) ? cache.get(sid) : null
        let merged = existingRes.data === null ? legacy : { ...legacy, ...existingRes.data }
        if (dirtyMem !== null) merged = { ...merged, ...dirtyMem }
        const legacyRef = state.resolvedViews[sid]
        try {
          const result = await persistFile(sid, merged, lease)
          if ((opSeq.get(sid) ?? 0) !== seqAtStart) return
          failedDeletes.delete(sid)
          readErrors.delete(sid)
          dirtySnapshots.delete(sid)
          touchCache(sid, merged)
          if (result.stamp !== null) diskStamps.set(sid, result.stamp)
          present.add(sid)
          committedPresent.add(sid)
          ensureRev(sid)
          clearLegacyIfMatched(sid, legacyRef)
          changed = true
        } catch (error) {
          if (error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only') {
            stopAll = true
            return
          }
          warn?.('ds-bot: migrating resolved views for %s failed: %s', sid, error?.code ?? error)
        }
      })
      if (stopAll) break
    }
    return changed
  }

  async function warmActiveSessions({ prevCache, forceReload = false } = {}) {
    const active = activeSessionIds()
    const targets = new Set(active)
    if (rt.readOnly?.() === undefined) {
      for (const sid of dirtySnapshots) targets.add(sid)
    }
    let changed = false
    for (const sid of targets) {
      if (stopped) return false
      const loaded = await loadResolvedViews(sid, { forceReload })
      if (prevCache !== undefined) {
        const prev = prevCache.get(sid)
        const prevNorm = isPlainObject(prev) ? prev : undefined
        if (JSON.stringify(prevNorm ?? null) !== JSON.stringify(loaded ?? null)) {
          bumpRev(sid)
          changed = true
        }
      }
    }
    if (prevCache !== undefined) {
      for (const [sid, prev] of prevCache) {
        if (!targets.has(sid) && isPlainObject(prev)) changed = true
      }
    }
    return changed
  }

  // Lightweight live map: only active sessions that actually have stored resolved views
  // publish an `<epoch>:<seq>` token so clients know when to fetch/refresh on demand
  // and detect host restarts/reloads cleanly. Archived earlier parts stay out of live state.
  const resolvedViewsRevView = () => {
    const out = {}
    for (const sid of activeSessionIds()) {
      const token = resolvedViewsRevOf(sid)
      if (token !== '') out[sid] = token
    }
    return out
  }

  const isKnownSession = (sid) => (
    rt.isBotSession?.(sid) === true
    || rt.roomOwners?.has(sid) === true
    || rt.pastOwners?.has(sid) === true
    || rt.taskOwners?.has(sid) === true
    || rt.agentOf?.(sid) !== undefined
  )

  async function queryResolvedViews(sessionId, { keys = [], prefixes = [] } = {}) {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined || !isKnownSession(sid)) return { epoch, rev: 0, entries: {} }
    if (keys.length === 0 && prefixes.length === 0) return { epoch, rev: revSeqOf(sid), entries: {} }
    let saved
    let rev
    let settled = false
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await loadResolvedViews(sid)
      while (pendingOps.has(sid)) {
        await pendingOps.get(sid)
      }
      if (!stopped && !failedDeletes.has(sid) && !readErrors.has(sid) && !cache.has(sid) && dir !== undefined) {
        await loadResolvedViews(sid)
        if (pendingOps.has(sid)) continue
      }
      // Never return a partial/unmerged or empty snapshot as authoritative while the session's
      // disk file is unreadable: failing with `bot/io` lets the client keep rendered cards and retry.
      if (readErrors.has(sid)) {
        throw Object.assign(new Error('Resolved views could not be read from disk'), { code: 'bot/io' })
      }
      saved = resolvedViewsOf(sid)
      rev = revSeqOf(sid)
      settled = true
      break
    }
    if (!settled) {
      throw Object.assign(new Error('Resolved views busy under concurrent updates'), { code: 'bot/io' })
    }
    if (!isPlainObject(saved)) return { epoch, rev, entries: {} }
    const entries = {}
    for (const key of keys) {
      if (UNSAFE_MAP_KEYS.has(key)) continue
      if (Object.hasOwn(saved, key)) entries[key] = saved[key]
    }
    if (prefixes.length > 0) {
      for (const key of Object.keys(saved)) {
        if (key.startsWith('@') || UNSAFE_MAP_KEYS.has(key)) continue
        if (prefixes.some(prefix => key.startsWith(prefix))) entries[key] = saved[key]
      }
    }
    return { epoch, rev, entries }
  }

  const offMigration = rt.registerStorageMigration?.('legacy-resolved-views', migrateLegacyResolvedViews)
  const offLoad = rt.onLoad?.(async () => {
    await warmActiveSessions()
    if (!stopped && present.size > 0) notifyLiveViews()
  })
  const offRefresh = rt.onRefresh?.(async () => {
    // Wait for any in-flight writes/deletes to settle before re-reading from disk so
    // an older disk image never overwrites a freshly queued in-memory update.
    await drainPendingOps()
    if (stopped) return
    const prevCache = new Map(cache)
    const seqSnapshot = new Map(opSeq)
    const active = activeSessionIds()
    // Drop inactive cached sessions immediately; active sessions keep their existing
    // cached snapshots across `forceReload` so a transient I/O error never wipes valid data.
    for (const sid of Array.from(cache.keys())) {
      if (!active.has(sid) && !dirtySnapshots.has(sid) && (opSeq.get(sid) ?? 0) === (seqSnapshot.get(sid) ?? 0) && !pendingOps.has(sid)) {
        cache.delete(sid)
        diskStamps.delete(sid)
      }
    }
    const changed = await warmActiveSessions({ prevCache, forceReload: true })
    if (changed) notifyLiveViews()
  })
  const offForgotten = rt.onSessionForgotten?.((sid) => {
    void deleteResolvedViews([sid])
  })
  // Drain any in-flight file renames/unlinks before `store.js` releases `state.lock`.
  // Intentionally NOT unsubscribed in `ctx.effect` below: `store` installs before `resolved-views`,
  // so Cordis LIFO teardown runs our disposer before `store` releases `state.lock`.
  rt.onBeforeLockRelease?.(() => drainPendingOps())

  ctx.effect(() => () => {
    stopped = true
    offMigration?.()
    offLoad?.()
    offRefresh?.()
    offForgotten?.()
  }, 'ds-bot: resolved views')

  Object.assign(rt, {
    resolvedViewsOf,
    loadResolvedViews,
    setResolvedViews,
    deleteResolvedViews,
    resolvedViewsRevOf,
    resolvedViewsRevView,
    queryResolvedViews,
  })
}

export function resolvedViewsRoutes(rt) {
  return {
    'resolved-views': {
      readOnly: true,
      handler: async ({ body }) => {
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '') {
          throw Object.assign(new Error('Expected a sessionId'), { code: 'bot/invalid' })
        }
        const rawKeys = body?.keys === undefined ? [] : body.keys
        const rawPrefixes = body?.prefixes === undefined ? [] : body.prefixes
        if (!Array.isArray(rawKeys) || rawKeys.length > MAX_QUERY_KEYS
          || rawKeys.some(item => typeof item !== 'string' || item === '')) {
          throw Object.assign(new Error(`Expected up to ${MAX_QUERY_KEYS} non-empty view keys`), { code: 'bot/invalid' })
        }
        if (!Array.isArray(rawPrefixes) || rawPrefixes.length > MAX_QUERY_PREFIXES
          || rawPrefixes.some(item => typeof item !== 'string' || item === '')) {
          throw Object.assign(new Error(`Expected up to ${MAX_QUERY_PREFIXES} non-empty view prefixes`), { code: 'bot/invalid' })
        }
        await rt.load()
        return rt.queryResolvedViews(sessionId, {
          keys: [...new Set(rawKeys)],
          prefixes: [...new Set(rawPrefixes)],
        })
      },
    },
  }
}
