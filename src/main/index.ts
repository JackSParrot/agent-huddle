import { app, ipcMain, type BrowserWindow, type Tray } from 'electron'
import { basename, join } from 'node:path'
import type { AgentKind, Decision, HookEvent, HuddleState, PendingView, Session, SessionHost } from '../shared/types'
import { HOOK_PORT, HOOK_PORT_RANGE } from '../shared/types'
import { claudeSettingsPath, configDir, loadConfig, newToken, saveConfig } from './config'
import { NameStore } from './names'
import { readBranch } from './git'
import { installHooks, removeHooks } from './hooks-config'
import { setAgentHooks, writeBridge } from './agents-config'
import { jumpToSession } from './jump'
import { log } from './log'
import { PendingRegistry } from './pending'
import { startServer } from './server'
import { reduce, withPending, withTitle } from './store'
import { createTray, setStartAtLogin } from './tray'
import { createWidget, fitHeight } from './window'
import { PhoneAccess } from './phone'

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

function currentState(): HuddleState {
  return {
    sessions: [...sessions.values()].sort((a, b) => a.startedAt - b.startedAt),
    notice: [notice, phoneNotice].filter(Boolean).join(' · ') || null
  }
}

let phoneNotice: string | null = null

function decide(pendingId: string, d: Decision) {
  const sessionId = registry.sessionOf(pendingId)
  registry.resolve(pendingId, d)
  if (d.kind === 'defer' && sessionId) {
    const s = sessions.get(sessionId)
    if (s) void jumpToSession(s)
  }
}
function jump(sessionId: string) {
  const s = sessions.get(sessionId)
  if (s) void jumpToSession(s)
}
function dismiss(sessionId: string) {
  registry.resolveSession(sessionId, { kind: 'defer' })
  sessions.delete(sessionId)
  emit()
}
function rename(sessionId: string, title: string) {
  sessions = withTitle(sessions, sessionId, String(title ?? ''), Date.now())
  names.set(sessionId, sessions.get(sessionId)?.customTitle ?? null)
  emit()
}

const phone = new PhoneAccess({
  rendererDir: join(__dirname, '../renderer'),
  getState: currentState,
  onDecide: decide,
  onJump: jump,
  onDismiss: dismiss,
  onRename: rename
})

/** Turns phone access on or off and remembers it; turning it on shows the QR. */
async function setPhone(on: boolean, showQr = on) {
  const cfg = loadConfig()
  saveConfig({ ...cfg, phone: on })
  phoneNotice = on ? await phone.start(cfg.phonePort, cfg.phoneToken) : (await phone.stop(), null)
  emit()
  if (on && showQr && phone.running) await phone.showQr()
}

/** New pairing token: every phone paired so far loses access and has to scan again. */
async function resetPhonePairing() {
  const cfg = { ...loadConfig(), phoneToken: newToken() }
  saveConfig(cfg)
  log('phone pairing reset')
  if (phone.running) await setPhone(true)
}

let emitTimer: NodeJS.Timeout | null = null
function emit() {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    const state = currentState()
    win?.webContents.send('huddle:state', state)
    phone.broadcast(state)
  }, 50)
}

let port: number | null = null

const bridgeScript = () =>
  app.isPackaged ? join(process.resourcesPath, 'hook.js') : join(app.getAppPath(), 'resources', 'hook.js')

/** Hooks Claude Code (http hooks) and, through the bridge script, Codex and Antigravity if they're installed. */
function connectClaude(token: string) {
  if (port === null) return
  const problems: string[] = []
  const r = installHooks(claudeSettingsPath(), token, port)
  if (!r.ok) problems.push(`Couldn't connect to Claude Code: ${r.reason}`)
  try {
    const wrapper = writeBridge({ dir: configDir(), port, token, exe: process.execPath, script: bridgeScript(), platform: process.platform })
    for (const a of setAgentHooks(wrapper)) {
      log(`hooks ${a.agent}: ${a.ok ? 'connected' : a.reason}`)
      if (!a.ok) problems.push(`Couldn't connect to ${a.agent === 'codex' ? 'Codex' : 'Antigravity'}: ${a.reason}`)
    }
  } catch (e) {
    problems.push(`Couldn't set up the Codex/Antigravity bridge: ${(e as Error).message}`)
  }
  notice = problems.length ? problems.join(' · ') : null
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

function onEvent(ev: HookEvent, tab: string | null, host: SessionHost, appId: string | null, agent: AgentKind) {
  const isNew = !sessions.has(ev.session_id)
  sessions = reduce(sessions, ev, tab, Date.now(), host, appId, agent)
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

  if (cfg.phone) await setPhone(true, false)

  tray = createTray(win, {
    onReconnect: () => connectClaude(loadConfig().token),
    phone: {
      isOn: () => phone.running,
      setOn: (on) => void setPhone(on),
      showQr: () => void phone.showQr(),
      reset: () => void resetPhonePairing()
    },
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
  setAgentHooks(null)
  void phone.stop()
})

ipcMain.on('huddle:decide', (_e, pendingId: string, d: Decision) => decide(pendingId, d))
ipcMain.on('huddle:jump', (_e, sessionId: string) => jump(sessionId))
ipcMain.on('huddle:dismiss', (_e, sessionId: string) => dismiss(sessionId))
ipcMain.on('huddle:rename', (_e, sessionId: string, title: string) => rename(sessionId, title))
ipcMain.on('huddle:height', (_e, px: number) => win && fitHeight(win, px))
ipcMain.on('huddle:hide', () => win?.hide())

void tray
