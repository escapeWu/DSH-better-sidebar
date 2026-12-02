/**
 * The live HTML preview frame: asks the host to serve the page's folder from
 * the token route (see `live-preview.ts`) and frames that URL, so relative
 * CSS / JS / images / fetches load and the page reloads when a file under the
 * folder changes. The frame keeps the SAME sandbox tokens as the static
 * preview (no `allow-same-origin`): the token in the URL is what authorises
 * the page's sub-requests, not a cookie.
 *
 * Falls back (via `onFailed`) when the host cannot start the server, and is
 * not used in the desktop shell, whose `dsh-app:` scheme rejects the requests
 * of an opaque-origin subframe (#1143) — there the inlining preview stays.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { api, liveUrl } from './api.ts'
import type { SessionScope } from './api.ts'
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
  /** The server could not start: the caller shows the static preview instead. */
  onFailed: () => void
}

export function LivePreviewFrame(props: LivePreviewFrameProps): ReactNode {
  const { scope, path, title, className, sandboxed, onFailed } = props
  const [src, setSrc] = useState<string | undefined>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    setSrc(undefined)
    api.liveStart(scope, path, controller.signal).then(
      (started) => { if (!controller.signal.aborted) setSrc(liveUrl(started)) },
      () => { if (!controller.signal.aborted) onFailed() },
    )
    return () => { controller.abort() }
    // The scope identity is the session + cwd; onFailed is a stable state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.sessionId, scope.cwd, path])

  if (src === undefined) return <LoadingIndicator label={t('liveStarting')} />
  return (
    <iframe
      className={className}
      src={src}
      sandbox={sandboxed ? HTML_IFRAME_SANDBOX : undefined}
      referrerPolicy="no-referrer"
      allow=""
      title={title}
    />
  )
}
