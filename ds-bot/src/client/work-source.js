import { createElement as h } from 'react'
import { t } from './i18n.js'
import { ChevronRightIcon } from './icons.js'
import { BotAvatar } from './mark.js'

/** The Worker's own face: its Bot's character in the Worker's color. */
export const WorkerFace = ({ id, look, size, state, badge = false }) => h(BotAvatar, {
  bot: { id, avatar: { shape: look.shape }, color: look.color }, size, state, badge, live: false,
})

/** Which piece of work a card in the chat speaks for, and the way to it. */
export function WorkSource({ title, onOpen }) {
  const text = h('span', { className: 'bt-from-text' }, t('From “{title}”', { title }))
  return onOpen
    ? h('button', { type: 'button', className: 'bt-from', title: t('View details'), onClick: onOpen }, text, h(ChevronRightIcon))
    : h('div', { className: 'bt-from' }, text)
}
