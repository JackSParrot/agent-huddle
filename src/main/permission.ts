import type { DiffLine } from '../shared/types'

/** One of Claude Code's `permission_suggestions` ("Yes, and don't ask again" options). */
export type Suggestion = Record<string, any>

const LABEL_MAX = 70
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s)

/** Only allow-side updates can be sent back from a hook, so deny/ask rules are dropped. */
export function usableSuggestions(raw: unknown): Suggestion[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (s): s is Suggestion =>
      !!s && typeof s === 'object' && (s.type !== 'addRules' || (s.behavior ?? 'allow') === 'allow')
  )
}

/** Shows a path relative to the session folder when it's inside it. */
function rel(p: string, cwd: string): string {
  let out = p
  const norm = (x: string) => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (cwd && norm(out).startsWith(norm(cwd) + '/')) out = out.slice(cwd.replace(/[\\/]+$/, '').length + 1)
  while (out.startsWith('//')) out = out.slice(1)
  return out
}

/** Button text for one suggestion, e.g. "Always · Bash(npm test:*)". */
export function suggestionLabel(s: Suggestion, cwd = ''): string {
  let text: string
  switch (s.type) {
    case 'addRules':
    case 'replaceRules': {
      const rules = (Array.isArray(s.rules) ? s.rules : []).map((r: any) => {
        const tool = typeof r?.toolName === 'string' ? r.toolName : 'tool'
        const c = typeof r?.ruleContent === 'string' ? r.ruleContent : ''
        return c ? `${tool}(${rel(c, cwd)})` : tool
      })
      text = 'Always · ' + (rules.length ? rules.join(', ') : 'allow')
      break
    }
    case 'addDirectories': {
      const dirs = (Array.isArray(s.directories) ? s.directories : []).map((d: unknown) => rel(String(d), cwd))
      text = 'Always · allow folder ' + dirs.join(', ')
      break
    }
    case 'setMode':
      text =
        'Yes + ' +
        (s.mode === 'acceptEdits' ? 'auto-accept edits' : s.mode === 'auto' ? 'auto mode' : `${String(s.mode)} mode`)
      break
    default:
      text = 'Always allow'
  }
  if (s.destination === 'session') text += ' (this session)'
  return clip(text, LABEL_MAX)
}

const MAX_LINES = 40

function lines(text: unknown, kind: DiffLine['kind'], max: number): DiffLine[] {
  const all = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = all.slice(0, max).map((t) => ({ kind, text: t }))
  if (all.length > max) out.push({ kind: 'more', text: `… ${all.length - max} more lines` })
  return out
}

/** Files a Codex apply_patch touches (`*** Update File: path`, `*** Add File:`, `*** Delete File:`). */
export function patchFiles(patch: string): string[] {
  const out: string[] = []
  for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) out.push(m[1].trim())
  return out
}

/** A Codex patch as diff lines: its own +/- lines, with a separator between files. */
function patchDiff(patch: string): DiffLine[] {
  const out: DiffLine[] = []
  let shown = 0
  let more = 0
  for (const line of patch.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\*\*\* (Update|Add|Delete) File:/.test(line)) {
      if (out.length) out.push({ kind: 'sep', text: '' })
      continue
    }
    const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : null
    if (!kind) continue
    if (shown >= MAX_LINES) {
      more++
      continue
    }
    out.push({ kind, text: line.slice(1) })
    shown++
  }
  if (more) out.push({ kind: 'more', text: `… ${more} more lines` })
  return out
}

/** Red/green preview of what an Edit / MultiEdit / Write / apply_patch would change, or null for other tools. */
export function diffOf(toolName: string, input: any): DiffLine[] | null {
  if (!input || typeof input !== 'object') return null
  if (toolName === 'apply_patch') {
    const patch = typeof input.command === 'string' ? input.command : typeof input.patch === 'string' ? input.patch : ''
    return patch ? patchDiff(patch) : null
  }
  if (toolName === 'Edit') {
    return [...lines(input.old_string, 'del', MAX_LINES / 2), ...lines(input.new_string, 'add', MAX_LINES / 2)]
  }
  if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
    const shown = input.edits.slice(0, 4)
    const out: DiffLine[] = []
    shown.forEach((e: any, i: number) => {
      if (i > 0) out.push({ kind: 'sep', text: '' })
      out.push(...lines(e?.old_string, 'del', 10), ...lines(e?.new_string, 'add', 10))
    })
    if (input.edits.length > shown.length) out.push({ kind: 'more', text: `… ${input.edits.length - shown.length} more edits` })
    return out
  }
  if (toolName === 'Write') return lines(input.content, 'add', MAX_LINES)
  return null
}
