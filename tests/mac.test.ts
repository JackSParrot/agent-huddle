import { describe, it, expect } from 'vitest'
import { macAppFor } from '../src/main/mac'

describe('macAppFor', () => {
  it('opens the Claude desktop app for its sessions', () => {
    expect(macAppFor({ host: 'desktop', app: 'com.apple.Terminal' })).toBe('com.anthropic.claudefordesktop')
  })

  it('uses the bundle id the shell reported', () => {
    expect(macAppFor({ host: 'terminal', app: 'com.googlecode.iterm2' })).toBe('com.googlecode.iterm2')
    expect(macAppFor({ host: 'vscode', app: 'com.todesktop.230313mzl4w4u92' })).toBe('com.todesktop.230313mzl4w4u92')
  })

  it('maps TERM_PROGRAM when there is no bundle id', () => {
    expect(macAppFor({ host: 'terminal', app: 'Apple_Terminal' })).toBe('com.apple.Terminal')
    expect(macAppFor({ host: 'terminal', app: 'iTerm.app' })).toBe('com.googlecode.iterm2')
    expect(macAppFor({ host: 'vscode', app: 'vscode' })).toBe('com.microsoft.VSCode')
  })

  it('falls back by host', () => {
    expect(macAppFor({ host: 'vscode', app: null })).toBe('com.microsoft.VSCode')
    expect(macAppFor({ host: 'terminal', app: 'something odd' })).toBe('com.apple.Terminal')
  })
})
