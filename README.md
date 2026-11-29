# Agent Huddle

A small always-on-top widget for **Windows and macOS** that keeps an eye on every Claude Code session you have running, across terminal tabs, VS Code, the Claude desktop app and git worktrees.

- See every session: what it's doing, its task progress, and its branch. Sessions are named after their folder; click the pencil to rename one.
- Click a session to see its task list and the last terminal command step by step.
- **Allow / Deny** permission prompts and **answer Claude's questions** without leaving what you're doing.
- File edits show as a **red/green diff**, and Claude Code's own **"Yes, and don't ask again"** options (always allow a command, a folder, auto-accept edits) are one click away.
- **Jump** straight to the session. On Windows: its Windows Terminal tab, its VS Code window (matched by folder) or the Claude desktop app. On macOS: the app it runs in (Terminal, iTerm, VS Code, the Claude desktop app…).
- A soft chime when a session needs you (mute it from the header).
- Also watches **Codex** (with Allow / Deny) and **Antigravity** sessions (status only), marked with a badge.
- **On your phone** too: the Android app (or the phone's browser) shows the same list over your local network, with notifications you can Allow / Deny from.

## Install on Windows

1. Open the [Releases page](https://github.com/JackSParrot/agent-huddle/releases) and download `Agent-Huddle-Setup-x.y.z.exe`.
2. Run it. Windows SmartScreen may warn because the app isn't code-signed: click **More info → Run anyway**.
3. That's it. Agent Huddle opens in the top-right corner, adds itself to Start and the desktop, and starts with Windows (turn that off from the tray icon).

## Install on macOS

1. From the [Releases page](https://github.com/JackSParrot/agent-huddle/releases) download `Agent-Huddle-x.y.z-arm64.dmg` (Apple Silicon) or `-x64.dmg` (Intel), open it and drag Agent Huddle to Applications.
2. The app isn't notarized, so the first time **right-click it → Open → Open** (or System Settings → Privacy & Security → **Open Anyway**). If macOS says the app "is damaged", run `xattr -dr com.apple.quarantine "/Applications/Agent Huddle.app"` once.
3. It lives in the menu bar (no Dock icon) and opens in the top-right corner. Click the menu bar icon to hide it, show it, or turn off **Start at login**.

Or build it on the Mac itself, which skips the Gatekeeper warning: `npm install && npm run dist:mac`, then open `dist/mac-arm64/Agent Huddle.app`.

## How it connects

On launch it connects itself to Claude Code by adding a few hooks to `~/.claude/settings.json` (your original file is backed up once as `settings.json.huddle-backup`). When you quit it from the tray, it takes those hooks back out, so Claude Code behaves exactly as before.

Sessions started **before** Agent Huddle was running won't show up until you restart them.

## Codex and Antigravity

If `~/.codex` or `~/.gemini` exists, Agent Huddle also hooks those agents on launch and unhooks them on quit (each file is backed up once as `*.huddle-backup`). Their hooks can only run commands, so they call a small bridge, `~/.agent-huddle/huddle-hook.cmd` (`.sh` on macOS), which runs `resources/hook.js` with the widget's own exe as Node and forwards the event over `127.0.0.1`. If the widget isn't running, the bridge answers neutrally and the agent carries on as normal.

| | Codex | Antigravity |
|---|---|---|
| Hooks file | `~/.codex/hooks.json` | `~/.gemini/config/hooks.json` (entry `agent-huddle`) |
| Status, activity, task list | ✅ (`update_plan`) | ✅ (no task list) |
| Allow / Deny from the widget | ✅ with a diff for `apply_patch` | ❌ Antigravity has no permission hook; its tools always go through to its own rules |
| "Always allow", questions, plans | ❌ not in Codex's hooks | ❌ |
| Jump | terminal tab, VS Code window or the Codex app | the Antigravity window |

**Codex asks you to trust new hooks:** until you approve them (run `/hooks` in Codex and trust the Agent Huddle ones), Codex skips them. The hook definitions don't change between launches, so you only do this once.

Antigravity has no "session ended" event, so its sessions stay in the list until you dismiss them with ×.

## On your phone (Android)

Works the same with the widget on Windows or macOS.

1. On the computer: tray / menu bar icon → **Phone access (local network)**. The pairing QR opens (later: **Connect a phone (QR)…**). The first time, allow Agent Huddle through the firewall when Windows or macOS asks (private networks are enough).
2. On the phone, on the same Wi-Fi: install the Agent Huddle app (`android/`, see below), tap **Scan QR** and point it at the QR.

The app shows the widget itself, served by the computer, and keeps a connection in the background (a silent "Agent Huddle · connected" notification) so that when a session needs you, you get a notification with **Allow / Deny** for permission requests, or a tap to open it for questions and plans. It also lets you know when a session finishes and is waiting for you. **Disconnect** on that notification stops it until you open the app again.

No app? Scanning the QR with the phone's camera opens the same page in the browser, without notifications.

Security: phone access is off until you turn it on, and the API needs the pairing token from the QR. It's plain HTTP on your local network, so someone on the same network who captures the traffic could see that token: use it on networks you trust. **Reset phone pairing** in the tray cuts off every phone paired so far. The token is separate from the one Claude Code's hooks use, and the hooks stay on `127.0.0.1`.

Build the app (needs JDK 17 and the Android SDK): `cd android && ./gradlew assembleDebug`, then install `android/app/build/outputs/apk/debug/app-debug.apk` (`adb install -r …`).

## Getting "jump to tab" exactly right (Windows)

Agent Huddle finds a session's tab by matching its title. By default it matches the folder name, which works when each tab is in a different folder or worktree. For exact matching, even with several sessions in the same folder, start Claude with this tiny `ch` launcher. Add it to your PowerShell profile (`notepad $PROFILE`):

```powershell
function ch {
  $tag = -join ((97..122) + (48..57) | Get-Random -Count 4 | ForEach-Object { [char]$_ })
  $env:HUDDLE_TAB = $tag
  $env:CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1'
  $host.UI.RawUI.WindowTitle = "$(Split-Path -Leaf (Get-Location)) · $tag"
  try { claude @args } finally { Remove-Item Env:HUDDLE_TAB -ErrorAction SilentlyContinue }
}
```

Then run `ch` instead of `claude`.

## How it works

Claude Code sends HTTP hooks to `127.0.0.1:47321` (local only, token-protected; if another app has that port it uses the next free one and points the hooks there). For permission prompts and questions, Agent Huddle holds the hook open until you choose. **Answer there** (or no answer within 5 minutes) hands the prompt back to the terminal, VS Code or the desktop app as usual. The hooks also pass Claude Code's `CLAUDE_CODE_ENTRYPOINT` and `TERM_PROGRAM` (and on macOS `__CFBundleIdentifier`) so the widget knows where each session runs.

## Develop

```bash
npm install
npm run dev        # run the widget with hot reload
npm test           # unit + integration tests
npm run dist       # build the installer for this OS into dist/ (or dist:win / dist:mac)
```

Releases: bump `version` in `package.json`, push, then either push a tag like `v0.2.0` or click **Run workflow** on the Release action. GitHub Actions builds the Windows installer and the macOS .dmg/.zip, then publishes them (tag + release + files) in one step.
