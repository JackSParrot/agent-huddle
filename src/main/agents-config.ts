import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Hooks for agents that can only run commands (Codex, Antigravity). Each one runs the same bridge,
 * `~/.agent-huddle/huddle-hook(.cmd|.sh) <agent> <Event>`, which forwards the event to the widget.
 * The hook definition never changes between launches (Codex trusts hooks by the hash of their definition),
 * only the wrapper script it points at does.
 */

export const WRAPPER_MARK = 'huddle-hook'

export const CODEX_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop'] as const
export const ANTIGRAVITY_EVENTS = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'] as const
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PermissionRequest'])
/** Antigravity's top-level key for our entry (it maps hook names to event configs). */
export const ANTIGRAVITY_KEY = 'agent-huddle'

export const codexDir = () => process.env.CODEX_HOME || join(homedir(), '.codex')
export const codexHooksPath = () => join(codexDir(), 'hooks.json')
export const geminiDir = () => join(homedir(), '.gemini')
export const antigravityHooksPath = () => join(geminiDir(), 'config', 'hooks.json')

/**
 * The command line a hook runs. We don't know which shell each agent uses (cmd, PowerShell, sh, or none), so the
 * path uses forward slashes (fine for all of them, while bash would eat backslashes) and is quoted only when it
 * has a space (a quoted path is a plain string to PowerShell, not a command).
 */
export function hookCommand(wrapper: string, agent: string, event: string): string {
  const p = wrapper.replace(/\\/g, '/')
  return `${/\s/.test(p) ? `"${p}"` : p} ${agent} ${event}`
}

const isOursHandler = (h: any) => typeof h?.command === 'string' && h.command.includes(WRAPPER_MARK)

/** Codex hooks.json: `{ hooks: { Event: [{ matcher?, hooks: [handler] }] } }`. Keeps everyone else's hooks. */
export function mergeCodexHooks(doc: object, wrapper: string | null): object {
  const out: any = structuredClone(doc ?? {})
  const hooks: Record<string, any[]> = out.hooks && typeof out.hooks === 'object' ? out.hooks : {}
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue
    const cleaned: any[] = []
    for (const g of groups) {
      const list = Array.isArray(g?.hooks) ? g.hooks : []
      const kept = list.filter((h: any) => !isOursHandler(h))
      if (kept.length === list.length) cleaned.push(g)
      else if (kept.length > 0) cleaned.push({ ...g, hooks: kept })
    }
    if (cleaned.length) hooks[event] = cleaned
    else delete hooks[event]
  }
  for (const event of wrapper ? CODEX_EVENTS : []) {
    const handler = {
      type: 'command',
      command: hookCommand(wrapper!, 'codex', event),
      // Permission prompts wait for your click; SessionEnd hooks may take at most 3 s.
      timeout: event === 'PermissionRequest' ? 600 : event === 'SessionEnd' ? 3 : 5
    }
    hooks[event] = [...(hooks[event] ?? []), { ...(TOOL_EVENTS.has(event) ? { matcher: '*' } : {}), hooks: [handler] }]
  }
  if (Object.keys(hooks).length) out.hooks = hooks
  else delete out.hooks
  return out
}

/** Antigravity hooks.json: `{ "<name>": { Event: [...] } }`. We own the `agent-huddle` entry only. */
export function mergeAntigravityHooks(doc: object, wrapper: string | null): object {
  const out: any = structuredClone(doc ?? {})
  delete out[ANTIGRAVITY_KEY]
  if (!wrapper) return out
  const entry: Record<string, unknown> = {}
  for (const event of ANTIGRAVITY_EVENTS) {
    const handler = { type: 'command', command: hookCommand(wrapper, 'antigravity', event), timeout: 5 }
    // Tool events take matcher groups; the others take a list of handlers directly.
    entry[event] = TOOL_EVENTS.has(event) ? [{ matcher: '.*', hooks: [handler] }] : [handler]
  }
  out[ANTIGRAVITY_KEY] = entry
  return out
}

function readJson(path: string): { ok: true; doc: object } | { ok: false; reason: string } {
  if (!existsSync(path)) return { ok: true, doc: {} }
  const raw = readFileSync(path, 'utf8')
  if (!raw.trim()) return { ok: true, doc: {} }
  try {
    const doc = JSON.parse(raw)
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? { ok: true, doc } : { ok: false, reason: `${path} isn't a JSON object` }
  } catch (e) {
    return { ok: false, reason: `Could not parse ${path}: ${(e as Error).message}` }
  }
}

/** Rewrites one agent's hooks file with ours added (wrapper) or removed (null). Never overwrites a file it can't parse. */
function apply(path: string, merge: (doc: object, wrapper: string | null) => object, wrapper: string | null) {
  const r = readJson(path)
  if (!r.ok) return { ok: false, reason: r.reason }
  if (!wrapper && !existsSync(path)) return { ok: true }
  if (wrapper && existsSync(path)) {
    const backup = path + '.huddle-backup'
    if (!existsSync(backup)) copyFileSync(path, backup)
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(merge(r.doc, wrapper), null, 2) + '\n')
  return { ok: true }
}

export interface AgentHooksResult {
  agent: 'codex' | 'antigravity'
  ok: boolean
  reason?: string
}

/** Connects (wrapper) or disconnects (null) every command-hook agent that's installed on this machine. */
export function setAgentHooks(wrapper: string | null): AgentHooksResult[] {
  const out: AgentHooksResult[] = []
  if (existsSync(codexDir())) out.push({ agent: 'codex', ...apply(codexHooksPath(), mergeCodexHooks, wrapper) })
  if (existsSync(geminiDir())) out.push({ agent: 'antigravity', ...apply(antigravityHooksPath(), mergeAntigravityHooks, wrapper) })
  return out
}

/**
 * Writes `server.json` (where the widget listens) and the wrapper that runs the bridge with the widget's own exe
 * as Node, so no separate Node install is needed. Returns the wrapper's path.
 */
export function writeBridge(opts: { dir: string; port: number; token: string; exe: string; script: string; platform: NodeJS.Platform }): string {
  mkdirSync(opts.dir, { recursive: true })
  writeFileSync(join(opts.dir, 'server.json'), JSON.stringify({ port: opts.port, token: opts.token, pid: process.pid }), { mode: 0o600 })
  if (opts.platform === 'win32') {
    const wrapper = join(opts.dir, `${WRAPPER_MARK}.cmd`)
    writeFileSync(wrapper, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${opts.exe}" "${opts.script}" %*\r\n`)
    return wrapper
  }
  const wrapper = join(opts.dir, `${WRAPPER_MARK}.sh`)
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  writeFileSync(wrapper, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${q(opts.exe)} ${q(opts.script)} "$@"\n`)
  chmodSync(wrapper, 0o755)
  return wrapper
}
