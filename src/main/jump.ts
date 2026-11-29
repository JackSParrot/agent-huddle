import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app } from 'electron'
import type { Session } from '../shared/types'
import { log } from './log'
import { macAppFor } from './mac'
import { matchCandidates } from './match'
import { readTitles } from './transcript'

const scriptPath = () =>
  app.isPackaged
    ? join(process.resourcesPath, 'focus-tab.ps1')
    : join(app.getAppPath(), 'resources', 'focus-tab.ps1')

function run(file: string, args: string[], label: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 10000 }, (err, stdout, stderr) => {
      const out = String(stdout).trim()
      const errText = String(stderr).trim()
      log(`jump ${label} -> ${out || '(no output)'}${err ? ` err=${err.message}` : ''}${errText ? ` stderr=${errText}` : ''}`)
      resolve(err ? 'error' : out || 'ok')
    })
  })
}

/** Brings the session's tab or window forward: Windows Terminal / VS Code / Claude app on Windows, its app on macOS. */
export function jumpToSession(s: Session): Promise<string> {
  const id = s.id.slice(0, 8)
  if (process.platform === 'darwin') {
    // Same as the native Mac widget: activate the app the session runs in.
    const named = macAppName(s)
    if (named) return run('open', ['-a', named], `${id} app=${named}`)
    const bundle = macAppFor(s)
    return run('open', ['-b', bundle], `${id} bundle=${bundle}`)
  }
  if (process.platform !== 'win32') return Promise.resolve('unsupported')
  const candidates = matchCandidates(s, readTitles(s.transcriptPath))
  const { mode, processes } = windowsTarget(s)
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath(), '-Match', candidates.join('|'), '-App', mode]
  if (processes) args.push('-Processes', processes.join(','))
  return run('powershell.exe', args, `${id} ${mode} candidates=${JSON.stringify(candidates)}`)
}

/** Apps opened by name on macOS: the agents' own desktop apps (their bundle ids aren't needed). */
function macAppName(s: Session): string | null {
  if (s.agent === 'antigravity') return 'Antigravity'
  if (s.agent === 'codex' && s.host === 'desktop') return 'Codex'
  return null
}

/** What focus-tab.ps1 should look for on Windows. */
export function windowsTarget(s: Pick<Session, 'agent' | 'host'>): { mode: 'terminal' | 'vscode' | 'desktop'; processes?: string[] } {
  if (s.agent === 'antigravity') return { mode: 'vscode', processes: ['Antigravity'] }
  if (s.host === 'desktop') return { mode: 'desktop', processes: [s.agent === 'codex' ? 'Codex' : 'Claude'] }
  if (s.host === 'vscode') return { mode: 'vscode' }
  return { mode: 'terminal' }
}
