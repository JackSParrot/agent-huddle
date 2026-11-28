import { randomUUID } from 'node:crypto'
import type { Decision, PendingView } from '../shared/types'

/** Identifies the tool call a held request is about, so it can be settled once that tool runs anyway. */
export interface ToolRef {
  useId?: string
  key: string
}

interface Entry {
  sessionId: string
  view: PendingView
  tool?: ToolRef
  settle: (d: Decision) => void
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`)
      .join(',')}}`
  return JSON.stringify(v ?? null)
}

/** Same tool + same input → same key (how a held request is matched to the tool's own PostToolUse). */
export function toolKey(name: string, input: unknown): string {
  return `${name}|${stable(input ?? {})}`
}

/** Requests Claude Code is waiting on (permissions, questions), each resolved exactly once. */
export class PendingRegistry {
  private entries = new Map<string, Entry>()

  hold(
    sessionId: string,
    view: Omit<PendingView, 'id'>,
    timeoutMs: number,
    tool?: ToolRef
  ): { id: string; view: PendingView; promise: Promise<Decision> } {
    const id = randomUUID()
    const full: PendingView = { ...view, id }
    let timer: NodeJS.Timeout
    const promise = new Promise<Decision>((resolve) => {
      const settle = (d: Decision) => {
        clearTimeout(timer)
        this.entries.delete(id)
        resolve(d)
      }
      this.entries.set(id, { sessionId, view: full, tool, settle })
      timer = setTimeout(() => settle({ kind: 'defer' }), timeoutMs)
    })
    return { id, view: full, promise }
  }

  resolve(id: string, d: Decision): boolean {
    const e = this.entries.get(id)
    if (!e) return false
    e.settle(d)
    return true
  }

  resolveSession(sessionId: string, d: Decision): void {
    for (const e of [...this.entries.values()]) if (e.sessionId === sessionId) e.settle(d)
  }

  /**
   * The tool ran (or failed) without us: it was decided somewhere else (auto mode, the desktop app, the terminal),
   * so its held request is stale. Matches by tool_use_id when both sides have one, else by tool + input.
   */
  resolveTool(sessionId: string, tool: ToolRef, d: Decision): number {
    let n = 0
    for (const e of [...this.entries.values()]) {
      if (e.sessionId !== sessionId || !e.tool) continue
      const same = e.tool.useId && tool.useId ? e.tool.useId === tool.useId : e.tool.key === tool.key
      if (same) {
        e.settle(d)
        n++
      }
    }
    return n
  }

  resolveAll(d: Decision): void {
    for (const e of [...this.entries.values()]) e.settle(d)
  }

  sessionOf(id: string): string | undefined {
    return this.entries.get(id)?.sessionId
  }
}

/** Translates a widget decision into the JSON body Claude Code expects from the hook. */
export function toHookResponse(
  event: 'PermissionRequest' | 'PreToolUse',
  d: Decision,
  toolInput: any,
  suggestions: object[] = []
): object {
  if (d.kind === 'defer') return {}
  if (event === 'PermissionRequest') {
    if (d.kind === 'allow') {
      const always = typeof d.always === 'number' ? suggestions[d.always] : undefined
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: always ? { behavior: 'allow', updatedPermissions: [always] } : { behavior: 'allow' }
        }
      }
    }
    if (d.kind === 'deny')
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: 'Denied from Agent Huddle' }
        }
      }
    return {}
  }
  if (d.kind === 'allow')
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: toolInput } }
  if (d.kind === 'deny')
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: d.message?.trim() || 'The user wants to keep planning before you start.'
      }
    }
  if (d.kind === 'answer')
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...toolInput, answers: d.answers }
      }
    }
  return {}
}
