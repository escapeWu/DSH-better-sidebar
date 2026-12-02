/**
 * Live preview contract (src/live-preview.ts): the token route serves one
 * folder, never leaves it, rewrites root-relative references under the token
 * prefix, injects the reload script, and honours expiry.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SidebarHttpRequest, SidebarHttpResponse } from '../src/context-types.ts'
import {
  LIVE_IDLE_MS, LIVE_MAX_AGE_MS, LIVE_SERVER_LIMIT, createLivePreviews, injectReloadScript,
  liveRootFor, parentHopsOf, resolveLiveTarget, rewriteRootRelative,
} from '../src/live-preview.ts'

interface Captured { status: number; headers: Record<string, string>; body: string }

function request(url: string, method = 'GET'): SidebarHttpRequest {
  return { url, method, headers: {}, [Symbol.asyncIterator]: async function* () { /* empty */ } } as SidebarHttpRequest
}

function capture(): { res: SidebarHttpResponse; done: Promise<Captured> } {
  let resolve!: (value: Captured) => void
  const done = new Promise<Captured>(r => { resolve = r })
  const state: Captured = { status: 0, headers: {}, body: '' }
  const res: SidebarHttpResponse = {
    statusCode: 200,
    headersSent: false,
    writeHead(status: number, headers?: Record<string, string>) { state.status = status; state.headers = headers ?? {}; res.headersSent = true },
    write(chunk: string | Uint8Array) { state.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(); return true },
    end(body?: string | Uint8Array) { if (body !== undefined) state.body += typeof body === 'string' ? body : Buffer.from(body).toString(); resolve(state) },
    once() { return res },
  }
  return { res, done }
}

async function get(live: ReturnType<typeof createLivePreviews>, url: string): Promise<Captured> {
  const { res, done } = capture()
  await live.handle(request(url), res)
  return done
}

let dir: string
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'live-'))) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('pure helpers', () => {
  it('refuses traversal, dot segments, backslashes and NUL', () => {
    expect(resolveLiveTarget('/r', '/a/b.css')).toBe('/r/a/b.css')
    expect(resolveLiveTarget('/r', '/../x')).toBeNull()
    expect(resolveLiveTarget('/r', '/%2e%2e/x')).toBeNull()
    expect(resolveLiveTarget('/r', '/.git/config')).toBeNull()
    expect(resolveLiveTarget('/r', '/a%5Cb')).toBeNull()
    expect(resolveLiveTarget('/r', '/a%00')).toBeNull()
    expect(resolveLiveTarget('/r', '/%E0%A4%A')).toBeNull()
  })

  it('rewrites root-relative references to depth-relative ones and leaves the rest', () => {
    const html = '<link href="/a.css"><img src=\'/img/x.png\'><script src="//cdn/x.js"></script><a href="https://e.com/">x</a><div style="background:url(/bg.png)"></div>'
    const out = rewriteRootRelative(html, 2, 'html')
    expect(out).toContain('href="../../a.css"')
    expect(out).toContain("src='../../img/x.png'")
    expect(out).toContain('src="//cdn/x.js"')
    expect(out).toContain('https://e.com/')
    expect(out).toContain('url(../../bg.png)')
    expect(rewriteRootRelative('a{background:url("/f.woff")}', 0, 'css')).toBe('a{background:url("./f.woff")}')
  })

  it('injects the reload script before the last </body>', () => {
    expect(injectReloadScript('<html><body>x</body></html>', 1)).toMatch(/x<script>.*\.\.\/__live.*<\/script><\/body>/su)
    expect(injectReloadScript('<p>x</p>', 0)).toMatch(/<p>x<\/p><script>/u)
  })

  it('widens the root by the `../` depth but never above the workspace', () => {
    expect(parentHopsOf('<link href="../../x.css"><img src="../y.png">')).toBe(2)
    expect(parentHopsOf('<p>none</p>')).toBe(0)
    expect(liveRootFor('/w/a/b', '/w', '<link href="../../x.css">')).toBe('/w')
    expect(liveRootFor('/w/a/b', '/w', '<link href="../../../../x.css">')).toBe('/w')
    expect(liveRootFor('/o/a', '/w', '<link href="../x.css">')).toBe('/o/a')
  })
})

