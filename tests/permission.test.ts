import { describe, it, expect } from 'vitest'
import { diffOf, suggestionLabel, usableSuggestions } from '../src/main/permission'

describe('usableSuggestions', () => {
  it('keeps allow-side updates only', () => {
    const allow = { type: 'addRules', behavior: 'allow', rules: [] }
    const deny = { type: 'addRules', behavior: 'deny', rules: [] }
    const mode = { type: 'setMode', mode: 'acceptEdits' }
    expect(usableSuggestions([allow, deny, mode, null, 'x'])).toEqual([allow, mode])
    expect(usableSuggestions(undefined)).toEqual([])
  })
})

describe('suggestionLabel', () => {
  it('describes each kind of suggestion', () => {
    expect(suggestionLabel({ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] })).toBe(
      'Always · Bash(npm test:*)'
    )
    expect(suggestionLabel({ type: 'addRules', rules: [{ toolName: 'WebFetch' }], destination: 'session' })).toBe(
      'Always · WebFetch (this session)'
    )
    expect(suggestionLabel({ type: 'addDirectories', directories: [String.raw`C:\code\app\src`] }, String.raw`C:\code\app`)).toBe(
      'Always · allow folder src'
    )
    expect(suggestionLabel({ type: 'setMode', mode: 'acceptEdits' })).toBe('Yes + auto-accept edits')
    expect(suggestionLabel({ type: 'whatever' })).toBe('Always allow')
  })

  it('clips long labels', () => {
    const label = suggestionLabel({ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'x'.repeat(200) }] })
    expect(label.length).toBeLessThanOrEqual(70)
    expect(label.endsWith('…')).toBe(true)
  })
})

describe('diffOf', () => {
  it('shows an edit as removed and added lines', () => {
    expect(diffOf('Edit', { old_string: 'a\r\nb', new_string: 'c' })).toEqual([
      { kind: 'del', text: 'a' },
      { kind: 'del', text: 'b' },
      { kind: 'add', text: 'c' }
    ])
  })

  it('separates the edits of a MultiEdit and caps them', () => {
    const edits = Array.from({ length: 6 }, (_, i) => ({ old_string: `o${i}`, new_string: `n${i}` }))
    const d = diffOf('MultiEdit', { edits })!
    expect(d.filter((l) => l.kind === 'sep')).toHaveLength(3)
    expect(d.at(-1)).toEqual({ kind: 'more', text: '… 2 more edits' })
  })

  it('shows a new file as added lines, truncated', () => {
    const d = diffOf('Write', { content: Array.from({ length: 50 }, (_, i) => `l${i}`).join('\n') })!
    expect(d.filter((l) => l.kind === 'add')).toHaveLength(40)
    expect(d.at(-1)).toEqual({ kind: 'more', text: '… 10 more lines' })
  })

  it('returns null for other tools', () => {
    expect(diffOf('Bash', { command: 'ls' })).toBeNull()
  })
})
