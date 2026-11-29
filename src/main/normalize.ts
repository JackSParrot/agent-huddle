import type { AgentKind, HookEvent } from '../shared/types'

/**
 * Turns another agent's hook payload into the Claude Code shape the rest of the widget understands,
 * so the store, the cards and the jump logic don't need to know which agent a session is.
 */

export function agentOf(header: string | null): AgentKind {
  const a = (header ?? '').toLowerCase()
  return a === 'codex' || a === 'antigravity' ? a : 'claude'
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** Codex's own tool names that have a Claude Code equivalent. */
function codexTool(name: string, input: any): { tool_name: string; tool_input: any } {
  if (name === 'update_plan' && Array.isArray(input?.plan)) {
    return {
      tool_name: 'TodoWrite',
      tool_input: { todos: input.plan.map((p: any) => ({ content: str(p?.step), status: str(p?.status) })) }
    }
  }
  return { tool_name: name, tool_input: input }
}

/** Antigravity tool calls mapped onto Claude Code tools (same arguments, Claude's names). */
function antigravityTool(name: string, a: any): { tool_name: string; tool_input: any } {
  switch (name) {
    case 'run_command':
      return { tool_name: 'Bash', tool_input: { command: str(a?.CommandLine), cwd: str(a?.Cwd) } }
    case 'view_file':
      return { tool_name: 'Read', tool_input: { file_path: str(a?.AbsolutePath) } }
    case 'write_to_file':
      return { tool_name: 'Write', tool_input: { file_path: str(a?.TargetFile), content: str(a?.CodeContent) } }
    case 'replace_file_content':
      return {
        tool_name: 'Edit',
        tool_input: { file_path: str(a?.TargetFile), old_string: str(a?.TargetContent), new_string: str(a?.ReplacementContent) }
      }
    case 'multi_replace_file_content':
      return {
        tool_name: 'MultiEdit',
        tool_input: {
          file_path: str(a?.TargetFile),
          edits: (Array.isArray(a?.ReplacementChunks) ? a.ReplacementChunks : []).map((c: any) => ({
            old_string: str(c?.TargetContent),
            new_string: str(c?.ReplacementContent)
          }))
        }
      }
    case 'grep_search':
    case 'find_by_name':
    case 'list_dir':
      return { tool_name: 'Grep', tool_input: a ?? {} }
    case 'search_web':
      return { tool_name: 'WebSearch', tool_input: a ?? {} }
    case 'read_url_content':
      return { tool_name: 'WebFetch', tool_input: a ?? {} }
    case 'invoke_subagent':
      return { tool_name: 'Agent', tool_input: a ?? {} }
    case 'ask_question':
      return { tool_name: 'AskUserQuestion', tool_input: a ?? {} }
    default:
      return { tool_name: name, tool_input: a ?? {} }
  }
}

/** Antigravity events onto Claude Code's: each model call (PreInvocation) counts as "working on your prompt". */
const ANTIGRAVITY_EVENTS: Record<string, string> = {
  SessionStart: 'SessionStart',
  PreInvocation: 'UserPromptSubmit',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  Stop: 'Stop'
}

export function normalizeEvent(agent: AgentKind, urlEvent: string, raw: any): HookEvent | null {
  if (!raw || typeof raw !== 'object') return null
  if (agent === 'claude') return { ...raw, hook_event_name: raw.hook_event_name || urlEvent }

  if (agent === 'codex') {
    const ev: any = { ...raw, hook_event_name: raw.hook_event_name || urlEvent }
    if (typeof ev.tool_name === 'string') Object.assign(ev, codexTool(ev.tool_name, ev.tool_input))
    return ev
  }

  const name = ANTIGRAVITY_EVENTS[urlEvent]
  const sessionId = str(raw.conversationId)
  if (!name || !sessionId) return null
  const paths = Array.isArray(raw.workspacePaths) ? raw.workspacePaths : []
  const ev: any = {
    hook_event_name: name,
    session_id: sessionId,
    cwd: str(paths[0]),
    transcript_path: str(raw.transcriptPath) || undefined
  }
  if (name === 'UserPromptSubmit') ev.prompt = str(raw.lastUserInput)
  if (raw.toolCall && typeof raw.toolCall === 'object') {
    Object.assign(ev, antigravityTool(str(raw.toolCall.name), raw.toolCall.args))
    if (name === 'PostToolUse') ev.tool_response = raw.error ? { stderr: str(raw.error) } : ''
  }
  return ev
}

/** The body each agent expects back from an event the widget doesn't decide. */
export function neutralReply(agent: AgentKind, event: string): object {
  if (agent === 'antigravity' && event === 'PreToolUse') return { decision: 'allow' }
  return {}
}
