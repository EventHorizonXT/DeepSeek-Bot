// Serves the reply fonts (src/shared/reply-fonts.js) and the lazy Deep View rich
// component bundle (`assets/deep-view-rich.js`), one exact route per file, so themes
// and on-demand Flow/Math/Map views work offline in every client that loads the plugin.
import { readFile, stat } from 'node:fs/promises'
import { FONT_FILES, FONT_ROUTE } from '../shared/reply-fonts.js'

export const FONT_DIR = new URL('../../assets/fonts/', import.meta.url)
export const DEEP_VIEW_RICH_ROUTE = 'api/bot/deep-view-rich.js'
export const DEEP_VIEW_RICH_FILE = new URL('../../assets/deep-view-rich.js', import.meta.url)

function registerStaticAsset(ctx, path, fileUrl, contentType, label) {
  ctx.effect(() => ctx.connection.fetch.register({
    path,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let info
      try { info = await stat(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
      // The URL stays the same when an update rebuilds the asset, so the browser checks
      // the tag on each load instead of keeping a stale copy for a fixed time.
      const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
      const headers = { 'content-type': contentType, 'cache-control': 'no-cache', etag }
      if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      return new Response(await readFile(fileUrl), { status: 200, headers })
    },
  }), label)
}

export function install(rt) {
  const { ctx } = rt
  for (const file of Object.values(FONT_FILES)) {
    registerStaticAsset(ctx, `/${FONT_ROUTE}/${file}`, new URL(file, FONT_DIR), 'font/woff2', `ds-bot: font route ${file}`)
  }
  registerStaticAsset(ctx, `/${DEEP_VIEW_RICH_ROUTE}`, DEEP_VIEW_RICH_FILE, 'application/javascript; charset=utf-8', 'ds-bot: deep-view rich asset route')
}
