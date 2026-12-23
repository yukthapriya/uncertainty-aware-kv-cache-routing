import { motion } from 'framer-motion'
import { Crown, CornerDownRight } from 'lucide-react'
import type { Attempt, NodeSnapshotEntry, ScoreBreakdown, Strategy } from '../types/api'
import { TERM_LABEL, TERM_ORDER, fmtPct, fmtScore, nodeName } from '../utils/format'
import { StatusIndicator } from './StatusIndicator'
import { Badge, Meter, cx } from './ui'

export const TERM_COLOR: Record<string, string> = {
  free_kv: '#8b7cf6',
  prefix_affinity: '#0ea5c6',
  load: '#d48806',
  uncertainty_x_pressure: '#e0559a',
  stale_penalty: '#6b7591',
}

export function TermLegend({ terms = TERM_ORDER }: { terms?: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-muted">
      {terms.map((t) => (
        <span key={t} className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-sm" style={{ background: TERM_COLOR[t] }} />
          {TERM_LABEL[t]}
        </span>
      ))}
    </div>
  )
}

/**
 * Diverging bar of signed score contributions around zero.
 * Bar lengths are a visualisation scaled to `scale`; the numbers shown are actual values.
 */
export function ContributionBar({ contributions, scale }: { contributions: Record<string, number>; scale: number }) {
  const pos = TERM_ORDER.filter((t) => (contributions[t] ?? 0) > 0)
  const neg = TERM_ORDER.filter((t) => (contributions[t] ?? 0) < 0)
  const w = (v: number) => `${Math.min(100, (Math.abs(v) / scale) * 100)}%`
  const title = TERM_ORDER.filter((t) => t in contributions)
    .map((t) => `${TERM_LABEL[t]}: ${fmtScore(contributions[t])}`)
    .join('\n')
  return (
    <div className="relative h-3 w-full" title={title} aria-label={title}>
      <div className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
      <div className="absolute inset-y-0 right-1/2 left-0 flex flex-row-reverse gap-[2px] pr-[1px]">
        {neg.map((t) => (
          <div key={t} className="h-full shrink-0" style={{ width: w(contributions[t]), background: TERM_COLOR[t], borderRadius: 3 }} />
        ))}
      </div>
      <div className="absolute inset-y-0 left-1/2 right-0 flex gap-[2px] pl-[1px]">
        {pos.map((t) => (
          <div key={t} className="h-full shrink-0" style={{ width: w(contributions[t]), background: TERM_COLOR[t], borderRadius: 3 }} />
        ))}
      </div>
    </div>
  )
}

