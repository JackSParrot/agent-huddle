import http from 'node:http'
import type { AgentKind, Decision, HookEvent, PendingView, Question, SessionHost } from '../shared/types'
import { PendingRegistry, toHookResponse, toolKey } from './pending'
import { describeTool } from './store'
import { diffOf, suggestionLabel, usableSuggestions, type Suggestion } from './permission'
import { log } from './log'
import { agentOf, neutralReply, normalizeEvent } from './normalize'

export interface ServerOptions {
  port: number
  token: string
  registry: PendingRegistry
  timeoutMs: number
  /**
   * Wait this long before showing a permission card. Requests that get decided elsewhere first (auto mode,
   * the desktop app's own prompt) are settled in that window and never flash up. Questions and plans show at once.
   */
  showDelayMs?: number
  onEvent(ev: HookEvent, tabTag: string | null, host: SessionHost, app: string | null, agent: AgentKind): void
  /** Called when a request starts waiting on the user. */
  onHold(sessionId: string, view: PendingView): void
  /** Called when a held request is settled (by the user, timeout, or shutdown). */
  onRelease(sessionId: string, view: PendingView, decision: Decision): void
}

const MAX_BODY = 5 * 1024 * 1024

function summarize(toolName: string, input: any): string {
  if (toolName === 'Bash' || toolName === 'PowerShell') return `${toolName}: ${String(input?.command ?? '')}`
  return `${toolName}: ${describeTool(toolName, input)}`
}

function questionsOf(input: any): Question[] {
  const qs = Array.isArray(input?.questions) ? input.questions : []
  return qs.map((q: any) => ({
    question: String(q?.question ?? ''),
    header: typeof q?.header === 'string' ? q.header : undefined,
    multiSelect: !!q?.multiSelect,
    options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => ({
      label: String(o?.label ?? ''),
      description: typeof o?.description === 'string' ? o.description : undefined
    }))
  }))
}

/** Claude Code's entrypoint (claude-desktop, claude-vscode, cli…) and TERM_PROGRAM decide what "jump" brings forward. */
export function hostOf(entry: string | null, term: string | null): SessionHost {
  const e = (entry ?? '').toLowerCase()
  if (e.includes('desktop')) return 'desktop'
  if (e.includes('vscode') || (term ?? '').toLowerCase() === 'vscode') return 'vscode'
  return 'terminal'
}

const HOSTS = new Set<SessionHost>(['terminal', 'vscode', 'desktop'])

function tabHeader(v: string | string[] | undefined): string | null {
  const s = Array.isArray(v) ? v[0] : v
  if (!s || s.startsWith('$')) return null
  return s.trim() || null
}

