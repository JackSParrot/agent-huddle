import { describe, it, expect, afterEach } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { PendingRegistry, toHookResponse } from '../src/main/pending'
import { hostOf, startServer } from '../src/main/server'
import type { HookEvent, PendingView } from '../src/shared/types'

const TOKEN = 't0k'
let server: Server | null = null
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())))

async function boot(timeoutMs = 2000, showDelayMs = 0) {
  const registry = new PendingRegistry()
  const events: { ev: HookEvent; tab: string | null; host: string; app: string | null }[] = []
  const held: { sessionId: string; view: PendingView }[] = []
  const released: { sessionId: string; view: PendingView }[] = []
  server = await startServer({
    port: 0,
    token: TOKEN,
    registry,
    timeoutMs,
    showDelayMs,
    onEvent: (ev, tab, host, app) => events.push({ ev, tab, host, app }),
    onHold: (sessionId, view) => held.push({ sessionId, view }),
    onRelease: (sessionId, view) => released.push({ sessionId, view })
  })
  const port = (server.address() as AddressInfo).port
  const post = (event: string, body: object, headers: Record<string, string> = { 'X-Huddle-Token': TOKEN }) =>
    fetch(`http://127.0.0.1:${port}/hook/${event}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ hook_event_name: event, session_id: 's1', cwd: '/x', ...body })
    })
  return { registry, events, held, released, post }
}

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 10))
}

describe('toHookResponse', () => {
  it('maps decisions to Claude Code hook output', () => {
    expect(toHookResponse('PermissionRequest', { kind: 'allow' }, {})).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
    })
    expect(toHookResponse('PermissionRequest', { kind: 'deny' }, {})).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Denied from Agent Huddle' }
      }
    })
    const input = { questions: [{ question: 'Which?', options: [] }] }
    expect(toHookResponse('PreToolUse', { kind: 'answer', answers: { 'Which?': 'A' } }, input)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...input, answers: { 'Which?': 'A' } }
      }
    })
    expect(toHookResponse('PreToolUse', { kind: 'defer' }, input)).toEqual({})
  })
})

describe('server', () => {
  it('rejects requests without the token', async () => {
    const { post } = await boot()
    expect((await post('Stop', {}, {})).status).toBe(401)
  })

  it('acknowledges ordinary events immediately and passes the tab tag', async () => {
    const { post, events } = await boot()
    const r = await post('Stop', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Tab': 'a7' })
    expect(await r.json()).toEqual({})
    expect(events[0].ev.hook_event_name).toBe('Stop')
    expect(events[0].tab).toBe('a7')
  })

  it('treats an unexpanded or empty tab header as no tag', async () => {
    const { post, events } = await boot()
    await post('Stop', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Tab': '$HUDDLE_TAB' })
    await post('Stop', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Tab': '' })
    expect(events.map((e) => e.tab)).toEqual([null, null])
  })

  it('holds a PermissionRequest until the user allows it', async () => {
    const { post, registry, held } = await boot()
    const p = post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf node_modules' } })
    await waitFor(() => held.length === 1)
    expect(held[0].view).toMatchObject({ kind: 'permission', toolName: 'Bash', summary: 'Bash: rm -rf node_modules' })
    registry.resolve(held[0].view.id, { kind: 'allow' })
    expect(await (await p).json()).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
    })
  })

  it('holds AskUserQuestion and returns the answers', async () => {
    const { post, registry, held } = await boot()
    const tool_input = {
      questions: [{ question: 'Which hook?', header: 'Hook', multiSelect: false, options: [{ label: 'Pain' }, { label: 'Number' }] }]
    }
    const p = post('PreToolUse', { tool_name: 'AskUserQuestion', tool_input })
    await waitFor(() => held.length === 1)
    expect(held[0].view.kind).toBe('question')
    expect(held[0].view.questions![0].options.map((o) => o.label)).toEqual(['Pain', 'Number'])
    registry.resolve(held[0].view.id, { kind: 'answer', answers: { 'Which hook?': 'Pain' } })
    const body = await (await p).json()
    expect(body.hookSpecificOutput.updatedInput.answers).toEqual({ 'Which hook?': 'Pain' })
  })

  it('does not hold ordinary PreToolUse', async () => {
    const { post, held } = await boot()
    expect(await (await post('PreToolUse', { tool_name: 'Read', tool_input: {} })).json()).toEqual({})
    expect(held).toHaveLength(0)
  })

  it('falls back to the terminal (no decision) after the timeout', async () => {
    const { post } = await boot(50)
    const r = await post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } })
    expect(await r.json()).toEqual({})
  })

  it('releases a held request with no decision when its session ends', async () => {
    const { post, registry, held } = await boot()
    const p = post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } })
    await waitFor(() => held.length === 1)
    registry.resolveSession('s1', { kind: 'defer' })
    expect(await (await p).json()).toEqual({})
  })

  it('resolveAll releases everything (used on quit)', async () => {
    const { post, registry, held } = await boot()
    const p = post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } })
    await waitFor(() => held.length === 1)
    registry.resolveAll({ kind: 'defer' })
    expect(await (await p).json()).toEqual({})
  })

  it('returns 400 on malformed JSON and keeps running', async () => {
    const { post } = await boot()
    const port = (server!.address() as AddressInfo).port
    const bad = await fetch(`http://127.0.0.1:${port}/hook/Stop`, {
      method: 'POST',
      headers: { 'X-Huddle-Token': TOKEN },
      body: '{nope'
    })
    expect(bad.status).toBe(400)
    expect((await post('Stop', {})).status).toBe(200)
  })
})

