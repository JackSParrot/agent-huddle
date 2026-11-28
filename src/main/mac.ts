import type { Session } from '../shared/types'

export const CLAUDE_DESKTOP = 'com.anthropic.claudefordesktop'
export const VSCODE = 'com.microsoft.VSCode'
export const TERMINAL = 'com.apple.Terminal'

/** TERM_PROGRAM values to bundle ids, for when the bundle id itself didn't come through. */
const BY_TERM_PROGRAM: Record<string, string> = {
  apple_terminal: TERMINAL,
  'iterm.app': 'com.googlecode.iterm2',
  vscode: VSCODE,
  warpterminal: 'dev.warp.Warp-Stable',
  ghostty: 'com.mitchellh.ghostty',
  wezterm: 'com.github.wez.wezterm',
  tabby: 'org.tabby'
}

const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/

/** The bundle id `open -b` should bring forward for a session on macOS. */
export function macAppFor(s: Pick<Session, 'host' | 'app'>): string {
  if (s.host === 'desktop') return CLAUDE_DESKTOP
  const app = s.app?.trim() ?? ''
  if (app && BY_TERM_PROGRAM[app.toLowerCase()]) return BY_TERM_PROGRAM[app.toLowerCase()]
  if (BUNDLE_ID.test(app)) return app
  return s.host === 'vscode' ? VSCODE : TERMINAL
}
