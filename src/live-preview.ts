/**
 * Live preview ("Go Live") for the HTML previewer.
 *
 * Why this exists: the preview iframe is sandboxed WITHOUT `allow-same-origin`
 * (an opaque origin), so every sub-resource it requests (`./style.css`,
 * `img/logo.png`, a module script) reaches the host WITHOUT the GUI's auth
 * cookie and the fenced `/sidebar/html` route refuses it — the page renders
 * with broken images and no styles. A live preview serves the page's folder
 * from a route that needs no cookie because the URL itself is the capability:
 *
 *   /sidebar/live/<token>/<path…>      static files of one folder
 *   /sidebar/live/<token>/__live       Server-Sent Events: "reload" on change
 *
 * `<token>` is 128 random bits minted by the fenced `live.start` API, so only
 * a client the GUI already trusts can create one; a token reaches exactly one
 * folder (dot-segments such as `.git` / `.env` are never served, links that
 * leave the folder are refused) and expires after {@link LIVE_IDLE_MS} without
 * traffic or {@link LIVE_MAX_AGE_MS} at the latest.
 *
 * The page lives in an opaque origin, so its own requests are cross-origin:
 * every response carries `access-control-allow-origin: *` (no credentials are
 * ever involved) and answers `OPTIONS` preflights.
 *
 * Measured limit (real host, 0.2.3-alpha.3): the plugin routes sit behind the
 * Host's own request admission, which REFUSES `Origin: null` on every
 * anonymous `/sidebar` route (the same 403 `get /sidebar/file` answers). A
 * browser never sends `Origin` for a frame navigation or a `<link>` / `<img>` /
 * `<script src>` fetch, so the page and its assets load — but a sandboxed
 * page's own `fetch()` / XHR / module import *does* carry `Origin: null` and is
 * refused before this handler runs. That is unchanged from the static preview
 * and cannot be lifted from inside the plugin (never patch the host): pages
 * that read data at runtime need the unsandboxed mode. Root-relative references (`/css/a.css`) would
 * escape the token prefix, so HTML and CSS are rewritten to depth-relative
 * ones (prefix agnostic, which keeps reverse-proxied deployments working).
 *
 * No state is module-level: {@link createLivePreviews} owns the table and its
 * timers and is disposed with the plugin fiber.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, extname, join, relative, isAbsolute, sep } from 'node:path'
import type { SidebarHttpRequest, SidebarHttpResponse } from './context-types.ts'
import { byteRangeOf, streamFileToResponse } from './file-stream.ts'
import { SidebarError } from './wire.ts'

/** Route prefix both the registration and the client URL builder agree on. */
export const LIVE_ROUTE_PREFIX = '/sidebar/live/'
/** The reload stream's path segment under a token. */
export const LIVE_EVENTS_SEGMENT = '__live'
/** The oldest server is stopped when a new one would exceed this. */
export const LIVE_SERVER_LIMIT = 8
/** A server nobody asked anything and no page listens to is stopped after this. */
export const LIVE_IDLE_MS = 30 * 60_000
/** The latest a server stops, page open or not (a tab left open keeps SSE alive). */
export const LIVE_MAX_AGE_MS = 8 * 3_600_000
/** An HTML/CSS document larger than this is streamed untouched (no rewriting / injection). */
export const LIVE_REWRITE_MAX_BYTES = 10 * 1024 * 1024
/** Deepest `../` chain the root widening follows. */
const MAX_PARENT_HOPS = 6
const RELOAD_DEBOUNCE_MS = 80
const HEARTBEAT_MS = 25_000
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/u

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
}

