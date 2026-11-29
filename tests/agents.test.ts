import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import {
  ANTIGRAVITY_EVENTS,
  ANTIGRAVITY_KEY,
  CODEX_EVENTS,
  hookCommand,
  mergeAntigravityHooks,
  mergeCodexHooks,
  writeBridge
} from '../src/main/agents-config'
import { agentOf, normalizeEvent, neutralReply } from '../src/main/normalize'
import { diffOf } from '../src/main/permission'
import { describeTool } from '../src/main/store'
import { windowsTarget } from '../src/main/jump'
import { PendingRegistry } from '../src/main/pending'
import { startServer } from '../src/main/server'
import type { HookEvent, PendingView } from '../src/shared/types'

const WRAPPER = 'C:\\Users\\me\\.agent-huddle\\huddle-hook.cmd'

describe('hookCommand', () => {
  it('uses forward slashes and quotes only paths with spaces', () => {
    expect(hookCommand(WRAPPER, 'codex', 'Stop')).toBe('C:/Users/me/.agent-huddle/huddle-hook.cmd codex Stop')
    expect(hookCommand('/Users/Jo Doe/.agent-huddle/huddle-hook.sh', 'codex', 'Stop')).toBe(
      '"/Users/Jo Doe/.agent-huddle/huddle-hook.sh" codex Stop'
    )
  })
})

describe('mergeCodexHooks', () => {
  it('adds one command hook per event, keeps other hooks, and removes cleanly', () => {
    const theirs = { hooks: { PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'python policy.py' }] }] }, description: 'x' }
    const out: any = mergeCodexHooks(theirs, WRAPPER)
    for (const ev of CODEX_EVENTS) expect(out.hooks[ev].at(-1).hooks[0].command).toBe(hookCommand(WRAPPER, 'codex', ev))
    expect(out.hooks.PreToolUse[0]).toEqual(theirs.hooks.PreToolUse[0])
    expect(out.hooks.PermissionRequest[0]).toMatchObject({ matcher: '*', hooks: [{ type: 'command', timeout: 600 }] })
    expect(out.hooks.SessionEnd[0].hooks[0].timeout).toBe(3)
    expect(out.hooks.Stop[0].matcher).toBeUndefined()
    expect(mergeCodexHooks(out, WRAPPER)).toEqual(out) // idempotent
    expect(mergeCodexHooks(out, null)).toEqual(theirs)
  })
})

describe('mergeAntigravityHooks', () => {
  it('owns a single named entry and leaves the rest alone', () => {
    const theirs = { 'my-linter': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] } }
    const out: any = mergeAntigravityHooks(theirs, WRAPPER)
    expect(out['my-linter']).toEqual(theirs['my-linter'])
    const ours = out[ANTIGRAVITY_KEY]
    expect(Object.keys(ours)).toEqual([...ANTIGRAVITY_EVENTS])
    expect(ours.PreToolUse).toEqual([{ matcher: '.*', hooks: [{ type: 'command', command: hookCommand(WRAPPER, 'antigravity', 'PreToolUse'), timeout: 5 }] }])
    expect(ours.Stop).toEqual([{ type: 'command', command: hookCommand(WRAPPER, 'antigravity', 'Stop'), timeout: 5 }])
    expect(mergeAntigravityHooks(out, null)).toEqual(theirs)
  })
})

describe('normalizeEvent', () => {
  it('reads the agent header', () => {
    expect(agentOf('codex')).toBe('codex')
    expect(agentOf('Antigravity')).toBe('antigravity')
    expect(agentOf(null)).toBe('claude')
  })

  it("turns Codex's update_plan into a task list", () => {
    const ev: any = normalizeEvent('codex', 'PreToolUse', {
      session_id: 's',
      tool_name: 'update_plan',
      tool_input: { plan: [{ step: 'Write tests', status: 'in_progress' }] }
    })
    expect(ev.hook_event_name).toBe('PreToolUse')
    expect(ev.tool_name).toBe('TodoWrite')
    expect(ev.tool_input.todos).toEqual([{ content: 'Write tests', status: 'in_progress' }])
  })

  it('maps Antigravity payloads onto Claude Code events and tools', () => {
    const base = { conversationId: 'c1', workspacePaths: ['C:\\code\\game'], transcriptPath: '/t.jsonl', lastUserInput: 'Fix the jump' }
    expect(normalizeEvent('antigravity', 'PreInvocation', base)).toMatchObject({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'c1',
      cwd: 'C:\\code\\game',
      prompt: 'Fix the jump'
    })
    expect(
      normalizeEvent('antigravity', 'PreToolUse', { ...base, toolCall: { name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/x' } } })
    ).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } })
    expect(
      normalizeEvent('antigravity', 'PreToolUse', {
        ...base,
        toolCall: { name: 'replace_file_content', args: { TargetFile: '/a.ts', TargetContent: 'a', ReplacementContent: 'b' } }
      })
    ).toMatchObject({ tool_name: 'Edit', tool_input: { file_path: '/a.ts', old_string: 'a', new_string: 'b' } })
    expect(normalizeEvent('antigravity', 'PostInvocation', base)).toBeNull()
    expect(normalizeEvent('antigravity', 'Stop', { workspacePaths: [] })).toBeNull()
  })

  it("answers each agent's neutral reply", () => {
    expect(neutralReply('antigravity', 'PreToolUse')).toEqual({ decision: 'allow' })
    expect(neutralReply('antigravity', 'Stop')).toEqual({})
    expect(neutralReply('codex', 'PreToolUse')).toEqual({})
  })
})

