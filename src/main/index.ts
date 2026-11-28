import { app, ipcMain, type BrowserWindow, type Tray } from 'electron'
import { basename, join } from 'node:path'
import type { Decision, HookEvent, HuddleState, PendingView, Session, SessionHost } from '../shared/types'
import { HOOK_PORT, HOOK_PORT_RANGE } from '../shared/types'
import { claudeSettingsPath, configDir, loadConfig } from './config'
import { NameStore } from './names'
import { readBranch } from './git'
import { installHooks, removeHooks } from './hooks-config'
import { jumpToSession } from './jump'
import { log } from './log'
import { PendingRegistry } from './pending'
import { startServer } from './server'
import { reduce, withPending, withTitle } from './store'
import { createTray, setStartAtLogin } from './tray'
import { createWidget, fitHeight } from './window'

const HOLD_TIMEOUT_MS = 300_000
/** Permission cards wait this long, so ones auto mode or the desktop app settles on their own never show. */
const SHOW_DELAY_MS = 2500
const FLASH_MS = 2500

if (!app.requestSingleInstanceLock()) app.quit()

let win: BrowserWindow | null = null
let tray: Tray | null = null
let sessions = new Map<string, Session>()
let notice: string | null = null
const registry = new PendingRegistry()
const names = new NameStore(join(configDir(), 'names.json'))
let quitting = false

let emitTimer: NodeJS.Timeout | null = null
function emit() {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    const state: HuddleState = {
      sessions: [...sessions.values()].sort((a, b) => a.startedAt - b.startedAt),
      notice
    }
    win?.webContents.send('huddle:state', state)
  }, 50)
}

let port: number | null = null

function connectClaude(token: string) {
  if (port === null) return
  const r = installHooks(claudeSettingsPath(), token, port)
  notice = r.ok ? null : `Couldn't connect to Claude Code: ${r.reason}`
  emit()
}

/** Listens on the default port, or the next free one if another app has it; hooks then point there. */
async function listen(token: string): Promise<void> {
  let lastError = ''
  for (let p = HOOK_PORT; p < HOOK_PORT + HOOK_PORT_RANGE; p++) {
    try {
      await startServer({ port: p, token, registry, timeoutMs: HOLD_TIMEOUT_MS, showDelayMs: SHOW_DELAY_MS, onEvent, onHold, onRelease })
      port = p
      log(`listening on 127.0.0.1:${p}${p !== HOOK_PORT ? ` (port ${HOOK_PORT} was busy)` : ''}`)
      return
    } catch (e) {
      lastError = (e as Error).message
    }
  }
  notice = `Ports ${HOOK_PORT}-${HOOK_PORT + HOOK_PORT_RANGE - 1} are all busy, so sessions can't report in. (${lastError})`
  emit()
}

function onEvent(ev: HookEvent, tab: string | null, host: SessionHost, appId: string | null) {
  const isNew = !sessions.has(ev.session_id)
  sessions = reduce(sessions, ev, tab, Date.now(), host, appId)
  if (ev.hook_event_name === 'SessionEnd') registry.resolveSession(ev.session_id, { kind: 'defer' })
  const s = sessions.get(ev.session_id)
  if (s && (isNew || ev.hook_event_name === 'SessionStart' || ev.hook_event_name === 'UserPromptSubmit')) {
    const { branch, root } = readBranch(s.cwd || '.')
    sessions.set(s.id, { ...s, branch, repo: root ? basename(root) : s.repo })
    const saved = names.get(s.id)
    if (isNew && saved) sessions = withTitle(sessions, s.id, saved, Date.now())
  }
  emit()
}

function onHold(sessionId: string, view: PendingView) {
  sessions = withPending(sessions, sessionId, view, null, Date.now())
  if (win && !win.isVisible()) win.showInactive()
  emit()
}

function flashFor(view: PendingView, d: Decision): string | null {
  if (view.kind === 'plan') return d.kind === 'allow' ? 'Plan approved ✓' : d.kind === 'deny' ? 'Keeps planning' : null
  if (d.kind === 'allow') return typeof d.always === 'number' ? 'Always allowed ✓' : 'Allowed ✓'
  if (d.kind === 'deny') return 'Denied'
  if (d.kind === 'answer') {
    const first = Object.values(d.answers)[0]
    return first ? `Using “${first}”` : 'Answered ✓'
  }
  return null
}

function onRelease(sessionId: string, view: PendingView, d: Decision) {
  const flash = flashFor(view, d)
  sessions = withPending(sessions, sessionId, null, flash, Date.now())
  emit()
  if (flash)
    setTimeout(() => {
      const s = sessions.get(sessionId)
      if (s && s.flash === flash) {
        sessions.set(sessionId, { ...s, flash: null })
        emit()
      }
    }, FLASH_MS)
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('com.frankdso.agenthuddle')
  // macOS: live in the menu bar only, no Dock icon (the packaged app also sets LSUIElement).
  if (process.platform === 'darwin') app.dock?.hide()
  log(`start v${app.getVersion()} exe=${process.execPath}`)
  const cfg = loadConfig()
  if (app.isPackaged) setStartAtLogin(cfg.autostart)

  win = createWidget()
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      win?.hide()
    }
  })

  await listen(cfg.token)
  connectClaude(cfg.token)

  tray = createTray(win, {
    onReconnect: () => connectClaude(loadConfig().token),
    onQuit: () => app.quit()
  })

  win.webContents.on('did-finish-load', emit)
  // If the widget's page ever crashes or fails to load, reload it instead of leaving an invisible window.
  win.webContents.on('render-process-gone', (_e, details) => {
    log(`renderer gone: ${details.reason}; reloading`)
    setTimeout(() => win?.reload(), 500)
  })
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    log(`load failed: ${code} ${desc}; reloading`)
    setTimeout(() => win?.reload(), 1000)
  })
})

app.on('second-instance', () => {
  if (!win) return
  if (win.webContents.isCrashed()) win.reload()
  win.show()
})

app.on('before-quit', () => {
  quitting = true
  registry.resolveAll({ kind: 'defer' })
  removeHooks(claudeSettingsPath())
})

ipcMain.on('huddle:decide', (_e, pendingId: string, d: Decision) => {
  const sessionId = registry.sessionOf(pendingId)
  registry.resolve(pendingId, d)
  if (d.kind === 'defer' && sessionId) {
    const s = sessions.get(sessionId)
    if (s) void jumpToSession(s)
  }
})
ipcMain.on('huddle:jump', (_e, sessionId: string) => {
  const s = sessions.get(sessionId)
  if (s) void jumpToSession(s)
})
ipcMain.on('huddle:dismiss', (_e, sessionId: string) => {
  registry.resolveSession(sessionId, { kind: 'defer' })
  sessions.delete(sessionId)
  emit()
})
ipcMain.on('huddle:rename', (_e, sessionId: string, title: string) => {
  sessions = withTitle(sessions, sessionId, String(title ?? ''), Date.now())
  names.set(sessionId, sessions.get(sessionId)?.customTitle ?? null)
  emit()
})
ipcMain.on('huddle:height', (_e, px: number) => win && fitHeight(win, px))
ipcMain.on('huddle:hide', () => win?.hide())

void tray
