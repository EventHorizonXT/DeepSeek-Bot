// Native Pull Event Probes + Event Router host module (#1855).
// Integrates:
//   - Monthly sharded event ledger (`events-YYYY-MM`, private Bot isolated)
//   - Native Pull Probes (`github` ETag 304 PR CI/review/issues + `http` health/change)
//   - Subscription Fast Path router (dedupe, coalescing, quiet hours, circuit breaker)
//   - `rt.eventsIngest` hook for `POST /v1/events`
//   - Registered channel routes (`events-*` + `im-proactive-*`) via `rt.registerChannelRoutes`
import { createEventLedger } from './ledger.js'
import { createEventProbes } from './probes.js'
import { createEventRouter } from './router.js'

const LOCK_RECONCILE_MS = 30_000

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function install(rt) {
  const { ctx } = rt
  const ledger = createEventLedger(rt)

  let probes = null

  const router = createEventRouter(rt, ledger, {
    onCircuitBreak: async (sub, event, reason) => {
      const privateBotId = sub.target?.kind === 'bot' && rt.botOf(sub.target.botId)?.private === true
        ? sub.target.botId
        : undefined
      await ledger.recordEvent({
        source: { kind: 'host', id: 'events', name: 'Events', actor: 'host', actorTrusted: true },
        trust: 'team',
        threadKey: `events:rate_limit:${sub.id}`,
        entityKey: `events:rate_limit:${sub.id}`,
        eventType: 'events.rate_limit_paused',
        summary: `Subscription "${sub.name || sub.id}" paused: ${reason}`,
        body: `Triggered while routing event ${event.id} (${event.summary}).`,
        meta: { subId: sub.id, eventId: event.id },
      }, { privateBotId })
      if (sub.id?.startsWith('auto_') && probes) {
        const probeId = sub.id.slice('auto_'.length)
        try { probes.toggleProbe(probeId, false) } catch { /* probe removed */ }
      }
    },
  })

  async function acceptEvent(eventInput, { probe, directTarget, canAccessTarget, privateBotId, dryRun = false, nowMs = Date.now() } = {}) {
    const dedupeKey = typeof eventInput.dedupeKey === 'string' ? eventInput.dedupeKey : ''
    return await ledger.withDedupeGuard(dedupeKey, { privateBotId, nowMs }, async () => {
      const stored = await ledger.recordEvent({
        ...eventInput,
        ...(dryRun ? { dryRun: true } : {}),
      }, { privateBotId, nowMs })

      if (dryRun) {
        await ledger.recordDecision({
          eventId: stored.id,
          outcome: 'dry_run',
          reason: 'dryRun=true',
        }, { privateBotId, nowMs })
        return { deduplicated: false, eventId: stored.id, event: stored, deliveries: [], matchedSubscriptions: [] }
      }

      const routed = await router.routeEvent(stored, {
        privateBotId,
        canAccessTarget,
        nowMs,
      })
      const deliveries = [...routed.results]
      const matchedSubscriptions = routed.results.map(r => r.subId)

      if (directTarget) {
        const directKey = router.targetKey(directTarget)
        if (!routed.handledTargets.has(directKey)) {
          const tempSub = {
            id: `direct_${directKey}`,
            name: stored.source?.name ?? 'Direct event',
            enabled: true,
            target: directTarget,
            mode: 'drive',
            speculative: false,
            fastPath: { maxPerHour: 30, coalesceMs: 0 },
            mandate: { scope: '', createdBy: 'api' },
          }
          const res = await router.deliverToVirtual(stored, tempSub, { privateBotId, nowMs })
          deliveries.push({ subId: tempSub.id, ...res })
        }
      } else if (probe?.target) {
        // Only suppress the probe's default target when an explicit subscription
        // actually matched the event for that same target.
        const probeTargetKey = router.targetKey(probe.target)
        if (!routed.handledTargets.has(probeTargetKey)) {
          const tempSub = {
            id: `auto_${probe.id}`,
            name: probe.name ?? stored.source?.name ?? 'Probe',
            enabled: true,
            target: probe.target,
            mode: 'drive',
            speculative: false,
            fastPath: { maxPerHour: 30, coalesceMs: 0 },
            mandate: { scope: '', createdBy: probe.createdBy ?? 'user' },
          }
          const res = await router.deliverToVirtual(stored, tempSub, { privateBotId, nowMs })
          deliveries.push({ subId: tempSub.id, ...res })
        }
      }

      if (deliveries.length === 0) {
        await ledger.recordDecision({
          eventId: stored.id,
          outcome: 'filtered',
          reason: 'no matching subscription',
        }, { privateBotId, nowMs })
      }

      return {
        deduplicated: false,
        eventId: stored.id,
        event: stored,
        deliveries,
        matchedSubscriptions,
      }
    })
  }

  probes = createEventProbes(rt, {
    onEvent: (ev, opts) => acceptEvent(ev, opts),
    onResume: (probeId) => {
      router.resetRateLimit(`auto_${probeId}`)
    },
    onAlert: async (alert) => {
      const privateBotId = alert.target?.kind === 'bot' && rt.botOf(alert.target.botId)?.private === true
        ? alert.target.botId
        : undefined
      await ledger.recordEvent({
        source: { kind: 'host', id: 'events', name: 'Events', actor: 'host', actorTrusted: true },
        trust: 'team',
        threadKey: `events:probe:${alert.probeId}`,
        entityKey: `events:probe:${alert.probeId}`,
        eventType: 'events.probe_paused',
        summary: `Probe "${alert.probeName}" paused`,
        body: alert.reason,
        meta: alert,
      }, { privateBotId })
    },
  })

  // External Unified API `POST /v1/events` integration hook (`src/host/api/routes.js`).
  async function eventsIngest(input, meta = {}) {
    const keyId = String(meta.keyId ?? 'api')
    const principal = meta.principal
    const sourceId = String(input.sourceId ?? input.source ?? `api:${keyId}`).trim().slice(0, 80)
    const sourceName = String(meta.tokenName ?? input.sourceName ?? sourceId).trim().slice(0, 100)
    const eventType = String(input.eventType ?? input.type ?? 'external.event').trim().slice(0, 120)
    const title = String(input.title ?? '').trim().slice(0, 200)
    const summary = String(input.summary ?? title).trim().slice(0, 500)
    const eventId = String(input.eventId ?? '').trim().slice(0, 200)
    const threadKey = String(input.threadKey ?? '').trim().slice(0, 160)
    const dryRun = input.dryRun === true

    let directTarget = null
    let privateBotId
    if (typeof input.botId === 'string' && input.botId !== '') {
      const bot = rt.botOf(input.botId)
      if (bot) {
        if (bot.private === true) privateBotId = bot.id
        directTarget = { kind: 'bot', botId: bot.id }
      }
    } else if (typeof input.roomId === 'string' && input.roomId !== '') {
      const room = rt.roomOf(input.roomId)
      if (room) directTarget = { kind: 'room', roomId: room.id }
    }

    const scopeKey = privateBotId ? `priv:${privateBotId}` : 'shared'
    const dedupeKey = eventId !== '' ? JSON.stringify([keyId, scopeKey, sourceId, eventId]) : ''
    const canAccessTarget = principal
      ? (target) => (target.kind === 'room'
          ? principal.canAccessGroup?.(target.roomId) === true
          : principal.canAccessBot?.(target.botId) === true)
      : undefined

    const bodyText = typeof input.body === 'string'
      ? input.body
      : (input.payload !== undefined ? JSON.stringify(input.payload) : '')

    const res = await acceptEvent({
      source: {
        kind: 'api',
        id: sourceId,
        name: sourceName,
        tokenId: keyId,
        ...(typeof input.actor === 'string' ? { actor: input.actor } : {}),
      },
      trust: 'external_untrusted',
      threadKey,
      entityKey: String(input.entityKey ?? (threadKey || eventId || '')),
      eventType,
      dedupeKey,
      title,
      summary,
      body: bodyText,
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(directTarget ? { target: directTarget.kind === 'room' ? { kind: 'group', id: directTarget.roomId } : { kind: 'bot', id: directTarget.botId } } : {}),
    }, {
      directTarget: dryRun ? null : directTarget,
      canAccessTarget,
      privateBotId,
      dryRun,
    })

    if (res.deduplicated) {
      return {
        event: { id: res.eventId },
        ledgerEventId: res.eventId,
        status: 'duplicate',
        matchedSubscriptions: [],
      }
    }
    return {
      event: res.event,
      ledgerEventId: res.eventId,
      status: dryRun ? 'dry_run' : 'accepted',
      matchedSubscriptions: res.matchedSubscriptions ?? [],
    }
  }

  function eventsRoutes() {
    const requireLocal = (remote) => {
      if (remote) throw Object.assign(new Error('Event probes and subscriptions are managed on the computer'), { code: 'bot/refused' })
    }
    return {
      'events-probes-list': {
        readOnly: true,
        handler: ({ remote }) => {
          requireLocal(remote)
          return probes.listProbes({ isUser: true })
        },
      },
      'events-probe-save': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return await probes.saveProbe(body ?? {}, { isUser: true })
        },
      },
      'events-probe-toggle': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return probes.toggleProbe(String(body?.id ?? ''), body?.enabled === true)
        },
      },
      'events-probe-delete': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return probes.deleteProbe(String(body?.id ?? ''))
        },
      },
      'events-probe-poll': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return await probes.pollNow(String(body?.id ?? ''))
        },
      },
      'events-subs-list': {
        readOnly: true,
        handler: ({ remote }) => {
          requireLocal(remote)
          return router.listSubscriptions({ isUser: true })
        },
      },
      'events-sub-save': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return router.saveSubscription(body ?? {}, { isUser: true })
        },
      },
      'events-sub-delete': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return router.deleteSubscription(String(body?.id ?? ''))
        },
      },
      'events-list': {
        readOnly: true,
        handler: ({ body, remote }) => {
          requireLocal(remote)
          return ledger.listEvents({
            privateBotId: typeof body?.privateBotId === 'string' && body.privateBotId !== '' ? body.privateBotId : undefined,
            includeShared: body?.includeShared !== false,
            sourceId: typeof body?.sourceId === 'string' && body.sourceId !== '' ? body.sourceId : undefined,
            eventType: typeof body?.eventType === 'string' && body.eventType !== '' ? body.eventType : undefined,
            threadKey: typeof body?.threadKey === 'string' && body.threadKey !== '' ? body.threadKey : undefined,
            limit: body?.limit,
          })
        },
      },
      'events-read': {
        readOnly: true,
        handler: ({ body, remote }) => {
          requireLocal(remote)
          const id = String(body?.id ?? '').trim()
          if (!id) throw invalid('Event id is required')
          const found = ledger.readEvent(id, {
            privateBotId: typeof body?.privateBotId === 'string' && body.privateBotId !== '' ? body.privateBotId : undefined,
          })
          if (!found) throw Object.assign(new Error('Event not found'), { code: 'bot/not-found' })
          return found
        },
      },
      'events-dlq-list': {
        readOnly: true,
        handler: ({ body, remote }) => {
          requireLocal(remote)
          return router.listDeadLetters({ limit: body?.limit })
        },
      },
      'events-dlq-replay': {
        readOnly: false,
        handler: async ({ body, remote }) => {
          requireLocal(remote)
          await rt.load()
          return await router.replayDeadLetter(String(body?.id ?? ''))
        },
      },
    }
  }

  rt.registerChannelRoutes?.('events', eventsRoutes())
  if (typeof rt.imProactiveRoutes === 'function') {
    rt.registerChannelRoutes?.('im-proactive', rt.imProactiveRoutes())
  }

  let reconcileTimer = null
  ctx.effect(() => {
    void rt.load().then(() => probes.reconcile()).catch(() => {})
    reconcileTimer = setInterval(() => probes.reconcile(), LOCK_RECONCILE_MS)
    reconcileTimer.unref?.()
    return async () => {
      if (reconcileTimer !== null) {
        clearInterval(reconcileTimer)
        reconcileTimer = null
      }
      router.dispose()
      await probes.dispose()
    }
  }, 'ds-bot: events')

  rt.onSaved?.(() => probes.reconcile())

  rt.eventsIngest = eventsIngest
  rt.events = {
    ledger,
    probes,
    router,
    acceptEvent,
    ingest: eventsIngest,
  }
}
