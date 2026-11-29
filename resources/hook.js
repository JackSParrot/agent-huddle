#!/usr/bin/env node
// Agent Huddle bridge for agents whose hooks can only run commands (Codex, Antigravity).
// Usage: hook.js <agent> <Event>   — the hook's JSON arrives on stdin.
// It forwards the event to the widget over 127.0.0.1 (port and token from ~/.agent-huddle/server.json) and prints
// the widget's reply. If the widget isn't running it prints the agent's neutral answer and exits 0, so the agent
// carries on exactly as if there were no hook. Runs under Node or under the widget's own exe (ELECTRON_RUN_AS_NODE).
'use strict'
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')

const agent = String(process.argv[2] || 'codex')
const event = String(process.argv[3] || '')
const HOME = process.env.AGENT_HUDDLE_HOME || path.join(os.homedir(), '.agent-huddle')
/** Permission prompts wait for a click; just under the 600 s hook timeout the widget installs. */
const WAIT_MS = 590 * 1000
const QUICK_MS = 3000

/** What to print when the widget can't answer: lets the agent proceed with its own rules. */
function neutral() {
  if (agent === 'antigravity' && event === 'PreToolUse') return '{"decision":"allow"}'
  if (agent === 'antigravity') return '{}'
  return ''
}

function finish(out) {
  if (out) process.stdout.write(out)
  process.exit(0)
}

function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (c) => (data += c))
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

/** Where the session runs, so the widget's jump button can find it. */
function hostOf() {
  const term = (process.env.TERM_PROGRAM || '').toLowerCase()
  if (term === 'vscode') return 'vscode'
  if (term || process.env.WT_SESSION || process.env.TERM) return 'terminal'
  return 'desktop'
}

async function main() {
  const body = await readStdin()
  let server
  try {
    server = JSON.parse(fs.readFileSync(path.join(HOME, 'server.json'), 'utf8'))
  } catch {
    return finish(neutral())
  }
  if (!server || !server.port || !server.token || !/^[A-Za-z]+$/.test(event)) return finish(neutral())

  const waits = event === 'PermissionRequest'
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'x-huddle-token': String(server.token),
    'x-huddle-agent': agent,
    'x-huddle-host': agent === 'antigravity' ? 'desktop' : hostOf()
  }
  if (process.env.HUDDLE_TAB) headers['x-huddle-tab'] = process.env.HUDDLE_TAB
  if (process.env.TERM_PROGRAM) headers['x-huddle-term'] = process.env.TERM_PROGRAM
  if (process.env.__CFBundleIdentifier) headers['x-huddle-bundle'] = process.env.__CFBundleIdentifier

  const req = http.request(
    { host: '127.0.0.1', port: Number(server.port), path: `/hook/${event}`, method: 'POST', headers, timeout: waits ? WAIT_MS : QUICK_MS },
    (res) => {
      let out = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (out += c))
      res.on('end', () => finish(res.statusCode === 200 ? out.trim() : neutral()))
    }
  )
  req.on('timeout', () => req.destroy())
  req.on('error', () => finish(neutral()))
  req.end(body)
}

main().catch(() => finish(neutral()))