describe('plan approval (ExitPlanMode)', () => {
  const plan = '## Fix demo mode\n1. Add migration\n2. Update settings page'
  const tool_input = { plan, planFilePath: 'C:\\Users\\x\\.claude\\plans\\p.md' }

  it('holds ExitPlanMode at PreToolUse and shows the plan', async () => {
    const { post, held, registry } = await boot()
    const p = post('PreToolUse', { tool_name: 'ExitPlanMode', tool_input })
    await waitFor(() => held.length === 1)
    expect(held[0].view).toMatchObject({ kind: 'plan', toolName: 'ExitPlanMode', plan })
    registry.resolve(held[0].view.id, { kind: 'allow' })
    expect(await (await p).json()).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: tool_input }
    })
  })

  it('"keep planning" denies with the feedback as the reason', async () => {
    const { post, held, registry } = await boot()
    const p = post('PreToolUse', { tool_name: 'ExitPlanMode', tool_input })
    await waitFor(() => held.length === 1)
    registry.resolve(held[0].view.id, { kind: 'deny', message: 'Also cover the admin page' })
    expect(await (await p).json()).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Also cover the admin page'
      }
    })
  })

  it('does not hold PermissionRequest for ExitPlanMode or AskUserQuestion (so "In Terminal" really goes to the terminal)', async () => {
    const { post, held } = await boot()
    expect(await (await post('PermissionRequest', { tool_name: 'ExitPlanMode', tool_input })).json()).toEqual({})
    expect(await (await post('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: {} })).json()).toEqual({})
    expect(held).toHaveLength(0)
  })
})

describe('toHookResponse PreToolUse deny without feedback', () => {
  it('uses a default reason', () => {
    expect(toHookResponse('PreToolUse', { kind: 'deny' }, {})).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'The user wants to keep planning before you start.'
      }
    })
  })
})