export function startServer(opts: ServerOptions): Promise<http.Server> {
  const send = (res: http.ServerResponse, status: number, body: object) => {
    if (res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = http.createServer((req, res) => {
    const m = /^\/hook\/([A-Za-z]+)$/.exec(req.url ?? '')
    if (req.method !== 'POST' || !m) return send(res, 404, {})
    if (req.headers['x-huddle-token'] !== opts.token) return send(res, 401, {})

    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) req.destroy()
      else chunks.push(c)
    })
    req.on('end', async () => {
      let raw: any
      try {
        raw = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return send(res, 400, {})
      }
      const agent = agentOf(tabHeader(req.headers['x-huddle-agent']))
      const ev = normalizeEvent(agent, m[1], raw)
      if (!ev) return send(res, agent === 'claude' ? 400 : 200, neutralReply(agent, m[1]))
      const tab = tabHeader(req.headers['x-huddle-tab'])
      const term = tabHeader(req.headers['x-huddle-term'])
      // The bridge (Codex, Antigravity) works out the host itself; Claude Code's http hooks send its entrypoint.
      const bridgeHost = tabHeader(req.headers['x-huddle-host']) as SessionHost | null
      const host = bridgeHost && HOSTS.has(bridgeHost) ? bridgeHost : hostOf(tabHeader(req.headers['x-huddle-entry']), term)
      const app = tabHeader(req.headers['x-huddle-bundle']) ?? term

      const sid = String(ev.session_id ?? '').slice(0, 8)
      log(`hook ${agent === 'claude' ? '' : agent + ' '}${ev.hook_event_name}${ev.tool_name ? ' tool=' + ev.tool_name : ''} session=${sid}${ev.agent_id ? ' subagent' : ''}${ev.permission_mode ? ' mode=' + ev.permission_mode : ''}`)
      try {
        opts.onEvent(ev, tab, host, app, agent)
      } catch (e) {
        console.error('[huddle] onEvent failed', e)
      }

      const toolName = String(ev.tool_name ?? '')
      const input: any = ev.tool_input ?? {}
      const useId = typeof ev.tool_use_id === 'string' && ev.tool_use_id ? ev.tool_use_id : undefined

      // Settle requests that were decided without us, so their cards don't linger.
      if (ev.session_id && (ev.hook_event_name === 'PostToolUse' || ev.hook_event_name === 'PostToolUseFailure')) {
        const n = opts.registry.resolveTool(ev.session_id, { useId, key: toolKey(toolName, input) }, { kind: 'defer' })
        if (n) log(`settled ${n} held request(s): ${toolName} ran without the widget session=${sid}`)
      } else if (ev.session_id && !ev.agent_id && (ev.hook_event_name === 'Stop' || ev.hook_event_name === 'UserPromptSubmit')) {
        // The turn ended or a new prompt came in: anything still held was answered elsewhere.
        opts.registry.resolveSession(ev.session_id, { kind: 'defer' })
      }
      let event: 'PermissionRequest' | 'PreToolUse' | null = null
      let view: Omit<PendingView, 'id'> | null = null
      let suggestions: Suggestion[] = []
      const interactive = toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode'
      if (agent === 'antigravity') {
        // Antigravity has no permission event: the widget only watches its sessions.
      } else if (ev.hook_event_name === 'PermissionRequest' && !interactive) {
        // Questions and plans are handled at PreToolUse; if the user sent them to the terminal, let the terminal ask.
        event = 'PermissionRequest'
        suggestions = usableSuggestions(ev.permission_suggestions)
        const cwd = typeof ev.cwd === 'string' ? ev.cwd : ''
        const diff = diffOf(toolName, input)
        const file = typeof input.file_path === 'string' ? input.file_path : undefined
        view = {
          kind: 'permission',
          toolName,
          summary: summarize(toolName, input),
          ...(diff ? { diff, file } : {}),
          ...(suggestions.length ? { suggestions: suggestions.map((s) => suggestionLabel(s, cwd)) } : {})
        }
      } else if (ev.hook_event_name === 'PreToolUse' && toolName === 'AskUserQuestion' && !ev.agent_id) {
        event = 'PreToolUse'
        view = { kind: 'question', toolName, summary: 'asks a question', questions: questionsOf(input) }
      } else if (ev.hook_event_name === 'PreToolUse' && toolName === 'ExitPlanMode' && !ev.agent_id) {
        event = 'PreToolUse'
        view = { kind: 'plan', toolName, summary: 'has a plan ready', plan: typeof input.plan === 'string' ? input.plan : '' }
      }
      if (!event || !view || !ev.session_id) return send(res, 200, neutralReply(agent, m[1]))

      const held = opts.registry.hold(ev.session_id, view, opts.timeoutMs, { useId, key: toolKey(toolName, input) })
      const startedAt = Date.now()
      let closedByClient = false
      log(`hold ${view.kind} ${ev.hook_event_name} tool=${toolName} session=${sid} id=${held.id.slice(0, 8)}`)
      // If Claude Code gives up (hook timeout, user answered in terminal, process killed), release.
      res.on('close', () => {
        if (res.writableEnded) return
        closedByClient = true
        opts.registry.resolve(held.id, { kind: 'defer' })
      })
      const sessionId = ev.session_id
      let shown = false
      const show = () => {
        shown = true
        opts.onHold(sessionId, held.view)
      }
      const delay = view.kind === 'permission' ? (opts.showDelayMs ?? 0) : 0
      const showTimer = delay > 0 ? setTimeout(show, delay) : null
      if (!showTimer) show()
      const decision = await held.promise
      if (showTimer) clearTimeout(showTimer)
      const ms = Date.now() - startedAt
      log(`release id=${held.id.slice(0, 8)} decision=${decision.kind} after=${ms}ms${closedByClient ? ' (Claude Code closed the request)' : ''}${shown ? '' : ' (never shown)'}`)
      if (shown) opts.onRelease(sessionId, held.view, decision)
      send(res, 200, toHookResponse(event, decision, input, suggestions))
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, '127.0.0.1', () => resolve(server))
  })
}
