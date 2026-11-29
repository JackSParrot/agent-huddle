import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export interface HuddleConfig {
  token: string
  /** Start at login. Re-applied on every launch so on Windows it always points at the current exe. */
  autostart: boolean
  /** Phone access: serve the widget to the Agent Huddle app over the local network. Off until turned on. */
  phone: boolean
  /** Pairing token the phone gets from the QR; separate from the hooks' token so it can be reset alone. */
  phoneToken: string
  phonePort: number
}

export const PHONE_PORT = 47340
export const newToken = () => randomBytes(24).toString('hex')

export const configDir = () => join(homedir(), '.agent-huddle')
export const claudeSettingsPath = () =>
  join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')

export function loadConfig(dir = configDir()): HuddleConfig {
  const path = join(dir, 'config.json')
  let cfg: Partial<HuddleConfig> = {}
  if (existsSync(path)) {
    try {
      cfg = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      cfg = {}
    }
  }
  const full: HuddleConfig = {
    token: typeof cfg.token === 'string' && cfg.token.length >= 16 ? cfg.token : newToken(),
    autostart: cfg.autostart !== false,
    phone: cfg.phone === true,
    phoneToken: typeof cfg.phoneToken === 'string' && cfg.phoneToken.length >= 16 ? cfg.phoneToken : newToken(),
    phonePort: Number.isInteger(cfg.phonePort) && (cfg.phonePort as number) > 1024 ? (cfg.phonePort as number) : PHONE_PORT
  }
  if (full.token !== cfg.token || full.phoneToken !== cfg.phoneToken || full.phonePort !== cfg.phonePort) saveConfig(full, dir)
  return full
}

export function saveConfig(cfg: HuddleConfig, dir = configDir()): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 2))
}