describe('always allow', () => {
  const rule = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] }

  it('sends the chosen suggestion back as updatedPermissions', () => {
    expect(toHookResponse('PermissionRequest', { kind: 'allow', always: 0 }, {}, [rule])).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [rule] } }
    })
    // an index with no suggestion behind it is a plain allow
    expect(toHookResponse('PermissionRequest', { kind: 'allow', always: 3 }, {}, [rule])).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
    })
  })

  it('shows suggestions and a diff on the held request, and answers with the picked one', async () => {
    const { registry, held, post } = await boot()
    const deny = { type: 'addRules', behavior: 'deny', rules: [{ toolName: 'Bash' }] }
    const res = post('PermissionRequest', {
      tool_name: 'Edit',
      tool_input: { file_path: '/x/src/a.ts', old_string: 'a', new_string: 'b' },
      permission_suggestions: [deny, rule]
    })
    await waitFor(() => held.length === 1)
    const view = held[0].view
    expect(view.suggestions).toEqual(['Always · Bash(npm test:*)'])
    expect(view.file).toBe('/x/src/a.ts')
    expect(view.diff).toEqual([
      { kind: 'del', text: 'a' },
      { kind: 'add', text: 'b' }
    ])
    registry.resolve(view.id, { kind: 'allow', always: 0 })
    expect(await (await res).json()).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [rule] } }
    })
  })
})

describe('session host', () => {
  it('reads where the session runs from the hook headers', async () => {
    expect(hostOf('claude-desktop', null)).toBe('desktop')
    expect(hostOf('claude-vscode', null)).toBe('vscode')
    expect(hostOf('cli', 'vscode')).toBe('vscode')
    expect(hostOf('cli', null)).toBe('terminal')
    expect(hostOf(null, null)).toBe('terminal')

    const { events, post } = await boot()
    await post('SessionStart', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Entry': 'claude-desktop', 'X-Huddle-Term': '$TERM_PROGRAM' })
    await post('SessionStart', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Entry': '$CLAUDE_CODE_ENTRYPOINT' })
    expect(events.map((e) => e.host)).toEqual(['desktop', 'terminal'])
    await post('SessionStart', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Term': 'iTerm.app', 'X-Huddle-Bundle': 'com.googlecode.iterm2' })
    await post('SessionStart', {}, { 'X-Huddle-Token': TOKEN, 'X-Huddle-Term': 'Apple_Terminal', 'X-Huddle-Bundle': '$__CFBundleIdentifier' })
    expect(events.map((e) => e.app)).toEqual([null, null, 'com.googlecode.iterm2', 'Apple_Terminal'])
  })
})

describe('requests decided elsewhere', () => {
  const tool = { tool_name: 'Read', tool_input: { file_path: '/x/a.ts' } }

  it('settles a held request when its tool runs anyway (matched by tool + input)', async () => {
    const { held, post } = await boot()
    const res = post('PermissionRequest', tool)
    await waitFor(() => held.length === 1)
    await post('PostToolUse', { ...tool, tool_response: 'ok' })
    expect(await (await res).json()).toEqual({})
  })

  it('matches by tool_use_id when both sides have one', async () => {
    const { registry, held, post } = await boot()
    const res = post('PermissionRequest', { ...tool, tool_use_id: 'tu_1' })
    await waitFor(() => held.length === 1)
    await post('PostToolUse', { ...tool, tool_use_id: 'tu_2' })
    expect(registry.sessionOf(held[0].view.id)).toBe('s1')
    await post('PostToolUseFailure', { ...tool, tool_use_id: 'tu_1' })
    expect(await (await res).json()).toEqual({})
  })

  it('settles everything still held when the turn stops', async () => {
    const { held, post } = await boot()
    const res = post('PermissionRequest', tool)
    await waitFor(() => held.length === 1)
    await post('Stop', {})
    expect(await (await res).json()).toEqual({})
  })

  it('never shows a permission card that is settled within the delay', async () => {
    const { held, released, post } = await boot(2000, 300)
    const res = post('PermissionRequest', tool)
    await new Promise((r) => setTimeout(r, 50))
    await post('PostToolUse', tool)
    await res
    await new Promise((r) => setTimeout(r, 350))
    expect(held).toHaveLength(0)
    expect(released).toHaveLength(0)
  })

  it('shows it once the delay passes, and questions straight away', async () => {
    const { registry, held, post } = await boot(2000, 100)
    post('PermissionRequest', tool)
    post('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [] } })
    await waitFor(() => held.length === 1)
    expect(held[0].view.kind).toBe('question')
    await waitFor(() => held.length === 2)
    expect(held[1].view.kind).toBe('permission')
    registry.resolveAll({ kind: 'defer' })
  })
})
