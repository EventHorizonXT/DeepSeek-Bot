// Some models use the same short call ids again and again. DSH's own page tells calls apart by
// their id alone, so all calls with one id are one row there: it stays where the first one ran
// and shows the last. A card drawn again under its id then vanished, and a card of a later turn
// took the place of an earlier one.
//
// DSH lets a plugin follow the same events with definitions of its own. These run DSH's own one,
// but know a call by its turn and step too. A call whose id came up before gets a row of its own;
// the first one keeps the row DSH has for it, and `callOf` gives that row its call back. Calls
// with ids of their own are left to DSH.
export const CALL_ROW_KIND = 'ds-bot:tool-call'
export const STEP_CALLS_KIND = 'ds-bot:step-calls'

// The calls a script makes are not told apart: their events do not say in which step they ran.
const inStep = (dshDefinition, event) => {
  const call = dshDefinition()?.match(event)
  const { turn, step } = event.data ?? {}
  return call && Number.isInteger(turn) && Number.isInteger(step) ? { call, turn, step } : null
}

const withState = (context, state) => ({ ...context, state })

// The ids of the calls up to one, each with the place it first had. A long chat has thousands,
// so the newest call adds to the list the others have, also when it is read again; any other
// starts from a copy.
function withCall({ places, size } = { places: new Map(), size: 0 }, callId) {
  const isNewest = places.size === 0 || places.last === size || (places.last === size + 1 && places.lastId === callId)
  const list = isNewest ? places : new Map([...places].filter(([, place]) => place <= size))
  if (!list.has(callId)) list.set(callId, size + 1)
  list.last = size + 1
  list.lastId = callId
  return { seen: { places: list, size: size + 1 }, isRepeated: list.get(callId) <= size }
}

function repeatedCallRows(dshDefinition) {
  const match = (event) => {
    const found = inStep(dshDefinition, event)
    return found && { id: JSON.stringify([found.turn, found.step, found.call.id]), role: found.call.role }
  }
  return {
    kind: CALL_ROW_KIND,
    target: 'chat',
    match: { 'assistant/live-chunk': match, 'tool/call': match, 'tool/result': match },
    start(context, start, reader) {
      return {
        call: dshDefinition().start(context, start, reader),
        ...withCall(reader.previous(CALL_ROW_KIND)?.state.seen, JSON.parse(context.id)[2]),
      }
    },
    update: (context, next) => ({ ...context.state, call: dshDefinition().update(withState(context, context.state.call), next) }),
    publication: next => dshDefinition()?.publication?.(next) ?? 'immediate',
    buildViewNode(context) {
      if (context.state?.isRepeated) return dshDefinition().buildViewNode(withState(context, context.state.call))
      // A row that was there may not be taken back, only hidden.
      const current = context.current.get('chat')
      return !current || current.visibility === 'hidden' ? current ?? null : { ...current, visibility: 'hidden' }
    },
  }
}

// What each call of a step came to, kept with the step. DSH takes one owner a step, so this
// follows steps, not calls.
function stepCalls(dshDefinition) {
  // A step may be loaded from its middle, so any of its events can come first.
  const match = (event) => {
    const found = inStep(dshDefinition, event)
    return found && { id: JSON.stringify([found.turn, found.step]), role: 'start' }
  }
  const follow = (context, calls, next, reader) => {
    const definition = dshDefinition()
    const { id, role } = definition.match(next.event)
    let state = calls.get(id)
    if (state === undefined) {
      state = definition.start(withState(context, undefined), next, reader)
      if (role === 'update') state = definition.update(withState(context, state), next)
    } else state = definition.update(withState(context, state), next)
    return new Map(calls).set(id, state)
  }
  return {
    kind: STEP_CALLS_KIND,
    match: { 'tool/call': match, 'tool/result': match },
    start: (context, next, reader) => follow(context, new Map(), next, reader),
    update: (context, next) => follow(context, context.state, next),
    buildLocationData(context, scope, previous) {
      const location = context.start?.location
      if (scope !== 'step' || location?.kind !== 'step') return null
      const value = new Map()
      for (const [id, state] of context.state) {
        const root = dshDefinition()?.buildViewNode({ ...withState(context, state), current: new Map() })?.data.root
        if (root !== undefined) value.set(id, root)
      }
      const isUnchanged = previous?.value.size === value.size && [...value].every(([id, root]) => previous.value.get(id) === root)
      return isUnchanged ? previous : { kind: 'step', turn: location.turn.turn, step: location.step.step, key: STEP_CALLS_KIND, value }
    },
  }
}

// Installed only with DS Bot's own cells, so Agent mode keeps DSH's rows as they are.
export function installRepeatedCallRows(uiConversation) {
  const events = uiConversation?.events
  if (typeof events?.register !== 'function' || typeof events.entries !== 'function') return () => {}
  const dshDefinition = () => events.entries().find(entry => entry.kind === 'tool-call' && entry.target === 'chat')
  const removers = [stepCalls(dshDefinition), repeatedCallRows(dshDefinition)].map(definition => events.register(definition))
  return () => { for (const remove of removers.reverse()) remove() }
}

const isSameCall = (a, b) => a.kind === b.kind && a.time === b.time && a.callTime === b.callTime

// The call a row is for: the one that ran where the row stands. What a script under the same id
// called stays with the row, as DSH has it.
export function callOf(node) {
  const root = node?.data?.root
  if (!root || typeof root !== 'object') return null
  const own = node.location?.step?.data?.get?.(STEP_CALLS_KIND)?.get(root.callId)
  return own === undefined || isSameCall(own, root) ? root : { ...own, subCalls: root.subCalls }
}
