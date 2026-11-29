export type SessionStatus = 'working' | 'needs-permission' | 'asks-question' | 'waiting' | 'idle'

export interface TaskItem {
  id: string
  subject: string
  activeForm?: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface TerminalInfo {
  command: string
  output: string | null
  running: boolean
}

export interface Question {
  question: string
  header?: string
  multiSelect: boolean
  options: { label: string; description?: string }[]
}

export interface DiffLine {
  kind: 'del' | 'add' | 'sep' | 'more'
  text: string
}

/** Where the session runs, from Claude Code's environment: decides what "jump" brings forward. */
export type SessionHost = 'terminal' | 'vscode' | 'desktop'

/** Which coding agent a session belongs to. */
export type AgentKind = 'claude' | 'codex' | 'antigravity'

export interface PendingView {
  id: string
  kind: 'permission' | 'question' | 'plan'
  toolName: string
  summary: string
  /** File an edit/write touches, for the diff header. */
  file?: string
  /** Red/green preview for Edit, MultiEdit and Write. */
  diff?: DiffLine[]
  /** Labels for Claude Code's "Yes, and don't ask again" options, in order. */
  suggestions?: string[]
  questions?: Question[]
  /** Plan markdown, for kind 'plan'. */
  plan?: string
}

export interface Session {
  id: string
  cwd: string
  repo: string
  branch: string | null
  title: string
  activity: string
  status: SessionStatus
  tasks: TaskItem[]
  terminal: TerminalInfo | null
  pending: PendingView | null
  tabTag: string | null
  host: SessionHost
  agent: AgentKind
  /** The app the session runs in: its macOS bundle id (com.apple.Terminal…) or TERM_PROGRAM. */
  app: string | null
  flash: string | null
  /** Name the user typed in the widget; wins over the auto title from the first prompt. */
  customTitle: string | null
  transcriptPath: string | null
  startedAt: number
  updatedAt: number
}

export type HookEvent = Record<string, unknown> & {
  hook_event_name: string
  session_id: string
  cwd?: string
}

export type Decision =
  | { kind: 'allow'; /** Index into the pending view's suggestions: allow and don't ask again. */ always?: number }
  | { kind: 'deny'; message?: string }
  | { kind: 'defer' }
  | { kind: 'answer'; answers: Record<string, string> }

export interface HuddleState {
  sessions: Session[]
  /** A setup problem to show at the top of the widget, if any. */
  notice: string | null
}

/** API the preload script exposes to the renderer as `window.huddle`. */
export interface HuddleApi {
  onState(cb: (state: HuddleState) => void): () => void
  decide(pendingId: string, decision: Decision): void
  jump(sessionId: string): void
  dismiss(sessionId: string): void
  setHeight(px: number): void
  rename(sessionId: string, title: string): void
  hide(): void
}

export const HOOK_PORT = 47321
/** Ports tried in order when the default one is taken by another app. */
export const HOOK_PORT_RANGE = 20
export const hookPrefix = (port: number) => `http://127.0.0.1:${port}/hook/`
export const HOOK_PREFIX = hookPrefix(HOOK_PORT)
