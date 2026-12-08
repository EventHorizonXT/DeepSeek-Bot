// Host-side bridge so Markdown fence slots can reach the active composer
// draft actions and workspace image reader without threading every prop.
let activeInputActions = undefined
let imageReaderInstalled = false

export function setDeepViewInputActions(actions) {
  activeInputActions = actions || undefined
}

export function getDeepViewInputActions() {
  return activeInputActions
}

export function ensureDeepViewWorkspaceImageReader(mod, read) {
  if (!mod || typeof mod.setWorkspaceImageReader !== 'function') return
  if (typeof read !== 'function') return
  if (imageReaderInstalled) return
  mod.setWorkspaceImageReader(read)
  imageReaderInstalled = true
}
