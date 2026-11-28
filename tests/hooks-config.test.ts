import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeHuddleHooks, installHooks, removeHooks, HUDDLE_EVENTS } from '../src/main/hooks-config'
import { HOOK_PREFIX } from '../src/shared/types'

const TOKEN = 'tok123'

describe('mergeHuddleHooks', () => {
  it('adds one http hook per event to empty settings', () => {
    const out: any = mergeHuddleHooks({}, { token: TOKEN })
    for (const ev of HUDDLE_EVENTS) {
      const groups = out.hooks[ev]
      expect(groups).toHaveLength(1)
      const h = groups[0].hooks[0]
      expect(h).toEqual({
        type: 'http',
        url: `${HOOK_PREFIX}${ev}`,
        timeout: 600,
        headers: {
          'X-Huddle-Token': TOKEN,
          'X-Huddle-Tab': '$HUDDLE_TAB',
          'X-Huddle-Entry': '$CLAUDE_CODE_ENTRYPOINT',
          'X-Huddle-Term': '$TERM_PROGRAM',
          'X-Huddle-Bundle': '$__CFBundleIdentifier'
        },
        allowedEnvVars: ['HUDDLE_TAB', 'CLAUDE_CODE_ENTRYPOINT', 'TERM_PROGRAM', '__CFBundleIdentifier']
      })
    }
    expect(out.hooks.PreToolUse[0].matcher).toBe('*')
    expect(out.hooks.PermissionRequest[0].matcher).toBe('*')
    expect(out.hooks.Stop[0].matcher).toBeUndefined()
  })

  it("preserves the user's own hooks and other keys", () => {
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }
    const out: any = mergeHuddleHooks(
      { env: { A: '1' }, model: 'opus', hooks: { PreToolUse: [mine] } },
      { token: TOKEN }
    )
    expect(out.env).toEqual({ A: '1' })
    expect(out.model).toBe('opus')
    expect(out.hooks.PreToolUse[0]).toEqual(mine)
    expect(out.hooks.PreToolUse).toHaveLength(2)
  })

  it('is idempotent and replaces an old token', () => {
    const once = mergeHuddleHooks({}, { token: 'old' })
    const twice: any = mergeHuddleHooks(once, { token: TOKEN })
    expect(twice).toEqual(mergeHuddleHooks({}, { token: TOKEN }))
    expect(twice.hooks.Stop).toHaveLength(1)
  })

  it('removes a group only if all its hooks are ours, keeping mixed groups minus our hook', () => {
    const mixed = {
      hooks: [
        { type: 'command', command: 'echo keep' },
        { type: 'http', url: `${HOOK_PREFIX}Stop` }
      ]
    }
    const out: any = mergeHuddleHooks({ hooks: { Stop: [mixed] } }, { token: TOKEN })
    expect(out.hooks.Stop[0].hooks).toEqual([{ type: 'command', command: 'echo keep' }])
    expect(out.hooks.Stop).toHaveLength(2)
  })
})

describe('installHooks', () => {
  let dir: string
  let path: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'huddle-'))
    path = join(dir, 'settings.json')
  })

  it('creates settings.json when missing', () => {
    expect(installHooks(path, TOKEN)).toEqual({ ok: true })
    const s = JSON.parse(readFileSync(path, 'utf8'))
    expect(s.hooks.Stop).toHaveLength(1)
  })

  it('backs up the original exactly once', () => {
    writeFileSync(path, JSON.stringify({ model: 'opus' }))
    installHooks(path, TOKEN)
    const backup = path + '.huddle-backup'
    expect(JSON.parse(readFileSync(backup, 'utf8'))).toEqual({ model: 'opus' })
    installHooks(path, 'other')
    expect(JSON.parse(readFileSync(backup, 'utf8'))).toEqual({ model: 'opus' })
  })

  it('treats an empty file as {}', () => {
    writeFileSync(path, '   ')
    expect(installHooks(path, TOKEN).ok).toBe(true)
  })

  it('leaves an unparseable file untouched', () => {
    writeFileSync(path, '{ // comment\n "a": 1 }')
    const r = installHooks(path, TOKEN)
    expect(r.ok).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('{ // comment\n "a": 1 }')
    expect(existsSync(path + '.huddle-backup')).toBe(false)
  })
})

describe('removeHooks', () => {
  it('removes only our hooks and drops empty event lists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'huddle-'))
    const path = join(dir, 'settings.json')
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }
    writeFileSync(path, JSON.stringify({ model: 'opus', hooks: { PreToolUse: [mine] } }))
    installHooks(path, TOKEN)
    expect(removeHooks(path).ok).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ model: 'opus', hooks: { PreToolUse: [mine] } })
  })

  it('removes the hooks key entirely when nothing else is left', () => {
    const dir = mkdtempSync(join(tmpdir(), 'huddle-'))
    const path = join(dir, 'settings.json')
    installHooks(path, TOKEN)
    removeHooks(path)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({})
  })

  it('is a no-op when the file is missing or unparseable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'huddle-'))
    expect(removeHooks(join(dir, 'nope.json')).ok).toBe(true)
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{oops')
    expect(removeHooks(bad).ok).toBe(false)
    expect(readFileSync(bad, 'utf8')).toBe('{oops')
  })
})

describe('fallback port', () => {
  it('points hooks at the given port and replaces ours from any earlier port', () => {
    const on47322: any = mergeHuddleHooks({}, { token: TOKEN, port: 47322 })
    expect(on47322.hooks.Stop[0].hooks[0].url).toBe('http://127.0.0.1:47322/hook/Stop')
    const back: any = mergeHuddleHooks(on47322, { token: TOKEN })
    expect(back).toEqual(mergeHuddleHooks({}, { token: TOKEN }))
    expect(mergeHuddleHooks(on47322, null)).toEqual({})
  })

  it("leaves another app's local http hooks alone", () => {
    const other = { hooks: [{ type: 'http', url: 'http://127.0.0.1:9000/hook/Stop' }] }
    const out: any = mergeHuddleHooks({ hooks: { Stop: [other] } }, null)
    expect(out.hooks.Stop).toEqual([other])
  })
})
