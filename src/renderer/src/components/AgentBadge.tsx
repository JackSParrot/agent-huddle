import type { AgentKind } from '@shared/types'

const agents = {
  claude: { label: 'Claude Code', color: 'bg-orange-400/15 text-orange-300' },
  codex: { label: 'Codex', color: 'bg-sky-400/15 text-sky-300' },
  antigravity: { label: 'Antigravity', color: 'bg-violet-400/15 text-violet-300' }
} satisfies Record<AgentKind, { label: string; color: string }>

export function AgentBadge({ agent }: { agent: AgentKind }) {
  const { label, color } = agents[agent]
  return (
    <span className={`mb-0.5 inline-flex rounded px-1.5 text-[11px] leading-4 font-semibold ${color}`}>
      {label}
    </span>
  )
}
