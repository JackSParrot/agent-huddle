import { motion } from 'motion/react'
import type { DiffLine, PendingView } from '@shared/types'

export function Btn({
  children,
  primary,
  disabled,
  title,
  onClick
}: {
  children: React.ReactNode
  primary?: boolean
  disabled?: boolean
  title?: string
  onClick(): void
}) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      title={title}
      className={`no-drag h-7 max-w-full truncate rounded-full px-3 text-[12px] font-semibold transition-colors disabled:opacity-40 ${
        primary ? 'bg-lime text-black hover:bg-[#e2ff5a]' : 'bg-line text-ink hover:bg-[#34353c]'
      }`}
    >
      {children}
    </button>
  )
}

const basename = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

const LINE_STYLE: Record<DiffLine['kind'], string> = {
  del: 'bg-[#3a1d20] text-[#ffb4b4]',
  add: 'bg-[#1b3322] text-[#b6f5c4]',
  sep: 'h-1.5',
  more: 'text-faint italic'
}
const MARK: Record<DiffLine['kind'], string> = { del: '-', add: '+', sep: '', more: '' }

function Diff({ file, lines }: { file?: string; lines: DiffLine[] }) {
  return (
    <div>
      {file && (
        <div className="mb-1 truncate font-mono text-[11px] text-muted" title={file}>
          {basename(file)}
        </div>
      )}
      <div className="max-h-48 overflow-auto rounded-md font-mono text-[11px] leading-4 select-text">
        {lines.map((l, i) => (
          <div key={i} className={`px-1.5 break-all whitespace-pre-wrap ${LINE_STYLE[l.kind]}`}>
            {MARK[l.kind] && <span className="mr-1.5 opacity-60 select-none">{MARK[l.kind]}</span>}
            {l.text || (l.kind === 'sep' ? '' : ' ')}
          </div>
        ))}
      </div>
    </div>
  )
}

export function PermissionPanel({ pending }: { pending: PendingView }) {
  const api = window.huddle
  const decide = (kind: 'allow' | 'deny' | 'defer') => api?.decide(pending.id, { kind })
  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: 'auto' }}
      className="overflow-hidden px-3 pb-3"
    >
      <div className="rounded-lg bg-panel p-2.5">
        {pending.diff ? (
          <Diff file={pending.file} lines={pending.diff} />
        ) : (
          <pre className="max-h-24 overflow-auto font-mono text-[11.5px] leading-4 break-all whitespace-pre-wrap text-ink/90 select-text">
            {pending.summary}
          </pre>
        )}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          <Btn primary onClick={() => decide('allow')}>Allow</Btn>
          <Btn onClick={() => decide('deny')}>Deny</Btn>
          <Btn onClick={() => decide('defer')}>Answer there</Btn>
        </div>
        {!!pending.suggestions?.length && (
          <div className="mt-1.5 flex flex-col items-start gap-1.5">
            {pending.suggestions.map((label, i) => (
              <Btn key={i} title={label} onClick={() => api?.decide(pending.id, { kind: 'allow', always: i })}>
                {label}
              </Btn>
            ))}
          </div>
        )}
      </div>
    </motion.div>
  )
}
