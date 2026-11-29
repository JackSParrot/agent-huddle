import http from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { networkInterfaces } from 'node:os'
import { timingSafeEqual } from 'node:crypto'
import type { Decision, HuddleState } from '../shared/types'

/**
 * The phone side: a small server on the local network that serves the widget's own UI, streams its state
 * (server-sent events) and takes decisions back. It has its own pairing token, separate from the hooks' one,
 * and only runs while "Phone access" is on.
 */
export interface RemoteOptions {
  port: number
  token: string
  /** Built renderer (index.html + assets) to serve to the phone. */
  rendererDir: string
  getState(): HuddleState
  onDecide(pendingId: string, d: Decision): void
  onJump(sessionId: string): void
  onDismiss(sessionId: string): void
  onRename(sessionId: string, title: string): void
  /** Bind address; the LAN by default, tests use 127.0.0.1. */
  host?: string
}

export interface RemoteServer {
  server: http.Server
  port: number
  broadcast(state: HuddleState): void
  close(): Promise<void>
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json'
}

const DECISIONS = new Set(['allow', 'deny', 'defer', 'answer'])
const MAX_BODY = 64 * 1024
const HEARTBEAT_MS = 20_000

function sameToken(given: string | null | undefined, token: string): boolean {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Only well-formed decisions get through to the hook that's waiting on them. */
export function parseDecision(x: any): Decision | null {
  if (!x || typeof x !== 'object' || !DECISIONS.has(x.kind)) return null
  if (x.kind === 'allow') return typeof x.always === 'number' && Number.isInteger(x.always) && x.always >= 0 ? { kind: 'allow', always: x.always } : { kind: 'allow' }
  if (x.kind === 'deny') return typeof x.message === 'string' ? { kind: 'deny', message: x.message.slice(0, 2000) } : { kind: 'deny' }
  if (x.kind === 'defer') return { kind: 'defer' }
  if (!x.answers || typeof x.answers !== 'object') return null
  const answers: Record<string, string> = {}
  for (const [k, v] of Object.entries(x.answers)) if (typeof v === 'string') answers[k] = v
  return { kind: 'answer', answers }
}

export function startRemoteServer(opts: RemoteOptions): Promise<RemoteServer> {
  const clients = new Set<http.ServerResponse>()
  const root = normalize(opts.rendererDir)

  const json = (res: http.ServerResponse, status: number, body: object) => {
    if (res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  const sendEvent = (res: http.ServerResponse, state: HuddleState) => res.write(`data: ${JSON.stringify(state)}\n\n`)

  const serveFile = (res: http.ServerResponse, path: string) => {
    const rel = decodeURIComponent(path === '/' ? '/index.html' : path)
    const file = normalize(join(root, rel))
    if (file !== root && !file.startsWith(root + sep)) return json(res, 404, {})
    if (!existsSync(file) || !statSync(file).isFile()) return json(res, 404, {})
    res.writeHead(200, {
      'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      // The page has no data in it, but don't let an old UI linger after an update.
      'cache-control': rel === '/index.html' ? 'no-store' : 'max-age=3600'
    })
    createReadStream(file).pipe(res)
  }

  const readBody = (req: http.IncomingMessage): Promise<any> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY) req.destroy()
        else chunks.push(c)
      })
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          resolve(null)
        }
      })
      req.on('error', () => resolve(null))
    })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const path = url.pathname
    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET') return json(res, 405, {})
      return serveFile(res, path)
    }

    const given = url.searchParams.get('t') ?? (req.headers['x-huddle-token'] as string | undefined) ?? null
    if (!sameToken(given, opts.token)) return json(res, 401, { error: 'not paired' })

    if (req.method === 'GET' && path === '/api/ping') return json(res, 200, { ok: true, app: 'agent-huddle' })
    if (req.method === 'GET' && path === '/api/state') return json(res, 200, opts.getState())
    if (req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write('retry: 2000\n\n')
      sendEvent(res, opts.getState())
      clients.add(res)
      const beat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS)
      req.on('close', () => {
        clearInterval(beat)
        clients.delete(res)
      })
      return
    }

    if (req.method !== 'POST') return json(res, 404, {})
    const body = await readBody(req)
    if (!body || typeof body !== 'object') return json(res, 400, {})
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    switch (path) {
      case '/api/decide': {
        const d = parseDecision(body.decision)
        if (typeof body.pendingId !== 'string' || !d) return json(res, 400, {})
        opts.onDecide(body.pendingId, d)
        return json(res, 200, { ok: true })
      }
      case '/api/jump':
        if (!sessionId) return json(res, 400, {})
        opts.onJump(sessionId)
        return json(res, 200, { ok: true })
      case '/api/dismiss':
        if (!sessionId) return json(res, 400, {})
        opts.onDismiss(sessionId)
        return json(res, 200, { ok: true })
      case '/api/rename':
        if (!sessionId || typeof body.title !== 'string') return json(res, 400, {})
        opts.onRename(sessionId, body.title.slice(0, 200))
        return json(res, 200, { ok: true })
    }
    return json(res, 404, {})
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      const port = (server.address() as { port: number }).port
      resolve({
        server,
        port,
        broadcast(state) {
          for (const c of clients) sendEvent(c, state)
        },
        close: () =>
          new Promise<void>((r) => {
            for (const c of clients) c.end()
            clients.clear()
            server.close(() => r())
          })
      })
    })
  })
}

/** Names of adapters that are almost never the Wi-Fi/Ethernet a phone is on. */
const VIRTUAL = /vethernet|wsl|hyper-v|virtualbox|vmware|vbox|docker|tailscale|zerotier|loopback|bluetooth|utun|awdl|llw|bridge|tun|tap/i

/** The PC's LAN IPv4 addresses, likeliest first (home/office ranges on real adapters). */
export function lanAddresses(ifaces = networkInterfaces()): string[] {
  const out: { ip: string; score: number }[] = []
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue
      if (a.address.startsWith('169.254.')) continue
      let score = 0
      if (/^192\.168\./.test(a.address)) score += 3
      else if (/^10\./.test(a.address)) score += 2
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 1
      if (VIRTUAL.test(name)) score -= 10
      if (/wi-?fi|wlan|ethernet|^en\d|^eth\d/i.test(name)) score += 1
      out.push({ ip: a.address, score })
    }
  }
  return out.sort((a, b) => b.score - a.score).map((x) => x.ip)
}

/**
 * What the QR holds: a plain URL a phone camera can open in the browser, with the other addresses
 * appended so the app can try them if the first one isn't reachable.
 */
export function pairingUrl(ips: string[], port: number, token: string): string | null {
  if (!ips.length) return null
  const alt = ips.slice(1, 4)
  return `http://${ips[0]}:${port}/?t=${token}${alt.length ? `&alt=${alt.join(',')}` : ''}`
}