/** Content type of one served file; unknown extensions are binary-safe. */
export function liveContentType(file: string): string {
  return MIME_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/** Whether `target` is `root` or inside it (both already resolved). */
export function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * The path a request names under `root`, or null for anything that could
 * leave it: malformed encoding, NUL, backslashes, and every dot-segment (`..`
 * climbs out; `.git` / `.env` are not part of a site).
 */
export function resolveLiveTarget(root: string, requestPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(requestPath)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const segments = decoded.split('/').filter(segment => segment !== '')
  if (segments.some(segment => segment.startsWith('.'))) return null
  return join(root, ...segments)
}

/** The deepest `../` chain the document's resource references climb. */
export function parentHopsOf(source: string): number {
  let deepest = 0
  const patterns = [
    /\b(?:src|href|poster|data-src|action)\s*=\s*["']((?:\.\.\/)+)/giu,
    /url\(\s*["']?((?:\.\.\/)+)/giu,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      deepest = Math.max(deepest, (match[1] ?? '').length / 3)
    }
  }
  return Math.min(deepest, MAX_PARENT_HOPS)
}

/**
 * The folder to serve for one HTML file: its own folder, widened one level per
 * `../` its references use — never above the session workspace (or, for a file
 * outside it, never above the file's folder). Without widening, a page that
 * links `../shared/site.css` would break exactly the way the sandbox did.
 */
export function liveRootFor(fileDir: string, workspace: string | undefined, source: string): string {
  const limit = workspace !== undefined && isInsideRoot(workspace, fileDir) ? workspace : fileDir
  let root = fileDir
  for (let hop = parentHopsOf(source); hop > 0; hop -= 1) {
    const parent = dirname(root)
    if (parent === root || !isInsideRoot(limit, parent)) break
    root = parent
  }
  return root
}

/** `../` repeated `depth` times, or `./` for the root itself. */
function upFrom(depth: number): string {
  return depth <= 0 ? './' : '../'.repeat(depth)
}

/**
 * Make root-relative references (`src="/img/a.png"`, `url(/fonts/f.woff)`)
 * depth-relative so they stay under the token prefix. Protocol-relative
 * (`//cdn…`) and absolute URLs are left alone.
 */
export function rewriteRootRelative(source: string, depth: number, kind: 'html' | 'css'): string {
  const up = upFrom(depth)
  const cssUrl = (text: string): string => text.replace(
    /url\(\s*(["']?)\/(?!\/)([^)"']*)\1\s*\)/gu,
    (_m, quote: string, rest: string) => `url(${quote}${up}${rest}${quote})`,
  )
  if (kind === 'css') return cssUrl(source)
  return cssUrl(source).replace(
    /(\b(?:src|href|poster|data-src|action)\s*=\s*)(["'])\/(?!\/)([^"']*)\2/giu,
    (_m, head: string, quote: string, rest: string) => `${head}${quote}${up}${rest}${quote}`,
  )
}

/** Puts the reload script before `</body>`, or at the end without one. */
export function injectReloadScript(html: string, depth: number): string {
  const events = `${upFrom(depth)}${LIVE_EVENTS_SEGMENT}`
  const script = `<script>(function(){try{var s=new EventSource(new URL(${JSON.stringify(events)},location.href).href);s.onmessage=function(){location.reload()}}catch(e){}})()</script>`
  const closing = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/iu)
  return closing === -1 ? html + script : html.slice(0, closing) + script + html.slice(closing)
}

/** What `live.start` hands back to the client. */
export interface LiveStarted {
  token: string
  /** The served folder (real path). */
  root: string
  /** The HTML file relative to the root, `/`-separated and URL-encoded per segment. */
  entry: string
}

/** One running server as the manager lists it. */
export interface LiveSummary {
  token: string
  root: string
  entry: string | null
  startedAt: number
  clients: number
  expiresAt: number
}

interface LiveRecord {
  root: string
  token: string
  startedAt: number
  lastActivity: number
  entry: string | null
  clients: Set<SidebarHttpResponse>
  watcher: FSWatcher | null
  debounce: ReturnType<typeof setTimeout> | null
}

/** The table behind the route; disposed with the plugin. */
export interface LivePreviews {
  /** Start (or reuse) the server for the folder one HTML file needs. */
  startForFile(file: string, workspace: string | undefined): Promise<LiveStarted>
  /** Stop one server by token; false when none matched. */
  stop(token: string): boolean
  list(): LiveSummary[]
  /** The `/sidebar/live` route handler (no GUI fence: the token is the capability). */
  handle(req: SidebarHttpRequest, res: SidebarHttpResponse): Promise<void>
  dispose(): void
}

function encodeEntry(rel: string): string {
  return rel.split(sep).map(encodeURIComponent).join('/')
}

function reply(res: SidebarHttpResponse, status: number, message: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  })
  res.end(message)
}

/** Build the live-preview table. `now` is injectable for expiry tests. */
export function createLivePreviews(options: { now?: () => number } = {}): LivePreviews {
  const now = options.now ?? Date.now
  const records = new Map<string, LiveRecord>()
  let timer: ReturnType<typeof setInterval> | null = null

  const stopWatcher = (record: LiveRecord): void => {
    if (record.debounce !== null) clearTimeout(record.debounce)
    record.debounce = null
    record.watcher?.close()
    record.watcher = null
  }

  const close = (record: LiveRecord): void => {
    stopWatcher(record)
    for (const client of record.clients) client.end()
    record.clients.clear()
    records.delete(record.root)
    if (records.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  /** Recursive watching is lazy: only while a page listens, so an idle preview costs nothing. */
  const startWatcher = (record: LiveRecord): void => {
    if (record.watcher !== null) return
    const onChange = (_event: string, name: string | Buffer | null): void => {
      const changed = name?.toString() ?? ''
      if (changed.split(/[\\/]/u).some(segment => segment === 'node_modules' || segment === '.git')) return
      if (record.debounce !== null) clearTimeout(record.debounce)
      record.debounce = setTimeout(() => {
        record.debounce = null
        for (const client of record.clients) client.write('data: reload\n\n')
      }, RELOAD_DEBOUNCE_MS)
    }
    try {
      record.watcher = watch(record.root, { recursive: true }, onChange).on('error', () => {})
    } catch {
      // Recursive watching is missing on some Linux Node builds: top folder only.
      try {
        record.watcher = watch(record.root, onChange).on('error', () => {})
      } catch {
        record.watcher = null
      }
    }
  }

  const reap = (): void => {
    const t = now()
    for (const record of [...records.values()]) {
      const idle = record.clients.size === 0 && t - record.lastActivity > LIVE_IDLE_MS
      if (idle || t - record.startedAt > LIVE_MAX_AGE_MS) close(record)
    }
  }

  const ensureTimer = (): void => {
    if (timer !== null) return
    timer = setInterval(() => {
      for (const record of records.values()) for (const client of record.clients) client.write(': ping\n\n')
      reap()
    }, HEARTBEAT_MS)
    timer.unref()
  }

  const byToken = (token: string): LiveRecord | undefined => {
    const wanted = Buffer.from(token)
    for (const record of records.values()) {
      const candidate = Buffer.from(record.token)
      if (candidate.length === wanted.length && timingSafeEqual(candidate, wanted)) return record
    }
    return undefined
  }

  const serveEvents = (record: LiveRecord, res: SidebarHttpResponse): void => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    })
    res.write(': connected\n\n')
    record.clients.add(res)
    startWatcher(record)
    res.once?.('close', () => {
      record.clients.delete(res)
      if (record.clients.size === 0) stopWatcher(record)
    })
  }

  const serveFile = async (
    record: LiveRecord,
    req: SidebarHttpRequest,
    res: SidebarHttpResponse,
    requestPath: string,
  ): Promise<void> => {
    const joined = resolveLiveTarget(record.root, requestPath)
    if (joined === null) return reply(res, 404, 'Not found')
    let target: string
    let info
    try {
      target = await realpath(joined)
      info = await stat(target)
      if (info.isDirectory()) {
        target = await realpath(join(target, 'index.html'))
        info = await stat(target)
      }
    } catch {
      return reply(res, 404, 'Not found')
    }
    // A link inside the folder that leads out of it is not served.
    if (!info.isFile() || !isInsideRoot(record.root, target)) return reply(res, 404, 'Not found')

    const type = liveContentType(target)
    const depth = Math.max(0, relative(record.root, target).split(sep).length - 1)
    const headers: Record<string, string> = {
      'content-type': type,
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    }
    const isHtml = type.startsWith('text/html')
    if (isHtml || type.startsWith('image/svg') || type.startsWith('application/xhtml')) {
      // A top-level load of the URL (a popup, "open in a new tab") stays opaque.
      headers['content-security-policy'] =
        "sandbox allow-scripts allow-popups allow-downloads allow-modals allow-forms; object-src 'none'"
    }
    const isCss = type.startsWith('text/css')
    if ((isHtml || isCss) && info.size <= LIVE_REWRITE_MAX_BYTES) {
      const source = await readFile(target, 'utf8')
      const rewritten = rewriteRootRelative(source, depth, isHtml ? 'html' : 'css')
      const body = Buffer.from(isHtml ? injectReloadScript(rewritten, depth) : rewritten, 'utf8')
      res.writeHead(200, { ...headers, 'content-length': String(body.length) })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    headers['accept-ranges'] = 'bytes'
    const rawRange = req.headers.range
    const range = byteRangeOf(typeof rawRange === 'string' ? rawRange : undefined, info.size)
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${info.size}` })
      res.end()
      return
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'content-length': String(info.size) })
      res.end()
      return
    }
    await streamFileToResponse(target, info.size, res, headers, range)
  }

  return {
    async startForFile(file, workspace) {
      const realFile = await realpath(file)
      const realWorkspace = workspace === undefined ? undefined : await realpath(workspace).catch(() => undefined)
      const info = await stat(realFile)
      const source = info.size <= LIVE_REWRITE_MAX_BYTES ? await readFile(realFile, 'utf8') : ''
      const root = liveRootFor(dirname(realFile), realWorkspace, source)
      const entry = encodeEntry(relative(root, realFile))
      const running = records.get(root)
      if (running !== undefined) {
        running.entry = entry
        running.lastActivity = now()
        return { token: running.token, root, entry }
      }
      while (records.size >= LIVE_SERVER_LIMIT) {
        const oldest = records.values().next().value
        if (oldest === undefined) break
        close(oldest)
      }
      const record: LiveRecord = {
        root,
        token: randomBytes(16).toString('base64url'),
        startedAt: now(),
        lastActivity: now(),
        entry,
        clients: new Set(),
        watcher: null,
        debounce: null,
      }
      records.set(root, record)
      ensureTimer()
      return { token: record.token, root, entry }
    },
    stop(token) {
      const record = TOKEN_PATTERN.test(token) ? byToken(token) : undefined
      if (record === undefined) return false
      close(record)
      return true
    },
    list() {
      reap()
      return [...records.values()].map(record => ({
        token: record.token,
        root: record.root,
        entry: record.entry,
        startedAt: record.startedAt,
        clients: record.clients.size,
        expiresAt: record.startedAt + LIVE_MAX_AGE_MS,
      }))
    },
    async handle(req, res) {
      try {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, HEAD, OPTIONS',
            'access-control-allow-headers': 'range',
            'access-control-max-age': '600',
          })
          res.end()
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed')
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        if (!pathname.startsWith(LIVE_ROUTE_PREFIX)) return reply(res, 404, 'Not found')
        const afterPrefix = pathname.slice(LIVE_ROUTE_PREFIX.length)
        const slash = afterPrefix.indexOf('/')
        const token = slash === -1 ? afterPrefix : afterPrefix.slice(0, slash)
        const record = TOKEN_PATTERN.test(token) ? byToken(token) : undefined
        if (record === undefined) return reply(res, 404, 'Not found')
        record.lastActivity = now()
        const tail = slash === -1 ? '/' : afterPrefix.slice(slash)
        if (tail === `/${LIVE_EVENTS_SEGMENT}`) {
          serveEvents(record, res)
          return
        }
        await serveFile(record, req, res, tail)
      } catch (error) {
        if (res.headersSent === true) {
          res.destroy?.()
        } else if (error instanceof SidebarError) {
          reply(res, 404, 'Not found')
        } else {
          reply(res, 500, 'Server error')
        }
      }
    },
    dispose() {
      for (const record of [...records.values()]) close(record)
    },
  }
}
