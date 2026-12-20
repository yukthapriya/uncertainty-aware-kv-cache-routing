import { motion } from 'framer-motion'
import { CheckCircle2, CircleDot, Cpu, Gauge, Lightbulb, ListOrdered, Send, Server, XCircle } from 'lucide-react'
import type { Attempt, ScoringInfo, TimelineEvent } from '../types/api'
import { fmtMs, nodeName } from '../utils/format'
import { Badge } from './ui'

const STAGE: Record<string, { label: string; icon: typeof CircleDot; color: string }> = {
  received: { label: 'Request received', icon: Send, color: '#9aa3b8' },
  node_states_read: { label: 'Node states read', icon: Server, color: '#9aa3b8' },
  uncertainty_estimated: { label: 'Uncertainty estimated', icon: Gauge, color: '#8b7cf6' },
  candidates_scored: { label: 'Candidates scored', icon: ListOrdered, color: '#8b7cf6' },
  candidate_skipped: { label: 'Candidate skipped', icon: CircleDot, color: '#fbbf24' },
  attempt_started: { label: 'Forwarding', icon: Send, color: '#22d3ee' },
  attempt_failed: { label: 'Attempt failed → fallback', icon: XCircle, color: '#f43f5e' },
  attempt_succeeded: { label: 'Upstream responded', icon: CheckCircle2, color: '#34d399' },
  completed: { label: 'Completed', icon: CheckCircle2, color: '#34d399' },
  failed: { label: 'Failed', icon: XCircle, color: '#f43f5e' },
  rejected: { label: 'Rejected', icon: XCircle, color: '#f43f5e' },
}

export function ScorerBadge({ scoring }: { scoring?: ScoringInfo | null }) {
  if (!scoring) return null
  const rust = scoring.scorer === 'rust'
  return (
    <Badge color={rust ? '#e0559a' : '#0ea5c6'} title={scoring.rust_error ? `Rust failed: ${scoring.rust_error}` : undefined}>
      <Cpu className="size-3" /> {rust ? 'Scored in Rust' : scoring.rust_attempted ? 'Python (Rust fallback)' : 'Scored in Python'}
    </Badge>
  )
}

/** Vertical execution timeline built from the router's own stage timestamps. */
export function RoutingTimeline({ timeline }: { timeline: TimelineEvent[] }) {
  if (!timeline.length) return null
  return (
    <ol className="relative space-y-0" data-testid="routing-timeline">
      {timeline.map((t, i) => {
        const s = STAGE[t.stage] ?? { label: t.stage, icon: CircleDot, color: '#9aa3b8' }
        const Icon = s.icon
        const last = i === timeline.length - 1
        return (
          <motion.li
            key={i}
            initial={{ opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ delay: i * 0.06, duration: 0.2 }}
            className="relative flex gap-3 pb-3"
          >
            {!last && <span className="absolute top-5 bottom-0 left-[9px] w-px bg-line-strong" />}
            <span className="relative z-10 mt-0.5 grid size-[19px] shrink-0 place-items-center rounded-full border border-line-strong bg-ink-800">
              <Icon className="size-3" style={{ color: s.color }} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs font-medium text-fg">{s.label}</span>
                <span className="font-mono text-[10.5px] text-fg-subtle tabular">+{t.t_ms.toFixed(2)} ms</span>
              </div>
              {t.detail && <div className="truncate text-[11px] text-fg-muted" title={t.detail}>{t.detail}</div>}
            </div>
          </motion.li>
        )
      })}
    </ol>
  )
}

/** Horizontal waterfall of forward attempts on a shared time axis. */
export function AttemptWaterfall({ attempts, total, names }: { attempts: Attempt[]; total: number; names: Record<string, string> }) {
  if (!attempts.length) return null
  const span = Math.max(total, ...attempts.map((a) => a.started_ms + a.duration_ms), 1)
  return (
    <div className="space-y-2" data-testid="attempt-waterfall">
      {attempts.map((a, i) => (
        <div key={i} className="grid grid-cols-[88px_1fr_72px] items-center gap-3 text-xs">
          <span className="truncate font-medium text-fg-muted">{nodeName(a.node_url, names)}</span>
          <div className="relative h-4 rounded bg-ink-700/60">
            <motion.div
              initial={{ width: 0 }}
              animate={{ width: `${Math.max(1.5, (a.duration_ms / span) * 100)}%` }}
              transition={{ duration: 0.5, delay: i * 0.15 }}
              className="absolute inset-y-0 rounded"
              style={{ left: `${(a.started_ms / span) * 100}%`, background: a.ok ? '#34d399cc' : '#f43f5ecc' }}
              title={a.error ?? 'ok'}
            />
          </div>
          <span className="text-right font-mono text-[11px] text-fg-muted tabular">{fmtMs(a.duration_ms)}</span>
        </div>
      ))}
      <div className="grid grid-cols-[88px_1fr_72px] gap-3 text-[10.5px] text-fg-subtle">
        <span />
        <div className="flex justify-between font-mono tabular">
          <span>0</span>
          <span>{fmtMs(span)}</span>
        </div>
        <span />
      </div>
    </div>
  )
}

export function ExplanationPanel({ lines, title = 'Why was this node selected?' }: { lines: string[]; title?: string }) {
  return (
    <div className="rounded-lg border border-violet/25 bg-violet/[0.05] p-4" data-testid="explanation">
      <div className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-fg">
        <Lightbulb className="size-4 text-violet-soft" /> {title}
      </div>
      <ul className="space-y-1.5">
        {lines.map((l, i) => (
          <li key={i} className="flex gap-2 text-[12.5px] leading-relaxed text-fg-muted">
            <span className="mt-[7px] size-1 shrink-0 rounded-full bg-violet-soft/70" />
            <span>{l}</span>
          </li>
        ))}
      </ul>
      <div className="mt-3 text-[10.5px] text-fg-subtle">Generated server-side from the scores, node snapshot and attempt log of this request — not a model summary.</div>
    </div>
  )
}
