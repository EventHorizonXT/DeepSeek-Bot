// Serves the lazy Deep View rich component bundle (`assets/deep-view-rich.js`),
// so on-demand Flow/Math/Map views work offline in every client that loads the plugin.
import { readFile, stat } from 'node:fs/promises'

export const DEEP_VIEW_RICH_ROUTE = 'api/bot/deep-view-rich.js'
export const DEEP_VIEW_RICH_FILE = new URL('../../assets/deep-view-rich.js', import.meta.url)

export function createDeepViewRichRoute(fileUrl = DEEP_VIEW_RICH_FILE) {
  return {
    path: `/${DEEP_VIEW_RICH_ROUTE}`,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let info
      try { info = await stat(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
      // The URL stays the same when an update rebuilds the asset, so the browser checks
      // the tag on each load instead of keeping a stale copy for a fixed time.
      const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
      const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', etag }
      if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      return new Response(await readFile(fileUrl), { status: 200, headers })
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  ctx.effect(() => ctx.connection.fetch.register(createDeepViewRichRoute()), 'ds-bot: deep-view rich asset route')
}
