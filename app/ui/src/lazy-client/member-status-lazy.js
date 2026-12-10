// Desktop-only lazy wrapper for member-status.js (~23 KB + approval-helpers/zh-tw).
// Keeps pure `roomApprovals` and `memberWorkCount` synchronous while loading
// `ApprovalIslandPod` and `MemberWorkIslandPod` only when active work or approvals exist.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const NO_WORK = { bots: {}, rooms: {}, approvals: [] }
const NO_COMPUTER = { asks: {} }

export function roomApprovals(room, work = NO_WORK, computer = NO_COMPUTER, roster = { byId: {} }) {
  if (!room) return []
  const byId = roster?.byId ?? {}
  const members = new Set(room.members ?? [])
  const tools = (work?.approvals ?? [])
    .filter(entry => entry.roomId === room.id && entry.answerable && byId[entry.botId] && members.has(entry.botId))
    .map(entry => ({ kind: 'tool', id: entry.id, botId: entry.botId, bot: byId[entry.botId], at: entry.at ?? 0, approval: entry }))
  const apps = Object.values(computer?.asks ?? {})
    .filter(ask => ask.roomId === room.id && byId[ask.botId] && members.has(ask.botId))
    .map(ask => ({ kind: 'computer-app', id: ask.id, botId: ask.botId, bot: byId[ask.botId], at: ask.at ?? 0, ask }))
  return [...tools, ...apps].sort((a, b) => a.at - b.at)
}

export function memberWorkCount({ room, bot, roomWork = [], roomApprovalsRaw = [], roomComputerAsksRaw = [], botAwayWork = [], roster = { byId: {} } }) {
  if (room) {
    const byId = roster?.byId ?? {}
    const seen = new Set()
    let count = 0
    for (const id of room.members ?? []) {
      if (seen.has(id)) continue
      seen.add(id)
      if (!byId[id]) continue
      const approvals = roomApprovalsRaw.filter(entry => entry.botId === id && entry.roomId === room.id)
      const computerAsks = roomComputerAsksRaw.filter(ask => ask.botId === id && ask.roomId === room.id)
      if (approvals.length > 0 || computerAsks.length > 0) {
        if (approvals.some(item => !item.answerable)) count += 1
        continue
      }
      const local = roomWork.find(entry => entry.botId === id)
      if (local && local.speaking !== true) count += 1
    }
    return count
  }
  if (bot) return botAwayWork.length
  return 0
}

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/member-status.js'),
  /\/member-status(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyApprovalIslandPod = createRetryableLazy(loadMod, m => m.ApprovalIslandPod)
const LazyMemberWorkIslandPod = createRetryableLazy(loadMod, m => m.MemberWorkIslandPod)

export function ApprovalIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyApprovalIslandPod, props))
}

export function MemberWorkIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyMemberWorkIslandPod, props))
}
