// Desktop-only lazy wrapper for ds-bot/src/client/ui/dialog.js.
import { createCompactLazy } from './compact-lazy.js'

const DIALOG_RE = /\/dialog(?:-[^/?#]+)?\.js(?:$|[?#])/i

export const Dialog = createCompactLazy({
  name: 'dialog',
  load: () => import('../../../../ds-bot/src/client/ui/dialog.js'),
  chunkPattern: DIALOG_RE,
  pick: m => m.Dialog,
})
