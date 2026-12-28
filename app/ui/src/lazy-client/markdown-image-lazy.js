// Desktop-only lazy wrapper for markdown-image.js.
import { createCompactLazy } from './compact-lazy.js'
export { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext } from '../markdown-image-context.js'

const MARKDOWN_IMAGE_RE = /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i

export const MarkdownImage = createCompactLazy({
  name: 'markdown-image',
  load: () => import('../markdown-image.js'),
  chunkPattern: MARKDOWN_IMAGE_RE,
  pick: m => m.MarkdownImage,
})