describe('createLivePreviews', () => {
  it('serves the folder through the token, with CORS and an injected reload script', async () => {
    writeFileSync(join(dir, 'index.html'), '<html><body><link rel="stylesheet" href="/s.css"><img src="logo.png"></body></html>')
    writeFileSync(join(dir, 's.css'), 'body{background:url(/bg.png)}')
    writeFileSync(join(dir, 'logo.png'), 'PNG')
    const live = createLivePreviews()
    const started = await live.startForFile(join(dir, 'index.html'), dir)
    expect(started.entry).toBe('index.html')
    expect(started.token).toMatch(/^[A-Za-z0-9_-]{22}$/u)

    const page = await get(live, `/sidebar/live/${started.token}/index.html`)
    expect(page.status).toBe(200)
    expect(page.headers['access-control-allow-origin']).toBe('*')
    expect(page.headers['content-type']).toContain('text/html')
    expect(page.headers['content-security-policy']).toContain('sandbox')
    expect(page.body).toContain('href="./s.css"')
    expect(page.body).toContain('EventSource')

    const css = await get(live, `/sidebar/live/${started.token}/s.css`)
    expect(css.headers['content-type']).toContain('text/css')
    expect(css.body).toBe('body{background:url(./bg.png)}')

    expect((await get(live, `/sidebar/live/${started.token}/`)).status).toBe(200)
    live.dispose()
  })

  it('404s an unknown token, a missing file, dot files, traversal and links leaving the folder', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'live-out-')))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'secret')
      mkdirSync(join(dir, 'site'))
      writeFileSync(join(dir, 'site', 'index.html'), '<p>hi</p>')
      writeFileSync(join(dir, 'site', '.env'), 'K=V')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'site', 'leak.txt'))
      const live = createLivePreviews()
      const { token } = await live.startForFile(join(dir, 'site', 'index.html'), dir)
      expect((await get(live, `/sidebar/live/${'A'.repeat(22)}/index.html`)).status).toBe(404)
      expect((await get(live, '/sidebar/live/short/index.html')).status).toBe(404)
      expect((await get(live, `/sidebar/live/${token}/nope.js`)).status).toBe(404)
      expect((await get(live, `/sidebar/live/${token}/.env`)).status).toBe(404)
      expect((await get(live, `/sidebar/live/${token}/%2e%2e/secret.txt`)).status).toBe(404)
      expect((await get(live, `/sidebar/live/${token}/leak.txt`)).status).toBe(404)
      live.dispose()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('widens to the parent when the page links ../ and reuses one server per folder', async () => {
    mkdirSync(join(dir, 'pages'))
    writeFileSync(join(dir, 'shared.css'), 'a{}')
    writeFileSync(join(dir, 'pages', 'a.html'), '<link href="../shared.css">')
    writeFileSync(join(dir, 'pages', 'b.html'), '<p>b</p>')
    const live = createLivePreviews()
    const a = await live.startForFile(join(dir, 'pages', 'a.html'), dir)
    expect(a.root).toBe(dir)
    expect(a.entry).toBe('pages/a.html')
    expect((await get(live, `/sidebar/live/${a.token}/shared.css`)).status).toBe(200)
    // b.html alone would root at pages/, a different folder → a second server.
    const b = await live.startForFile(join(dir, 'pages', 'b.html'), dir)
    expect(b.token).not.toBe(a.token)
    expect((await live.startForFile(join(dir, 'pages', 'a.html'), dir)).token).toBe(a.token)
    expect(live.list()).toHaveLength(2)
    expect(live.stop(a.token)).toBe(true)
    expect(live.stop(a.token)).toBe(false)
    expect((await get(live, `/sidebar/live/${a.token}/shared.css`)).status).toBe(404)
    live.dispose()
  })

  it('answers OPTIONS preflight and 405s other methods', async () => {
    const live = createLivePreviews()
    const { res, done } = capture()
    await live.handle(request('/sidebar/live/x/y', 'OPTIONS'), res)
    expect((await done).status).toBe(204)
    const post = capture()
    await live.handle(request('/sidebar/live/x/y', 'POST'), post.res)
    expect((await post.done).status).toBe(405)
    live.dispose()
  })

  it('opens the reload stream and registers the page as a client', async () => {
    writeFileSync(join(dir, 'index.html'), '<p/>')
    const live = createLivePreviews()
    const { token } = await live.startForFile(join(dir, 'index.html'), dir)
    const { res } = capture()
    await live.handle(request(`/sidebar/live/${token}/__live`), res)
    expect(live.list()[0]?.clients).toBe(1)
    live.dispose()
  })

  it('expires an idle server and an over-age one, and caps the table', async () => {
    let clock = 1_000
    const live = createLivePreviews({ now: () => clock })
    writeFileSync(join(dir, 'index.html'), '<p/>')
    await live.startForFile(join(dir, 'index.html'), dir)
    clock += LIVE_IDLE_MS + 1
    expect(live.list()).toHaveLength(0)

    await live.startForFile(join(dir, 'index.html'), dir)
    const { token } = live.list()[0]!
    // Keep it busy past the max age: age alone still stops it.
    for (let i = 0; i < 20; i += 1) {
      clock += LIVE_MAX_AGE_MS / 10
      await get(live, `/sidebar/live/${token}/index.html`).catch(() => undefined)
      if (live.list().length === 0) break
    }
    expect(live.list()).toHaveLength(0)

    for (let i = 0; i < LIVE_SERVER_LIMIT + 3; i += 1) {
      const sub = join(dir, `d${i}`)
      mkdirSync(sub)
      writeFileSync(join(sub, 'index.html'), '<p/>')
      await live.startForFile(join(sub, 'index.html'), sub)
    }
    expect(live.list()).toHaveLength(LIVE_SERVER_LIMIT)
    live.dispose()
  })
})
