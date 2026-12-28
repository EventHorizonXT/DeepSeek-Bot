import { createElement as h, useMemo, useState } from 'react'
import { SelectMenu } from './select-menu.js'
import { modelOf } from './model-menu.js'
import { AddRow, SettingRow, SettingSection } from './ui/controls.js'
import { useLocalAgents } from './agent-cards.js'
import { isLocalRoute } from '../shared/agent-routes.js'
import { t } from './i18n.js'

// A CLI's own default model is best known by the CLI.
const modelLabel = (ref, roster) => {
  const model = modelOf({ model: ref }, roster)
  return isLocalRoute(ref) && ref.endsWith('/default') ? model?.provider : model?.name
}

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

function executorOptions(roster, localAgents, extraRefs = []) {
  const seen = new Set()
  const dshOptions = []
  for (const entry of roster?.models ?? []) {
    if (!entry?.ref || isLocalRoute(entry.ref) || seen.has(entry.ref)) continue
    seen.add(entry.ref)
    dshOptions.push({
      value: entry.ref,
      label: entry.name ? `${entry.name} (${entry.providerName || entry.provider || 'DSH'})` : entry.ref,
    })
  }
  const localOptions = []
  for (const agent of localAgents?.agents ?? []) {
    if (!agent?.route) continue
    const ref = `${agent.route}/default`
    if (seen.has(ref)) continue
    seen.add(ref)
    localOptions.push({
      value: ref,
      label: `${agent.name || agent.route} (${t('Local agent')})`,
    })
  }
  for (const entry of roster?.models ?? []) {
    if (!entry?.ref || !isLocalRoute(entry.ref) || seen.has(entry.ref)) continue
    seen.add(entry.ref)
    localOptions.push({
      value: entry.ref,
      label: entry.name ? `${entry.name} (${t('Local agent')})` : entry.ref,
    })
  }
  const customOptions = []
  for (const ref of extraRefs) {
    if (typeof ref !== 'string' || ref === '' || seen.has(ref)) continue
    seen.add(ref)
    customOptions.push({ value: ref, label: ref })
  }
  const groups = [
    { value: '', label: t('Same model as Bot') },
  ]
  if (dshOptions.length > 0) groups.push({ label: t('DS Bot models'), options: dshOptions })
  if (localOptions.length > 0) groups.push({ label: t('Local agents'), options: localOptions })
  if (customOptions.length > 0) groups.push({ label: t('Saved'), options: customOptions })
  return groups
}

export function WorkerRoutingSection({ roster, actions, run, readOnly = false }) {
  const cfg = roster?.prefs?.workerConfig ?? {}
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : []
  const localAgents = useLocalAgents(true)
  // `true` adds a profile, an id edits that one.
  const [editing, setEditing] = useState(null)
  const [saving, setSaving] = useState(false)

  const options = useMemo(
    () => executorOptions(roster, localAgents, [cfg.defaultModel, ...profiles.map(p => p.model)]),
    [roster, localAgents, cfg.defaultModel, profiles],
  )
  const saveConfig = async (next) => {
    if (readOnly || saving) return false
    const cleaned = {
      ...(next.defaultModel ? { defaultModel: next.defaultModel } : {}),
      ...(next.defaultEffort ? { defaultEffort: next.defaultEffort } : {}),
      ...(next.defaultPreset ? { defaultPreset: next.defaultPreset } : {}),
      ...(Array.isArray(next.profiles) && next.profiles.length > 0 ? { profiles: next.profiles } : {}),
    }
    setSaving(true)
    try {
      return await run(actions.setPrefs({ workerConfig: Object.keys(cleaned).length > 0 ? cleaned : null }))
    } finally { setSaving(false) }
  }

  const close = () => setEditing(null)
  const form = current => h(ProfileForm, {
    key: current?.id ?? 'new', current, profiles, saving, close,
    options: options.filter(entry => entry.value !== ''),
    save: next => saveConfig({ ...cfg, profiles: next }),
  })

  return h(SettingSection, { title: t('Workers'), settingId: 'worker-routing' },
    h(SettingRow, { label: t('Worker model'), settingId: 'worker-default-executor' },
      h(SelectMenu, {
        label: t('Worker model'),
        value: cfg.defaultModel ?? '',
        options,
        disabled: readOnly || saving,
        onChange: value => void saveConfig({ ...cfg, defaultModel: value || undefined }),
      })),
    ...profiles.map(profile => editing === profile.id
      ? form(profile)
      : h(SettingRow, { key: profile.id, label: profile.name, hint: [modelLabel(profile.model, roster), profile.description].filter(Boolean).join(' · ') },
          readOnly ? null : h('button', {
            type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, 'aria-label': `${t('Edit')}: ${profile.name}`,
            onClick: () => setEditing(profile.id),
          }, t('Edit')))),
    readOnly ? null : editing === true ? form() : h(AddRow, { label: t('Add profile'), disabled: saving, onClick: () => setEditing(true) }))
}

function ProfileForm({ current, profiles, options, saving, save, close }) {
  const [draft, setDraft] = useState({ id: '', name: '', model: '', description: '', ...current })
  const [error, setError] = useState('')
  const set = key => event => setDraft({ ...draft, [key]: event.target.value })
  const store = async (next) => { if (await save(next) !== false) close() }
  const submit = () => {
    const id = draft.id.trim().toLowerCase()
    if (!PROFILE_ID_RE.test(id)) return setError(t('Use lowercase letters, digits, "-" or "_" for profile id.'))
    if (!current && profiles.some(entry => entry.id === id)) return setError(t('A profile with that id already exists.'))
    if (!draft.model) return setError(t('Choose a model or local agent for this profile.'))
    const entry = { ...draft, id, name: draft.name.trim() || id, description: draft.description.trim() }
    return void store(current ? profiles.map(item => (item.id === id ? entry : item)) : [...profiles, entry])
  }
  return h('div', { className: 'bt-set-form' },
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' }, h('span', null, t('Name')),
        h('input', { className: 'bt-input', value: draft.name, autoFocus: true, maxLength: 48, onChange: set('name') })),
      h('label', { className: 'bt-set-field' }, h('span', null, t('Profile id')),
        h('input', { className: 'bt-input', value: draft.id, disabled: Boolean(current), placeholder: 'coding', spellCheck: false, maxLength: 32, onChange: set('id') }))),
    h('div', { className: 'bt-set-field' }, h('span', null, t('Model')),
      h(SelectMenu, {
        label: t('Model'), value: draft.model, placeholder: t('Choose a model or local agent'), options, disabled: saving,
        onChange: model => setDraft({ ...draft, model }),
      })),
    h('label', { className: 'bt-set-field' }, h('span', null, t('When should Router pick this profile?')),
      h('input', { className: 'bt-input', value: draft.description, maxLength: 160, onChange: set('description') })),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      current ? h('button', {
        type: 'button', className: 'bt-soft bt-soft-sm bt-danger bt-wk-remove', disabled: saving,
        onClick: () => void store(profiles.filter(entry => entry.id !== current.id)),
      }, t('Remove')) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: saving, onClick: submit }, t('Save'))))
}
