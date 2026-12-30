import { createElement as h } from 'react'
import { t } from './i18n.js'
import { WorkerFace } from './work-source.js'

function startedWorkers(result) {
  try { return [JSON.parse(result)].flat().filter(worker => worker?.worker_id) } catch { return [] }
}

/** Where a Bot hands work on, its chat says so: a Worker never turns up unannounced. */
export function WorkerDispatch({ result, sessionId, roster, actions }) {
  const started = startedWorkers(result)
  if (started.length === 0) return h('div', { className: 'bt-event', title: result }, t("Couldn't start the Worker Session"))
  const rows = (roster.byId?.[sessionId] ?? roster.roomsById?.[sessionId])?.workers
  return h('div', { className: 'bt-event', 'data-worker-dispatch': '' },
    h('span', null, started.length > 1 ? t('Started {count} Worker Sessions', { count: started.length }) : t('Started Worker Session')),
    started.map(({ worker_id: id, title }) => {
      const look = rows?.find(worker => worker.id === id)?.look
      return h('button', { key: id, type: 'button', className: 'bt-event-whole', title, onClick: () => actions.openWorker(sessionId, { id, title }) },
        look && h(WorkerFace, { id, look, size: 18 }),
        h('span', { className: 'bt-event-name' }, title))
    }))
}
