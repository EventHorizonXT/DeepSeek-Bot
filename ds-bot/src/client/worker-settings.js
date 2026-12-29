import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { SelectMenu } from './select-menu.js'
import { Collapse } from './ui/collapse.js'
import { Choice, MiddleEllipsis, SettingRow, SettingSection } from './ui/controls.js'
import { useLocalAgents } from './agent-cards.js'
import { botEngineOf, isLocalRoute } from '../shared/agent-routes.js'
import { hostText, t } from './i18n.js'

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const workModeOf = bot => (bot?.workMode === 'router' ? 'router' : 'direct')
const isSwitchableTo = (bot, targetMode) => {
  if (botEngineOf(bot)) return false
  if (targetMode === 'router' && !(bot?.model ?? bot?.appliedModel)) return false
  return workModeOf(bot) !== targetMode
}

function confirmText(mode, count) {
  if (mode === 'router') {
    return count === 1
      ? t('1 model Bot currently works directly. Switching starts a fresh part in its chats.')
      : t('{count} model Bots currently work directly. Switching starts a fresh part in their chats.', { count })
  }
  return count === 1
    ? t('1 model Bot currently runs in Router mode. Switching starts a fresh part in its chats.')
    : t('{count} model Bots currently run in Router mode. Switching starts a fresh part in their chats.', { count })
}

function mismatchText(mode, count) {
  if (mode === 'router') {
    return count === 1
      ? t('1 model Bot still works directly.')
      : t('{count} model Bots still work directly.', { count })
  }
  return count === 1
    ? t('1 model Bot still runs in Router mode.')
    : t('{count} model Bots still run in Router mode.', { count })
}

const switchLabel = count => (count === 1 ? t('Switch 1 Bot') : t('Switch {count} Bots', { count }))
const applyLabel = count => (count === 1 ? t('Apply to 1 Bot') : t('Apply to {count} Bots', { count }))
const switchedText = count => (count === 1 ? t('Switched 1 Bot.') : t('Switched {count} Bots.', { count }))
const supersededText = count => (count > 0
  ? (count === 1
    ? t('Switched 1 Bot before a newer work mode change took over.')
    : t('Switched {count} Bots before a newer work mode change took over.', { count }))
  : t('Stopped because a newer work mode change took over.'))

