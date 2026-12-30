import { createElement as h } from 'react'
import { t } from './i18n.js'
import { WorkerFace } from './work-source.js'

/**
 * Where a Bot hands work on, its chat says so: a Worker never turns up unannounced.
 * `bot` is named only where several could have started it.
 */
export function WorkerDispatch({ started, bot, rows, sessionId, actions }) {
  if (started.length === 0) return h('div', { className: 'bt-event' }, t("Couldn't start the Worker Session"))
  return h('div', { className: 'bt-event', 'data-worker-dispatch': '' },
    bot && h('span', { className: 'bt-event-name' }, bot.name),
    h('span', null, started.length > 1 ? t('Started {count} Worker Sessions', { count: started.length }) : t('Started Worker Session')),
    started.map(({ id, title }) => {
      const name = h('span', { className: 'bt-event-name' }, title)
      if (!id) return h('span', { key: title }, name)
      const look = rows?.find(worker => worker.id === id)?.look
      return h('button', { key: id, type: 'button', className: 'bt-event-whole', title, onClick: () => actions.openWorker?.(sessionId, { id, title }) },
        look && h(WorkerFace, { id, look, size: 18 }), name)
    }))
}