describe('apply_patch', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '@@',
    '-old line',
    '+new line',
    '*** Add File: src/b.ts',
    '+hello',
    '*** End Patch'
  ].join('\n')

  it('shows the patch as a diff with a separator per file', () => {
    expect(diffOf('apply_patch', { command: patch })).toEqual([
      { kind: 'del', text: 'old line' },
      { kind: 'add', text: 'new line' },
      { kind: 'sep', text: '' },
      { kind: 'add', text: 'hello' }
    ])
  })

  it('names the files it edits', () => {
    expect(describeTool('apply_patch', { command: patch })).toBe('Editing a.ts +1')
  })
})

describe('windowsTarget', () => {
  it('picks the window to bring forward per agent and host', () => {
    expect(windowsTarget({ agent: 'claude', host: 'terminal' })).toEqual({ mode: 'terminal' })
    expect(windowsTarget({ agent: 'claude', host: 'desktop' })).toEqual({ mode: 'desktop', processes: ['Claude'] })
    expect(windowsTarget({ agent: 'codex', host: 'desktop' })).toEqual({ mode: 'desktop', processes: ['Codex'] })
    expect(windowsTarget({ agent: 'codex', host: 'vscode' })).toEqual({ mode: 'vscode' })
    expect(windowsTarget({ agent: 'antigravity', host: 'desktop' })).toEqual({ mode: 'vscode', processes: ['Antigravity'] })
  })
})

describe('bridge script, end to end', () => {
  const TOKEN = 'bridge-token'
  let server: Server | null = null
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())))

  async function boot() {
    const registry = new PendingRegistry()
    const events: { ev: HookEvent; host: string; agent: string }[] = []
    const held: PendingView[] = []
    server = await startServer({
      port: 0,
      token: TOKEN,
      registry,
      timeoutMs: 5000,
      onEvent: (ev, _tab, host, _app, agent) => events.push({ ev, host, agent }),
      onHold: (_s, view) => held.push(view),
      onRelease: () => {}
    })
    const home = mkdtempSync(join(tmpdir(), 'huddle-bridge-'))
    writeFileSync(join(home, 'server.json'), JSON.stringify({ port: (server.address() as AddressInfo).port, token: TOKEN }))
    return { registry, events, held, home }
  }

  function runBridge(home: string, args: string[], input: object, env: Record<string, string> = {}): Promise<string> {
    return new Promise((done) => {
      const p = spawn(process.execPath, [resolve('resources/hook.js'), ...args], {
        env: { ...process.env, AGENT_HUDDLE_HOME: home, TERM_PROGRAM: '', WT_SESSION: '', TERM: '', ...env }
      })
      let out = ''
      p.stdout.on('data', (c) => (out += c))
      p.on('close', () => done(out))
      p.stdin.end(JSON.stringify(input))
    })
  }

  it('forwards a Codex event and reports where the session runs', async () => {
    const { events, home } = await boot()
    const out = await runBridge(home, ['codex', 'SessionStart'], { session_id: 'cx', cwd: '/w' }, { TERM_PROGRAM: 'vscode' })
    expect(out).toBe('{}')
    expect(events[0]).toMatchObject({ agent: 'codex', host: 'vscode', ev: { hook_event_name: 'SessionStart', session_id: 'cx' } })
  })

  it('holds a Codex permission request until the widget decides', async () => {
    const { registry, held, home } = await boot()
    const pending = runBridge(home, ['codex', 'PermissionRequest'], {
      session_id: 'cx',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf build' }
    })
    for (let i = 0; i < 200 && !held.length; i++) await new Promise((r) => setTimeout(r, 10))
    expect(held[0]).toMatchObject({ kind: 'permission', summary: 'Bash: rm -rf build' })
    expect(held[0].suggestions).toBeUndefined()
    registry.resolve(held[0].id, { kind: 'allow' })
    expect(JSON.parse(await pending)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
    })
  })

  it('never holds Antigravity and always lets its tools through', async () => {
    const { events, held, home } = await boot()
    const out = await runBridge(home, ['antigravity', 'PreToolUse'], {
      conversationId: 'ag',
      workspacePaths: ['/w'],
      toolCall: { name: 'ask_question', args: { questions: [] } }
    })
    expect(JSON.parse(out)).toEqual({ decision: 'allow' })
    expect(held).toHaveLength(0)
    expect(events[0]).toMatchObject({ agent: 'antigravity', host: 'desktop', ev: { tool_name: 'AskUserQuestion' } })
  })

  it("answers neutrally when the widget isn't running", async () => {
    const home = mkdtempSync(join(tmpdir(), 'huddle-bridge-'))
    expect(await runBridge(home, ['antigravity', 'PreToolUse'], { conversationId: 'ag' })).toBe('{"decision":"allow"}')
    expect(await runBridge(home, ['codex', 'PermissionRequest'], { session_id: 'cx' })).toBe('')
  })
})

describe('writeBridge', () => {
  it('writes server.json and a wrapper that runs the exe as Node', () => {
    const dir = mkdtempSync(join(tmpdir(), 'huddle-wrap-'))
    const win = writeBridge({ dir, port: 47322, token: 't', exe: 'C:\\A H\\Agent Huddle.exe', script: 'C:\\A H\\hook.js', platform: 'win32' })
    expect(win.endsWith('huddle-hook.cmd')).toBe(true)
    expect(readFileSync(win, 'utf8')).toBe('@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"C:\\A H\\Agent Huddle.exe" "C:\\A H\\hook.js" %*\r\n')
    expect(JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8'))).toMatchObject({ port: 47322, token: 't' })
    const sh = writeBridge({ dir, port: 1, token: 't', exe: "/Apps/Agent Huddle.app/x", script: '/r/hook.js', platform: 'darwin' })
    expect(readFileSync(sh, 'utf8')).toBe("#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/Apps/Agent Huddle.app/x' '/r/hook.js' \"$@\"\n")
  })
})
