/**
 * The live HTML preview frame.
 *
 * Why the frame does not simply point at the live route: DSH's request
 * admission refuses every `Sec-Fetch-Site: cross-site` request (measured on
 * 0.2.3-alpha.3 — same-origin / same-site / none pass, cross-site is 403), and
 * a SANDBOXED frame is an opaque origin, so every sub-resource the page itself
 * requests is cross-site and is refused before the route runs. Pointing the
 * frame at the route therefore renders the document and nothing else — the
 * exact bug the live preview exists to fix.
 *
 * The sanctioned shape is the desktop shell's: a TRUSTED parent fetches the
 * document and every local resource through the plugin's own routes, inlines
 * them (`html-preview-inline.ts`), and frames the self-contained result as a
 * blob. The frame keeps the sandbox and never gains `allow-same-origin`, and
 * the page needs no request of its own. The live route is what is being
 * fetched: it serves the page's whole folder — including files ABOVE the page
 * (`../shared/site.css`) that the old per-file route could never reach — and
 * its SSE stream reloads the frame when anything under the folder changes.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { api, liveEventsUrl, liveUrl } from './api.ts'
import type { SessionScope } from './api.ts'
import { inlineHtmlDocument } from './html-preview-inline.ts'
import { HTML_IFRAME_SANDBOX } from './html-preview.ts'
import { t } from './locales.ts'
import { LoadingIndicator } from './ui/LoadingIndicator.tsx'

export interface LivePreviewFrameProps {
  scope: SessionScope
  path: string
  title: string
  className?: string
  /** Whether the sandbox attribute is applied (off = the explicit unsafe mode). */
  sandboxed: boolean
  /** The server could not start (or the page could not be read): use the static preview. */
  onFailed: () => void
}

/** One fetched resource for the inliner (absolute URL → bytes + media type). */
async function fetchInlineResource(url: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mediaType: string } | undefined> {
  const response = await fetch(url, { cache: 'no-cache', signal })
  if (!response.ok) return undefined
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() || 'application/octet-stream'
  return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType }
}

/** Fetch the page from the live route and inline its folder's resources. */
async function buildInlineDocument(pageUrl: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(pageUrl, { cache: 'no-cache', signal })
  if (!response.ok) throw new Error(`live preview: page answered ${response.status}`)
  const source = await response.text()
  return await inlineHtmlDocument(source, pageUrl, url => fetchInlineResource(url, signal))
}

export function LivePreviewFrame(props: LivePreviewFrameProps): ReactNode {
  const { scope, path, title, className, sandboxed, onFailed } = props
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; url: string; pageUrl: string; token: string }
    | { status: 'failed' }
  >({ status: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    setState({ status: 'loading' })
    void (async () => {
      try {
        const started = await api.liveStart(scope, path, controller.signal)
        const pageUrl = liveUrl(started)
        const inlined = await buildInlineDocument(pageUrl, controller.signal)
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(new Blob([inlined], { type: 'text/html;charset=utf-8' }))
        setState({ status: 'ready', url: objectUrl, pageUrl, token: started.token })
      } catch {
        if (controller.signal.aborted) return
        setState({ status: 'failed' })
        onFailed()
      }
    })()
    return () => {
      controller.abort()
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl)
    }
    // The scope identity is the session + cwd; onFailed is a stable state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.sessionId, scope.cwd, path])

  // Reload on change: the live server pushes "reload" over its SSE stream; the
  // frame is a blob, so the parent re-inlines and swaps the object URL.
  const ready = state.status === 'ready' ? state : undefined
  useEffect(() => {
    if (ready === undefined) return
    const controller = new AbortController()
    const events = new EventSource(liveEventsUrl(ready.token))
    let current = ready.url
    events.onmessage = () => {
      void (async () => {
        try {
          const inlined = await buildInlineDocument(ready.pageUrl, controller.signal)
          const next = URL.createObjectURL(new Blob([inlined], { type: 'text/html;charset=utf-8' }))
          const previous = current
          current = next
          setState({ status: 'ready', url: next, pageUrl: ready.pageUrl, token: ready.token })
          URL.revokeObjectURL(previous)
        } catch {
          // Keep showing the last good document.
        }
      })()
    }
    return () => {
      controller.abort()
      events.close()
    }
  }, [ready])

  if (state.status === 'failed') return <LoadingIndicator label={t('liveFailed')} />
  if (state.status === 'loading') return <LoadingIndicator label={t('liveStarting')} />
  return (
    <iframe
      className={className}
      src={state.url}
      sandbox={sandboxed ? HTML_IFRAME_SANDBOX : undefined}
      referrerPolicy="no-referrer"
      allow=""
      title={title}
    />
  )
}
