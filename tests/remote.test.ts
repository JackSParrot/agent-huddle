import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lanAddresses, pairingUrl, parseDecision, startRemoteServer, type RemoteServer } from '../src/main/remote'
import type { Decision, HuddleState } from '../src/shared/types'

const TOKEN = 'phone-token-123456'
let remote: RemoteServer | null = null
afterEach(async () => {
  await remote?.close()
  remote = null
})

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'huddle-remote-'))
  writeFileSync(join(dir, 'index.html'), '<html>ui</html>')
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)')
  writeFileSync(join(tmpdir(), 'secret.txt'), 'nope')
  let state: HuddleState = { sessions: [], notice: null }
  const calls: { what: string; args: unknown[] }[] = []
  remote = await startRemoteServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    rendererDir: dir,
    getState: () => state,
    onDecide: (id: string, d: Decision) => calls.push({ what: 'decide', args: [id, d] }),
    onJump: (id) => calls.push({ what: 'jump', args: [id] }),
    onDismiss: (id) => calls.push({ what: 'dismiss', args: [id] }),
    onRename: (id, t) => calls.push({ what: 'rename', args: [id, t] })
  })
  const base = `http://127.0.0.1:${remote.port}`
  const post = (path: string, body: object, t = TOKEN) =>
    fetch(`${base}/api/${path}?t=${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { base, post, calls, setState: (s: HuddleState) => (state = s) }
}

describe('remote server', () => {
  it('serves the UI without a token but keeps the API behind it', async () => {
    const { base } = await boot()
    expect(await (await fetch(`${base}/?t=whatever`)).text()).toBe('<html>ui</html>')
    const js = await fetch(`${base}/assets/app.js`)
    expect(js.headers.get('content-type')).toContain('javascript')
    expect((await fetch(`${base}/api/state`)).status).toBe(401)
    expect((await fetch(`${base}/api/state?t=wrong-token-123456`)).status).toBe(401)
    expect((await fetch(`${base}/api/ping?t=${TOKEN}`)).status).toBe(200)
  })

  it("doesn't serve files outside the UI folder", async () => {
    const { base } = await boot()
    expect((await fetch(`${base}/..%2Fsecret.txt`)).status).toBe(404)
    expect((await fetch(`${base}/%2e%2e/secret.txt`)).status).toBe(404)
  })

  it('passes valid actions through and rejects malformed ones', async () => {
    const { post, calls } = await boot()
    expect((await post('decide', { pendingId: 'p1', decision: { kind: 'allow', always: 1 } })).status).toBe(200)
    expect((await post('decide', { pendingId: 'p1', decision: { kind: 'nuke' } })).status).toBe(400)
    expect((await post('decide', { pendingId: 'p1', decision: { kind: 'allow' } }, 'bad-token-123456789')).status).toBe(401)
    await post('jump', { sessionId: 's1' })
    await post('dismiss', { sessionId: 's1' })
    await post('rename', { sessionId: 's1', title: 'Hi' })
    expect(calls).toEqual([
      { what: 'decide', args: ['p1', { kind: 'allow', always: 1 }] },
      { what: 'jump', args: ['s1'] },
      { what: 'dismiss', args: ['s1'] },
      { what: 'rename', args: ['s1', 'Hi'] }
    ])
  })

  it('streams the current state and every broadcast', async () => {
    const { base, setState } = await boot()
    setState({ sessions: [], notice: 'first' })
    const res = await fetch(`${base}/api/events?t=${TOKEN}`)
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    let text = ''
    const until = async (s: string) => {
      while (!text.includes(s)) text += dec.decode((await reader.read()).value)
    }
    await until('"first"')
    remote!.broadcast({ sessions: [], notice: 'second' })
    await until('"second"')
    await reader.cancel()
  })
})

describe('parseDecision', () => {
  it('keeps only known fields', () => {
    expect(parseDecision({ kind: 'allow', always: -1 })).toEqual({ kind: 'allow' })
    expect(parseDecision({ kind: 'deny', message: 'no' })).toEqual({ kind: 'deny', message: 'no' })
    expect(parseDecision({ kind: 'answer', answers: { q: 'a', bad: 3 } })).toEqual({ kind: 'answer', answers: { q: 'a' } })
    expect(parseDecision({ kind: 'answer' })).toBeNull()
    expect(parseDecision(null)).toBeNull()
  })
})

describe('pairing', () => {
  it('puts real Wi-Fi/Ethernet addresses before virtual adapters', () => {
    const fake = (address: string) => [{ address, family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null }] as any
    const ips = lanAddresses({
      'vEthernet (WSL)': fake('172.20.0.1'),
      'Wi-Fi': fake('192.168.1.40'),
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] as any,
      en5: fake('169.254.3.3'),
      Ethernet: fake('10.0.0.7')
    })
    expect(ips).toEqual(['192.168.1.40', '10.0.0.7', '172.20.0.1'])
  })

  it('builds a URL a camera can open, with fallbacks for the app', () => {
    expect(pairingUrl(['192.168.1.40', '10.0.0.7'], 47340, 'tok')).toBe('http://192.168.1.40:47340/?t=tok&alt=10.0.0.7')
    expect(pairingUrl(['192.168.1.40'], 47340, 'tok')).toBe('http://192.168.1.40:47340/?t=tok')
    expect(pairingUrl([], 47340, 'tok')).toBeNull()
  })
})
