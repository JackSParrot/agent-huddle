import { BrowserWindow } from 'electron'
import QRCode from 'qrcode'
import type { Decision, HuddleState } from '../shared/types'
import { lanAddresses, pairingUrl, startRemoteServer, type RemoteServer } from './remote'
import { log } from './log'

export interface PhoneHandlers {
  rendererDir: string
  getState(): HuddleState
  onDecide(pendingId: string, d: Decision): void
  onJump(sessionId: string): void
  onDismiss(sessionId: string): void
  onRename(sessionId: string, title: string): void
}

const PORT_TRIES = 10

/** Starts and stops the local-network server for the phone, and shows the pairing QR. */
export class PhoneAccess {
  private remote: RemoteServer | null = null
  private token = ''
  private qrWin: BrowserWindow | null = null

  constructor(private readonly h: PhoneHandlers) {}

  get running(): boolean {
    return !!this.remote
  }

  async start(port: number, token: string): Promise<string | null> {
    await this.stop()
    this.token = token
    let lastError = ''
    for (let p = port; p < port + PORT_TRIES; p++) {
      try {
        this.remote = await startRemoteServer({ port: p, token, ...this.h })
        log(`phone access on 0.0.0.0:${p} (${lanAddresses().join(', ') || 'no LAN address'})`)
        return null
      } catch (e) {
        lastError = (e as Error).message
      }
    }
    log(`phone access failed: ${lastError}`)
    return `Couldn't start phone access: ${lastError}`
  }

  async stop(): Promise<void> {
    const r = this.remote
    this.remote = null
    if (r) await r.close()
    this.qrWin?.close()
  }

  broadcast(state: HuddleState): void {
    this.remote?.broadcast(state)
  }

  url(): string | null {
    return this.remote ? pairingUrl(lanAddresses(), this.remote.port, this.token) : null
  }

  async showQr(): Promise<void> {
    const url = this.url()
    const body = url
      ? `<img src="${await QRCode.toDataURL(url, { margin: 1, width: 280, color: { dark: '#000000', light: '#ffffff' } })}" alt="">
         <p class="t">Scan it with the <b>Agent Huddle</b> Android app</p>
         <p>Or with the phone's camera to open it in the browser. The phone must be on the same Wi-Fi.</p>
         <code>${url.replace(/t=[^&]+/, 't=…')}</code>
         <p class="w">Anyone who scans this can allow or deny your agents' requests. Use <b>Reset phone pairing</b> in the tray to cut off phones you've paired.</p>`
      : `<p class="t">No local network address found.</p><p>Connect this computer to Wi-Fi or Ethernet and try again.</p>`
    const html = `<!doctype html><meta charset="utf-8"><title>Connect a phone</title>
      <style>
        body{margin:0;padding:22px;font:13px/1.45 system-ui,sans-serif;background:#141416;color:#e8e8ea;text-align:center}
        img{border-radius:12px;background:#fff;padding:10px}
        .t{font-size:15px;font-weight:600;margin:14px 0 4px} p{margin:4px 0;color:#a7a7ad} b{color:#e8e8ea}
        code{display:block;margin:10px 0;color:#d4f53c;font-size:12px;word-break:break-all}
        .w{font-size:11.5px;color:#d9b45a;margin-top:12px}
      </style><body>${body}</body>`
    if (this.qrWin && !this.qrWin.isDestroyed()) this.qrWin.close()
    const win = new BrowserWindow({
      width: 380,
      height: url ? 600 : 220,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title: 'Connect a phone',
      backgroundColor: '#141416',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    win.on('closed', () => (this.qrWin = null))
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    this.qrWin = win
  }
}
