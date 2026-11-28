import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { HOOK_PREFIX, HOOK_PORT, hookPrefix } from '../shared/types'

export const HUDDLE_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'TaskCreated',
  'TaskCompleted',
  'Stop',
  'Notification'
] as const

const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'])

type HookEntry = { type?: string; url?: string; [k: string]: unknown }
type HookGroup = { matcher?: string; hooks?: HookEntry[]; [k: string]: unknown }

type Headers = Record<string, unknown>
const LOCAL_HOOK = /^http:\/\/127\.0\.0\.1:\d+\/hook\/[A-Za-z]+$/
/** Ours: on the default port, or on any local port when it carries our token header (fallback port). */
const isOurs = (h: HookEntry) =>
  typeof h?.url === 'string' &&
  (h.url.startsWith(HOOK_PREFIX) || (LOCAL_HOOK.test(h.url) && !!(h.headers as Headers | undefined)?.['X-Huddle-Token']))

/** Returns a copy of `settings` with exactly one Agent Huddle hook per event and every other hook untouched. */
export function mergeHuddleHooks(settings: object, opts: { token: string; port?: number } | null): object {
  const out: any = structuredClone(settings ?? {})
  const hooks: Record<string, HookGroup[]> = out.hooks && typeof out.hooks === 'object' ? out.hooks : {}

  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue
    const cleaned: HookGroup[] = []
    for (const g of groups) {
      const list = Array.isArray(g?.hooks) ? g.hooks : []
      const kept = list.filter((h) => !isOurs(h))
      if (kept.length === list.length) cleaned.push(g)
      else if (kept.length > 0) cleaned.push({ ...g, hooks: kept })
    }
    if (cleaned.length) hooks[event] = cleaned
    else delete hooks[event]
  }

  for (const event of opts ? HUDDLE_EVENTS : []) {
    const group: HookGroup = {
      ...(TOOL_EVENTS.has(event) ? { matcher: '*' } : {}),
      hooks: [
        {
          type: 'http',
          url: `${hookPrefix(opts!.port ?? HOOK_PORT)}${event}`,
          timeout: 600,
          headers: {
            'X-Huddle-Token': opts!.token,
            'X-Huddle-Tab': '$HUDDLE_TAB',
            // Tell the widget where the session runs (VS Code, the Claude desktop app or a terminal) so jump can find it.
            'X-Huddle-Entry': '$CLAUDE_CODE_ENTRYPOINT',
            'X-Huddle-Term': '$TERM_PROGRAM',
            // macOS: the bundle id of the app the shell runs in (Terminal, iTerm, VS Code…), so jump can open it.
            'X-Huddle-Bundle': '$__CFBundleIdentifier'
          },
          allowedEnvVars: ['HUDDLE_TAB', 'CLAUDE_CODE_ENTRYPOINT', 'TERM_PROGRAM', '__CFBundleIdentifier']
        }
      ]
    }
    hooks[event] = [...(hooks[event] ?? []), group]
  }

  if (Object.keys(hooks).length) out.hooks = hooks
  else delete out.hooks
  return out
}

/** Merges our hooks into Claude Code's settings file. Never overwrites a file it can't parse. */
export function installHooks(settingsPath: string, token: string, port = HOOK_PORT): { ok: boolean; reason?: string } {
  let current: object = {}
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, 'utf8')
    if (raw.trim()) {
      try {
        current = JSON.parse(raw)
      } catch (e) {
        return { ok: false, reason: `Could not parse ${settingsPath}: ${(e as Error).message}` }
      }
    }
    const backup = settingsPath + '.huddle-backup'
    if (!existsSync(backup)) copyFileSync(settingsPath, backup)
  } else {
    mkdirSync(dirname(settingsPath), { recursive: true })
  }
  const merged = mergeHuddleHooks(current, { token, port })
  writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + '\n')
  return { ok: true }
}

/** Takes our hooks back out (on quit), leaving everything else as it was. */
export function removeHooks(settingsPath: string): { ok: boolean; reason?: string } {
  if (!existsSync(settingsPath)) return { ok: true }
  const raw = readFileSync(settingsPath, 'utf8')
  if (!raw.trim()) return { ok: true }
  let current: object
  try {
    current = JSON.parse(raw)
  } catch (e) {
    return { ok: false, reason: (e as Error).message }
  }
  writeFileSync(settingsPath, JSON.stringify(mergeHuddleHooks(current, null), null, 2) + '\n')
  return { ok: true }
}
