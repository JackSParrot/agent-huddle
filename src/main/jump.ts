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
    const bundle = macAppFor(s)
    return run('open', ['-b', bundle], `${id} bundle=${bundle}`)
  }
  if (process.platform !== 'win32') return Promise.resolve('unsupported')
  const candidates = matchCandidates(s, readTitles(s.transcriptPath))
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath(), '-Match', candidates.join('|'), '-App', s.host ?? 'terminal']
  return run('powershell.exe', args, `${id} candidates=${JSON.stringify(candidates)}`)
}