export function CandidateRanking({
  strategy,
  scores,
  snapshot,
  names,
  selected,
  attempts = [],
  compact,
}: {
  strategy: Strategy
  scores: ScoreBreakdown[]
  snapshot?: NodeSnapshotEntry[]
  names: Record<string, string>
  selected?: string | null
  attempts?: Attempt[]
  compact?: boolean
}) {
  const snap = new Map((snapshot ?? []).map((s) => [s.url, s]))
  const scale = Math.max(
    0.5,
    ...scores.flatMap((s) => {
      const c = s.contributions ?? {}
      const p = Object.values(c).filter((v) => v > 0).reduce((a, b) => a + b, 0)
      const n = Object.values(c).filter((v) => v < 0).reduce((a, b) => a + Math.abs(b), 0)
      return [p, n]
    }),
  )
  const attemptBy = new Map(attempts.map((a) => [a.node_url, a]))
  const showContrib = strategy !== 'round_robin'

  return (
    <div className="overflow-x-auto" data-testid="candidate-ranking">
      <table className="w-full min-w-[720px] text-left text-xs">
        <thead>
          <tr className="border-b border-line text-[11px] tracking-wide text-fg-subtle uppercase">
            <th className="py-2 pr-2 pl-3 font-medium">#</th>
            <th className="py-2 pr-3 font-medium">Node</th>
            <th className="py-2 pr-3 font-medium">Health</th>
            <th className="py-2 pr-3 text-right font-medium">{strategy === 'round_robin' ? 'Rotation' : 'Score'}</th>
            {showContrib && <th className="w-[26%] py-2 pr-3 font-medium">Contributions (− | +)</th>}
            <th className="py-2 pr-3 font-medium">KV util</th>
            {!compact && <th className="py-2 pr-3 text-right font-medium">Free KV</th>}
            <th className="py-2 pr-3 text-right font-medium">Active</th>
            <th className="py-2 pr-3 font-medium">Outcome</th>
          </tr>
        </thead>
        <tbody>
          {scores.map((s, i) => {
            const sn = snap.get(s.node_url)
            const att = attemptBy.get(s.node_url)
            const isSel = selected === s.node_url
            const status = sn?.status ?? (s.healthy ? 'healthy' : s.stale ? 'stale' : 'unreachable')
            return (
              <motion.tr
                key={s.node_url}
                layout
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.25, delay: i * 0.04 }}
                className={cx('border-b border-line/60 last:border-0', isSel && 'bg-violet/[0.07]')}
              >
                <td className="py-2.5 pr-2 pl-3 font-mono text-fg-subtle tabular">{i + 1}</td>
                <td className="py-2.5 pr-3">
                  <div className="flex items-center gap-1.5 font-medium text-fg">
                    {isSel && <Crown className="size-3.5 text-violet-soft" aria-label="selected" />}
                    {nodeName(s.node_url, names)}
                  </div>
                  <div className="font-mono text-[10.5px] text-fg-subtle">{s.node_url.replace(/^https?:\/\//, '')}</div>
                </td>
                <td className="py-2.5 pr-3">
                  <StatusIndicator status={status} size="sm" />
                </td>
                <td className="py-2.5 pr-3 text-right font-mono text-fg tabular">
                  {strategy === 'round_robin' ? `#${i + 1}` : s.score <= -9000 ? 'no metrics' : s.score.toFixed(4)}
                </td>
                {showContrib && (
                  <td className="py-2.5 pr-3">
                    {s.score <= -9000 ? <span className="text-fg-subtle">—</span> : <ContributionBar contributions={s.contributions ?? {}} scale={scale} />}
                  </td>
                )}
                <td className="py-2.5 pr-3">
                  <div className="flex items-center gap-2">
                    <Meter value={s.cache_pressure} className="w-16" color={s.cache_pressure > 0.8 ? '#fb923c' : '#8b7cf6'} label="KV utilisation" />
                    <span className="text-fg-muted tabular">{fmtPct(s.cache_pressure, 0)}</span>
                  </div>
                </td>
                {!compact && (
                  <td className="py-2.5 pr-3 text-right text-fg-muted tabular">
                    {sn?.metrics ? (sn.metrics.kv_unit === 'percent' ? `${100 - sn.metrics.kv_used_mb}%` : `${((sn.metrics.kv_capacity_mb - sn.metrics.kv_used_mb) / 1024).toFixed(1)} GB`) : fmtPct(s.free_kv_ratio, 0)}
                  </td>
                )}
                <td className="py-2.5 pr-3 text-right text-fg-muted tabular">{sn?.metrics?.active_requests ?? '—'}</td>
                <td className="py-2.5 pr-3">
                  {att ? (
                    att.ok ? (
                      <Badge color="#34d399">served · {att.duration_ms.toFixed(0)} ms</Badge>
                    ) : (
                      <Badge color="#f43f5e" title={att.error ?? ''}>failed {att.status_code ?? ''}</Badge>
                    )
                  ) : !s.healthy ? (
                    <span className="inline-flex items-center gap-1 text-fg-subtle"><CornerDownRight className="size-3" /> skipped</span>
                  ) : (
                    <span className="text-fg-subtle">not tried</span>
                  )}
                </td>
              </motion.tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
