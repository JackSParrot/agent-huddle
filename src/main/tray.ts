import { app, Menu, Tray, nativeImage, shell, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { configDir, loadConfig, saveConfig } from './config'

export function iconPath(name: string): string {
  return app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), 'resources', name)
}

const isMac = process.platform === 'darwin'

/** Start at login; Windows needs the exe path so it follows updates, macOS registers the app bundle itself. */
export function setStartAtLogin(on: boolean): void {
  app.setLoginItemSettings(isMac ? { openAtLogin: on } : { openAtLogin: on, path: process.execPath })
}

function trayImage() {
  if (!isMac) return nativeImage.createFromPath(iconPath('tray.png'))
  // Black template image: macOS tints it to match a light or dark menu bar.
  const img = nativeImage.createFromPath(iconPath('trayTemplate.png'))
  img.setTemplateImage(true)
  return img
}

export interface PhoneMenu {
  isOn(): boolean
  setOn(on: boolean): void
  showQr(): void
  reset(): void
}

export function createTray(win: BrowserWindow, opts: { onReconnect(): void; onQuit(): void; phone: PhoneMenu }): Tray {
  const tray = new Tray(trayImage())
  tray.setToolTip(`Agent Huddle v${app.getVersion()}`)

  const toggle = () => (win.isVisible() ? win.hide() : win.showInactive())

  const build = () =>
    Menu.buildFromTemplate([
      { label: win.isVisible() ? 'Hide widget' : 'Show widget', click: () => { toggle(); tray.setContextMenu(build()) } },
      { type: 'separator' },
      {
        label: isMac ? 'Start at login' : 'Start with Windows',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => {
          setStartAtLogin(item.checked)
          saveConfig({ ...loadConfig(), autostart: item.checked })
        }
      },
      { label: 'Reconnect Claude Code', click: opts.onReconnect },
      { type: 'separator' },
      {
        label: 'Phone access (local network)',
        type: 'checkbox',
        checked: opts.phone.isOn(),
        click: (item) => {
          opts.phone.setOn(item.checked)
          setTimeout(() => tray.setContextMenu(build()), 300)
        }
      },
      { label: 'Connect a phone (QR)…', enabled: opts.phone.isOn(), click: opts.phone.showQr },
      { label: 'Reset phone pairing', enabled: opts.phone.isOn(), click: opts.phone.reset },
      { label: 'Open log folder', click: () => void shell.openPath(configDir()) },
      { type: 'separator' },
      { label: `Agent Huddle v${app.getVersion()}`, enabled: false },
      { type: 'separator' },
      { label: 'Quit Agent Huddle', click: opts.onQuit }
    ])

  tray.setContextMenu(build())
  // On macOS a click opens the menu (the usual menu bar behaviour); on Windows it shows or hides the widget.
  if (!isMac) tray.on('click', toggle)
  win.on('show', () => tray.setContextMenu(build()))
  win.on('hide', () => tray.setContextMenu(build()))
  return tray
}
