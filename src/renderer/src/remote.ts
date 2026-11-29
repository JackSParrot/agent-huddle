import type { Decision, HuddleApi, HuddleState } from '@shared/types'

/** Set by the Android app's WebView so the page can ask it to scan a new QR. */
declare global {
  interface Window {
    AndroidHuddle?: { rescan(): void }
  }
}

const KEY = 'huddle-token'

/** The pairing token when the page is served to a phone by the widget, from the QR's URL. */
export function remoteToken(): string | null {
  const t = new URLSearchParams(location.search).get('t')
  try {
    if (t) sessionStorage.setItem(KEY, t)
    return t ?? sessionStorage.getItem(KEY)
  } catch {
    return t
  }
}

/** `window.huddle` for a phone: state over server-sent events, actions as POSTs back to the widget. */
export function installRemote(token: string): void {
  document.documentElement.classList.add('remote')
  // The widget is laid out for a ~370px desktop corner: render at that width and let the phone scale it up,
  // instead of zoom, which throws off the animations' height measurements.
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=360, viewport-fit=cover')
  const q = `t=${encodeURIComponent(token)}`
  const post = (path: string, body: object) =>
    fetch(`/api/${path}?${q}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {})

  const api: HuddleApi = {
    onState(cb) {
      let last: HuddleState = { sessions: [], notice: null }
      let es: EventSource | null = null
      let lostTimer: ReturnType<typeof setTimeout> | null = null
      const connect = () => {
        es = new EventSource(`/api/events?${q}`)
        es.onmessage = (m) => {
          if (lostTimer) clearTimeout(lostTimer)
          lostTimer = null
          try {
            last = JSON.parse(m.data)
            cb(last)
          } catch {}
        }
        es.onerror = () => {
          // EventSource retries on its own; say so only if it stays down for a moment.
          if (lostTimer) return
          lostTimer = setTimeout(() => cb({ ...last, notice: 'Reconnecting to your computer… (same Wi-Fi? Is Agent Huddle running with phone access on?)' }), 3000)
          if (es?.readyState === EventSource.CLOSED) {
            // A 401 closes the stream for good: the pairing was reset.
            fetch(`/api/ping?${q}`)
              .then((r) => r.status === 401 && cb({ sessions: [], notice: 'This phone is no longer paired. Scan the QR again (tray → Connect a phone).' }))
              .catch(() => {})
            setTimeout(connect, 3000)
          }
        }
      }
      connect()
      // Phones suspend background pages; come back with fresh state.
      const onVisible = () => {
        if (document.visibilityState === 'visible' && es?.readyState !== EventSource.OPEN) {
          es?.close()
          connect()
        }
      }
      document.addEventListener('visibilitychange', onVisible)
      return () => {
        document.removeEventListener('visibilitychange', onVisible)
        es?.close()
      }
    },
    decide: (pendingId: string, decision: Decision) => void post('decide', { pendingId, decision }),
    jump: (sessionId) => void post('jump', { sessionId }),
    dismiss: (sessionId) => void post('dismiss', { sessionId }),
    rename: (sessionId, title) => void post('rename', { sessionId, title }),
    setHeight: () => {},
    hide: () => {}
  }
  window.huddle = api
}
