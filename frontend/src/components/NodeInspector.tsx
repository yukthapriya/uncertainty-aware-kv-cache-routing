import { AnimatePresence, motion } from 'framer-motion'
import { X } from 'lucide-react'
import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { useAsync } from '../hooks/useAsync'
import { useLive, useLiveEvents } from '../hooks/useLive'
import { api } from '../services/api'
import { STRATEGY_LABEL, ago, fmtKv, fmtMs, fmtPct, fmtTime } from '../utils/format'
import { ChartTooltip, axisProps, gridProps } from './ChartTooltip'
import { StatusIndicator } from './StatusIndicator'
import { Badge, ErrorState, KV, Meter, SectionTitle, Skeleton } from './ui'

export function NodeInspector({ nodeId: idOrUrl, onClose }: { nodeId: string | null; onClose: () => void }) {
  const { overview } = useLive()
  // The API addresses nodes by name; accept a URL too.
  const nodeId = idOrUrl ? (overview?.nodes.find((n) => n.url === idOrUrl)?.name ?? idOrUrl) : null
  const { data, error, loading, reload } = useAsync(() => (nodeId ? api.node(nodeId) : Promise.resolve(null)), [nodeId])
  useLiveEvents(['nodes.snapshot', 'request.completed', 'request.fallback'], () => {
    if (nodeId) void reload()
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const m = data?.metrics
  const history = (data?.kv_history ?? []).map((h) => ({ t: fmtTime(h.ts), kv: +(h.kv_util * 100).toFixed(1), active: h.active_requests }))

  return (
    <AnimatePresence>
      {nodeId && (
        <>
          <motion.div className="fixed inset-0 z-40 bg-black/40" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} />
          <motion.aside
            role="dialog"
            aria-label="Node inspector"
            initial={{ x: 420 }}
            animate={{ x: 0 }}
            exit={{ x: 420 }}
            transition={{ type: 'tween', duration: 0.22 }}
            className="fixed top-0 right-0 z-50 flex h-screen w-[420px] max-w-full flex-col border-l border-line-strong bg-ink-850 shadow-2xl"
            data-testid="node-inspector"
          >
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div>
                <div className="text-sm font-semibold text-fg">{data?.name ?? nodeId}</div>
                <div className="font-mono text-[11px] text-fg-subtle">{data?.url}</div>
              </div>
              <button onClick={onClose} className="rounded-md p-1 text-fg-subtle hover:bg-ink-700 hover:text-fg" aria-label="Close inspector">
                <X className="size-4" />
              </button>
            </div>
            <div className="flex-1 space-y-5 overflow-y-auto p-4">
              {error && <ErrorState error={error} onRetry={reload} compact />}
              {loading && !data ? (
                <div className="space-y-3">
                  <Skeleton className="h-6 w-1/2" />
                  <Skeleton className="h-24" />
                  <Skeleton className="h-40" />
                </div>
              ) : data ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusIndicator status={data.status} />
                    <Badge color={data.backend === 'mock' ? '#fbbf24' : '#22d3ee'}>{data.backend === 'mock' ? 'mock backend' : 'vLLM'}</Badge>
                    <span className="text-[11px] text-fg-subtle">since {ago(data.status_since)}</span>
                  </div>
                  {data.last_error && <div className="rounded-md border border-crit/30 bg-crit/5 px-3 py-2 font-mono text-[11px] break-words text-[#fda4af]">{data.last_error}</div>}

                  <div>
                    <SectionTitle>KV cache & load</SectionTitle>
                    <div className="mb-2 flex items-center gap-3">
                      <Meter value={data.kv_utilization} className="h-2" color={(data.kv_utilization ?? 0) > 0.8 ? '#fb923c' : '#8b7cf6'} label="KV utilisation" />
                      <span className="w-12 text-right text-sm font-semibold tabular">{fmtPct(data.kv_utilization, 0)}</span>
                    </div>
                    <KV k="KV used / capacity" v={fmtKv(m?.kv_used_mb, m?.kv_capacity_mb, m?.kv_unit)} />
                    <KV k="Available KV" v={m ? (m.kv_unit === 'percent' ? `${data.kv_free}%` : `${((data.kv_free ?? 0) / 1024).toFixed(2)} GB`) : '—'} />
                    <KV k="Active requests" v={m?.active_requests ?? '—'} />
                    <KV k="Load ratio (active / max)" v={fmtPct(data.load_ratio, 1)} />
                    {m?.waiting_requests != null && <KV k="Waiting requests (vLLM)" v={m.waiting_requests} />}
                    {m?.prefix_cache_hit_rate != null && <KV k="Prefix-cache hit rate (vLLM)" v={fmtPct(m.prefix_cache_hit_rate)} />}
                    <KV k="Last health update" v={data.last_updated_ts ? `${fmtTime(data.last_updated_ts)} (${ago(data.last_updated_ts)})` : 'never'} />
                  </div>

                  {history.length > 1 && (
                    <div>
                      <SectionTitle>KV utilisation history (%)</SectionTitle>
                      <div className="h-32">
                        <ResponsiveContainer>
                          <AreaChart data={history} margin={{ top: 4, right: 4, left: -24, bottom: 0 }}>
                            <defs>
                              <linearGradient id="kvfill" x1="0" x2="0" y1="0" y2="1">
                                <stop offset="0%" stopColor="#8b7cf6" stopOpacity={0.35} />
                                <stop offset="100%" stopColor="#8b7cf6" stopOpacity={0} />
                              </linearGradient>
                            </defs>
                            <CartesianGrid {...gridProps} />
                            <XAxis dataKey="t" {...axisProps} minTickGap={40} />
                            <YAxis {...axisProps} domain={[0, 100]} />
                            <Tooltip content={<ChartTooltip formatter={(v) => `${v}%`} />} />
                            <Area type="monotone" dataKey="kv" name="KV util" stroke="#8b7cf6" strokeWidth={2} fill="url(#kvfill)" isAnimationActive={false} />
                          </AreaChart>
                        </ResponsiveContainer>
                      </div>
                    </div>
                  )}

                  <div>
                    <SectionTitle>Routing statistics</SectionTitle>
                    <KV k="Requests served (selections)" v={data.stats.selections} />
                    <KV k="Forward attempts" v={data.stats.attempts} />
                    <KV k="Failed attempts" v={data.stats.failures} />
                    <KV k="Observed failure ratio" v={data.stats.failure_ratio === null ? 'no attempts yet' : fmtPct(data.stats.failure_ratio)} />
                    <KV k="Health checks (failed)" v={`${data.stats.health_checks} (${data.stats.health_check_failures})`} />
                    {data.stats.last_failure && <KV k="Last failure" v={<span className="font-mono text-[10.5px]">{data.stats.last_failure.slice(0, 60)}</span>} />}
                  </div>

                  {data.simulation?.behaviour && (
                    <div>
                      <SectionTitle>Mock behaviour (simulation)</SectionTitle>
                      <KV k="Configured failure probability" v={fmtPct(data.simulation.behaviour.failure_rate, 0)} />
                      <KV k="Hard down" v={data.simulation.behaviour.down ? 'yes' : 'no'} />
                      <KV k="KV base / capacity" v={`${data.simulation.behaviour.kv_used_mb_base} / ${data.simulation.behaviour.kv_capacity_mb} MB`} />
                      <KV k="Active-request base" v={data.simulation.behaviour.active_requests_base} />
                      <KV k="Simulated latency" v={`${data.simulation.behaviour.latency_min_ms}–${data.simulation.behaviour.latency_max_ms} ms`} />
                    </div>
                  )}

                  <div>
                    <SectionTitle>Configuration</SectionTitle>
                    {Object.entries(data.config).map(([k, v]) => (
                      <KV key={k} k={k} v={String(v ?? '—')} mono />
                    ))}
                  </div>

                  <div>
                    <SectionTitle>Recent requests involving this node</SectionTitle>
                    {data.recent_requests.length === 0 ? (
                      <div className="text-xs text-fg-subtle">No requests have touched this node yet.</div>
                    ) : (
                      <div className="divide-y divide-line/60">
                        {data.recent_requests.slice(0, 12).map((r) => (
                          <Link key={r.request_id} to={`/requests/${r.request_id}`} className="flex items-center justify-between gap-2 py-1.5 text-xs hover:bg-ink-750/50">
                            <span className="flex items-center gap-2">
                              <StatusIndicator status={r.selected_node === data.url ? 'success' : 'failed'} size="sm" showLabel={false} />
                              <span className="font-mono text-[10.5px] text-fg-muted">{r.request_id.slice(0, 8)}</span>
                              <span className="text-fg-subtle">{STRATEGY_LABEL[r.strategy]}</span>
                            </span>
                            <span className="text-fg-subtle tabular">
                              {r.selected_node === data.url ? fmtMs(r.upstream_latency_ms) : 'failed here'} · {fmtTime(r.ts)}
                            </span>
                          </Link>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  )
}