function skippedText(skipped) {
  const names = skipped.map(item => item.name)
  const reasons = [...new Set(skipped.map(item => hostText(item.reason || '')).filter(Boolean))]
  const detail = reasons.length === 1
    ? `${names.join(', ')} — ${reasons[0]}`
    : skipped.map(item => (item.reason ? `${item.name} (${hostText(item.reason)})` : item.name)).join(', ')
  return t('Skipped {detail}', { detail })
}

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
  const defaultWorkMode = roster?.prefs?.defaultWorkMode === 'router' ? 'router' : 'direct'
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : []
  const localAgents = useLocalAgents(true)
  const [adding, setAdding] = useState(false)
  const [draftId, setDraftId] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftModel, setDraftModel] = useState('')
  const [draftDesc, setDraftDesc] = useState('')
  const [draftError, setDraftError] = useState('')
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState(null)
  const [pendingMode, setPendingMode] = useState(null)
  const [savingMode, setSavingMode] = useState(false)
  const [modeError, setModeError] = useState('')
  const [modeResult, setModeResult] = useState(null)
  const lastPending = useRef(null)
  const lastPendingCount = useRef(0)
  const activePendingRef = useRef(null)

  const bots = useMemo(() => roster?.bots ?? [], [roster?.bots])
  const differing = useMemo(
    () => bots.filter(bot => isSwitchableTo(bot, defaultWorkMode)),
    [bots, defaultWorkMode],
  )
  const pendingDiffering = useMemo(
    () => (pendingMode ? bots.filter(bot => isSwitchableTo(bot, pendingMode.mode)) : []),
    [bots, pendingMode],
  )
  // Keep the active confirmation open while saving; otherwise drop stale
  // confirmations synchronously if defaultWorkMode flipped externally or all
  // differing Bots already moved into the target mode.
  const activePending = !pendingMode ? null
    : savingMode ? pendingMode
      : pendingMode.changeDefault
        ? (pendingMode.mode === defaultWorkMode ? null : pendingMode)
        : (pendingMode.mode === defaultWorkMode && pendingDiffering.length > 0 ? pendingMode : null)
  activePendingRef.current = activePending
  useEffect(() => {
    if (!savingMode && pendingMode && !activePending) setPendingMode(null)
  }, [savingMode, pendingMode, activePending])
  const confirmOpen = Boolean(activePending)
  if (confirmOpen) {
    lastPending.current = activePending
    lastPendingCount.current = pendingDiffering.length
  }
  const shownPending = confirmOpen ? activePending : lastPending.current
  const shownCount = confirmOpen ? pendingDiffering.length : lastPendingCount.current
  const stagedMode = confirmOpen && (activePending.changeDefault || savingMode) ? activePending.mode : defaultWorkMode

  const saveDefaultOnly = async (targetMode) => {
    if (readOnly || savingMode) return false
    setSavingMode(true)
    setModeError('')
    try {
      await actions.setPrefs({ defaultWorkMode: targetMode })
      setPendingMode(null)
      return true
    } catch (failure) {
      setModeError(failure?.message ?? String(failure))
      return false
    } finally { setSavingMode(false) }
  }

  const pickWorkMode = (nextMode) => {
    if (readOnly || savingMode) return
    setModeError('')
    setModeResult(null)
    if (nextMode === defaultWorkMode) {
      setPendingMode(null)
      return
    }
    const toSwitch = bots.filter(bot => isSwitchableTo(bot, nextMode))
    if (toSwitch.length === 0 || typeof actions?.setAllWorkMode !== 'function') {
      setPendingMode(null)
      void saveDefaultOnly(nextMode)
      return
    }
    setPendingMode({ mode: nextMode, changeDefault: true })
  }

  const switchExisting = async (target) => {
    if (readOnly || savingMode || !target || activePendingRef.current?.mode !== target.mode) return
    setSavingMode(true)
    setModeError('')
    try {
      if (target.changeDefault) {
        await actions.setPrefs({ defaultWorkMode: target.mode })
        setPendingMode({ mode: target.mode, changeDefault: false })
      }
      if (typeof actions?.setAllWorkMode === 'function' && bots.some(bot => isSwitchableTo(bot, target.mode))) {
        const res = await actions.setAllWorkMode(target.mode, { changeWorkMode: true })
        setModeResult({
          switched: Array.isArray(res?.switched) ? res.switched : [],
          skipped: Array.isArray(res?.skipped) ? res.skipped : [],
          unchanged: res?.unchanged ?? 0,
          superseded: res?.superseded === true,
        })
      }
      setPendingMode(null)
    } catch (failure) {
      setModeError(failure?.message ?? String(failure))
    } finally { setSavingMode(false) }
  }

  const options = useMemo(
    () => executorOptions(roster, localAgents, [cfg.defaultModel, ...profiles.map(p => p.model)]),
    [roster, localAgents, cfg.defaultModel, profiles],
  )
  const profileModelOptions = useMemo(
    () => options.filter(entry => entry.value !== ''),
    [options],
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

  const addProfile = () => {
    const id = draftId.trim().toLowerCase()
    const model = draftModel.trim()
    if (!PROFILE_ID_RE.test(id)) {
      setDraftError(t('Use lowercase letters, digits, "-" or "_" for profile id.'))
      return
    }
    if (profiles.some(p => p.id === id && id !== editing)) {
      setDraftError(t('A profile with that id already exists.'))
      return
    }
    if (!model) {
      setDraftError(t('Choose a model or local agent for this profile.'))
      return
    }
    setDraftError('')
    const draft = { id, name: draftName.trim() || id, description: draftDesc.trim(), model }
    const nextProfiles = editing ? profiles.map(p => p.id === editing ? { ...p, ...draft } : p) : [...profiles, draft]
    void Promise.resolve(saveConfig({ ...cfg, profiles: nextProfiles })).then((ok) => {
      if (ok !== false) {
        setDraftId('')
        setDraftName('')
        setDraftModel('')
        setDraftDesc('')
        setAdding(false)
        setEditing(null)
      }
    })
  }

  const removeProfile = (id) => {
    const nextProfiles = profiles.filter(p => p.id !== id)
    void saveConfig({ ...cfg, profiles: nextProfiles })
  }

  return h(SettingSection, {
    title: t('Worker routing'),
    settingId: 'worker-routing',
    action: readOnly ? null : h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: saving,
      onClick: () => {
        setAdding(!adding)
        setEditing(null)
        setDraftId('')
        setDraftName('')
        setDraftModel('')
        setDraftDesc('')
        setDraftError('')
      },
    }, adding ? t('Cancel') : t('Add profile')),
  },
  h('div', { className: 'bt-wk-mode-block', 'data-default-work-mode': defaultWorkMode },
    h(SettingRow, { label: t('Work mode'), settingId: 'default-work-mode' },
      h(Choice, {
        label: t('Work mode'),
        value: stagedMode,
        options: [['direct', 'Work directly'], ['router', 'Router']],
        disabled: readOnly || savingMode,
        pick: pickWorkMode,
      })),
    !confirmOpen && !readOnly && differing.length > 0 && typeof actions?.setAllWorkMode === 'function'
      ? h('div', { className: 'bt-wk-mode-sync', 'data-work-mode-sync': differing.length },
        h('span', { className: 'bt-set-hint' }, mismatchText(defaultWorkMode, differing.length)),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: savingMode,
          onClick: () => {
            setModeError('')
            setModeResult(null)
            setPendingMode({ mode: defaultWorkMode, changeDefault: false })
          },
        }, applyLabel(differing.length)))
      : null,
    !confirmOpen && modeResult && (modeResult.superseded || modeResult.switched.length > 0 || modeResult.skipped.length > 0)
      ? h('div', { className: 'bt-wk-mode-feedback', 'data-work-mode-result': '' },
        modeResult.superseded
          ? h('div', { className: 'bt-set-hint', role: 'status' }, supersededText(modeResult.switched.length))
          : modeResult.switched.length > 0
            ? h('div', { className: 'bt-set-hint', role: 'status' }, switchedText(modeResult.switched.length))
            : null,
        modeResult.skipped.length > 0 ? h('div', { className: 'bt-note bt-danger', role: 'alert' }, skippedText(modeResult.skipped)) : null)
      : null,
    !confirmOpen && modeError
      ? h('div', { className: 'bt-wk-mode-feedback' },
        h('div', { className: 'bt-note bt-danger', role: 'alert' }, hostText(modeError)))
      : null,
    h(Collapse, { open: confirmOpen },
      shownPending ? h('div', { className: 'bt-runmode bt-wk-mode-confirm-wrap', 'data-global-work-mode-confirm': shownPending.mode },
        h('div', { className: 'bt-runmode-confirm', role: 'group', 'aria-label': t('Work mode') },
          shownCount > 0 ? h('div', { className: 'bt-runmode-note' }, confirmText(shownPending.mode, shownCount)) : null,
          confirmOpen && modeError ? h('div', { className: 'bt-note bt-danger', role: 'alert' }, hostText(modeError)) : null,
          h('div', { className: 'bt-runmode-actions' },
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: savingMode || !confirmOpen,
              onClick: () => { setPendingMode(null); setModeError('') },
            }, t('Cancel')),
            shownPending.changeDefault && shownCount > 0 ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: readOnly || savingMode || !confirmOpen,
              onClick: () => { if (activePendingRef.current?.mode === shownPending.mode) void saveDefaultOnly(shownPending.mode) },
            }, t('New Bots only')) : null,
            shownCount > 0
              ? h('button', {
                type: 'button',
                className: 'bt-send bt-soft-sm',
                disabled: readOnly || savingMode || !confirmOpen,
                onClick: () => void switchExisting(shownPending),
              }, savingMode ? t('Switching…') : switchLabel(shownCount))
              : shownPending.changeDefault
                ? h('button', {
                  type: 'button',
                  className: 'bt-send bt-soft-sm',
                  disabled: readOnly || savingMode || !confirmOpen,
                  onClick: () => { if (activePendingRef.current?.mode === shownPending.mode) void saveDefaultOnly(shownPending.mode) },
                }, t('Save'))
                : null))) : null)),
  h(SettingRow, { label: t('Default worker executor'), settingId: 'worker-default-executor' },
    h(SelectMenu, {
      label: t('Default worker executor'),
      value: cfg.defaultModel ?? '',
      options,
      disabled: readOnly || saving,
      onChange: value => void saveConfig({ ...cfg, defaultModel: value || undefined }),
    }),
    cfg.defaultModel ? h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: readOnly || saving,
      onClick: () => void saveConfig({ ...cfg, defaultModel: undefined }),
    }, t('Reset')) : null),
  ...profiles.map(profile => h('div', { key: profile.id, className: 'bt-set-row bt-wk-profile-row' },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-bs-label' }, `${profile.name} (${profile.id})`),
      h('span', { className: 'bt-set-hint' }, h(MiddleEllipsis, { text: profile.model })),
      profile.description ? h('span', { className: 'bt-set-hint' }, profile.description) : null),
    readOnly ? null : h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: adding || saving,
      onClick: () => {
        setEditing(profile.id)
        setDraftId(profile.id)
        setDraftName(profile.name)
        setDraftModel(profile.model)
        setDraftDesc(profile.description ?? '')
        setDraftError('')
        setAdding(true)
      },
    }, t('Edit')),
    readOnly ? null : h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: adding || saving, onClick: () => removeProfile(profile.id),
    }, t('Remove')))),
  adding && !readOnly ? h('div', { className: 'bt-wk-profile-form' },
    h('div', { className: 'bt-wk-profile-grid' },
      h('input', {
        className: 'bt-input',
        value: draftId,
        disabled: Boolean(editing),
        placeholder: t('Profile id (e.g. coding)'),
        'aria-label': t('Profile id'),
        maxLength: 32,
        onChange: event => setDraftId(event.target.value),
      }),
      h('input', {
        className: 'bt-input',
        value: draftName,
        placeholder: t('Display name'),
        'aria-label': t('Display name'),
        maxLength: 48,
        onChange: event => setDraftName(event.target.value),
      })),
    h(SelectMenu, {
      label: t('Profile executor'),
      value: draftModel,
      placeholder: t('Choose a model or local agent'),
      options: profileModelOptions,
      disabled: readOnly || saving,
      onChange: setDraftModel,
    }),
    h('input', {
      className: 'bt-input',
      value: draftDesc,
      placeholder: t('When should Router pick this profile?'),
      'aria-label': t('Profile description'),
      maxLength: 160,
      onChange: event => setDraftDesc(event.target.value),
    }),
    draftError ? h('div', { className: 'bt-note bt-danger', role: 'alert' }, draftError) : null,
    h('div', { className: 'bt-actions' },
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: saving, onClick: addProfile }, t('Save profile')))) : null)
}
