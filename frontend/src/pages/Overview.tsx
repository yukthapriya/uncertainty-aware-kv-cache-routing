import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  GitBranch,
  Gauge,
  HeartPulse,
  Layers,
  Route,
  Timer,
  Waves,
  XCircle,
} from 'lucide-react'
import { Link } from 'react-router-dom'
import { Bar, BarChart, CartesianGrid, Cell, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { ChartTooltip, axisProps, gridProps } from '../components/ChartTooltip'
import { LatencyChart } from '../components/LatencyChart'
import { MetricCard } from '../components/MetricCard'
import { StatusIndicator } from '../components/StatusIndicator'
import { Badge, Card, CardHeader, EmptyState, ErrorState, Meter, PageHeader, Skeleton } from '../components/ui'
import { useLive } from '../hooks/useLive'
import type { LiveEvent, NodeStatus, Strategy } from '../types/api'
import {
  STATUS_COLOR,
  STRATEGY_COLOR,
  STRATEGY_LABEL,
  fmtDuration,
  fmtMs,
  fmtNum,
  fmtPct,
  fmtTime,
  nodeColor,
  nodeName,
} from '../utils/format'

export function eventLine(e: LiveEvent, names: Record<string, string>): { text: string; tone: 'ok' | 'warn' | 'crit' | 'info' } {
  const d = e.data as Record<string, unknown>
  switch (e.type) {
    case 'request.completed':
      return {
        text: `${STRATEGY_LABEL[d.strategy as Strategy] ?? d.strategy} → ${nodeName(d.selected_node as string, names)}${d.fallback ? ' (after fallback)' : ''} · ${fmtMs(d.router_latency_ms as number)}${d.scorer ? ` · ${d.scorer}` : ''}`,
        tone: d.fallback ? 'warn' : 'ok',
      }
    case 'request.failed':
      return { text: `Request failed: ${d.error}`, tone: 'crit' }
    case 'request.fallback':
      return { text: `Attempt on ${nodeName(d.failed_node as string, names)} failed → trying next candidate`, tone: 'warn' }
    case 'node.health_changed':
      return { text: `${d.node_name}: ${d.from} → ${d.to}`, tone: d.to === 'healthy' ? 'ok' : 'crit' }
    case 'rust.circuit_opened':
      return { text: `Rust circuit opened after ${d.consecutive_failures} failure(s): Python scoring for ${d.cooldown_s}s`, tone: 'crit' }
    case 'rust.circuit_closed':
      return { text: `Rust circuit closed (${d.reason})`, tone: 'ok' }
    case 'rust.status_changed':
      return { text: `Rust scorer ${d.from} → ${d.to}`, tone: d.to === 'up' ? 'ok' : 'crit' }
    case 'simulation.node_updated':
      return { text: `Simulation: ${nodeName(d.node_url as string, names)} ${JSON.stringify(d.changes)}`, tone: 'info' }
    case 'simulation.reset':
      return { text: 'Simulation reset — all mock nodes restored', tone: 'info' }
    case 'simulation.burst_completed':
      return { text: `Burst: ${d.succeeded}/${d.count} succeeded, ${d.fallbacks} with fallback`, tone: 'info' }
    case 'benchmark.started':
      return { text: 'Benchmark started', tone: 'info' }
    case 'benchmark.completed':
      return { text: `Benchmark ${d.status}`, tone: d.status === 'completed' ? 'ok' : 'crit' }
    case 'config.updated':
      return { text: `Config updated: ${Object.keys((d.changed as object) ?? {}).join(', ')}`, tone: 'info' }
    default:
      return { text: e.type, tone: 'info' }
  }
}

const TONE = { ok: '#34d399', warn: '#fb923c', crit: '#f43f5e', info: '#8b7cf6' }

/** Internal/high-frequency events that are not shown in human-facing feeds. */
const HIDDEN = new Set(['request.started', 'routing.decision', 'benchmark.progress', 'benchmark.strategy_completed', 'nodes.snapshot', 'test.event'])

export function EventFeed({ events: all, names, max = 14 }: { events: LiveEvent[]; names: Record<string, string>; max?: number }) {
  const events = all.filter((e) => !HIDDEN.has(e.type))
  if (!events.length) return <EmptyState title="No events yet">Routing decisions, health transitions and simulation actions appear here as they happen.</EmptyState>
  return (
    <ul className="divide-y divide-line/60" data-testid="event-feed">
      {events.slice(0, max).map((e) => {
        const { text, tone } = eventLine(e, names)
        const rid = (e.data as { request_id?: string }).request_id
        return (
          <li key={e.seq} className="flex items-start gap-2.5 px-4 py-2 text-xs">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full" style={{ background: TONE[tone] }} />
            <span className="min-w-0 flex-1 text-fg-muted">
              {rid && (e.type === 'request.completed' || e.type === 'request.failed') ? (
                <Link to={`/requests/${rid}`} className="hover:text-fg">{text}</Link>
              ) : (
                text
              )}
            </span>
            <span className="shrink-0 font-mono text-[10.5px] text-fg-subtle tabular">{fmtTime(e.ts)}</span>
          </li>
        )
      })}
    </ul>
  )
}

export default function Overview() {
  const { overview: o, overviewError, events, refresh } = useLive()
  const loading = !o
  const names = Object.fromEntries((o?.nodes ?? []).map((n) => [n.url, n.name]))
  const urls = (o?.nodes ?? []).map((n) => n.url)
  const r = o?.router
  const hasTraffic = (r?.requests_attempted ?? 0) > 0

  const activity = (o?.timeseries ?? []).map((b) => ({ t: fmtTime(b.ts), Succeeded: b.succeeded, Failed: b.failed, Fallbacks: b.fallbacks }))
  const kvByNode = (o?.nodes ?? []).map((n) => ({ name: n.name, url: n.url, kv: n.kv_utilization === null ? 0 : +(n.kv_utilization * 100).toFixed(1), known: n.kv_utilization !== null }))
  const strategyRows = (['kv_aware', 'least_loaded', 'round_robin'] as Strategy[]).map((s) => ({ s, name: STRATEGY_LABEL[s], value: o?.strategy_distribution[s] ?? 0 }))
  const selectionRows = Object.entries(r?.selected_per_node ?? {}).map(([url, v]) => ({ url, name: names[url] ?? url, value: v }))
  // Routing-event feed (exclude high-frequency progress/snapshot events)
  const feed = events.length ? events : (o?.recent_events ?? []).slice().reverse()

  return (
    <div>
      <PageHeader
        title="System Overview"
        description="Live state of the router, the Rust scorer and every inference node. Every number on this page comes from the router's API; it updates via WebSocket events."
        right={
          o && (
            <Badge color={o.backend_mode === 'mock' ? '#fbbf24' : '#22d3ee'}>
              {o.backend_mode === 'mock' ? 'Mock inference nodes — synthetic metrics & responses' : `${o.backend_mode} backend`}
            </Badge>
          )
        }
      />
      {overviewError && !o && <ErrorState error={overviewError} onRetry={refresh} />}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">
        <MetricCard testId="metric-total" label="Total requests" icon={<Activity className="size-3.5" />} loading={loading} value={fmtNum(r?.requests_attempted)} sub="routed + failed since start" accent="#8b7cf6" />
        <MetricCard testId="metric-success" label="Successful" icon={<CheckCircle2 className="size-3.5" />} loading={loading} value={fmtNum(r?.requests_succeeded)} sub={r?.success_rate != null ? `${fmtPct(r.success_rate)} success rate` : 'no requests yet'} />
        <MetricCard testId="metric-failed" label="Failed" icon={<XCircle className="size-3.5" />} loading={loading} value={fmtNum(r?.requests_failed)} sub="503 to client" />
        <MetricCard testId="metric-fallbacks" label="Fallbacks" icon={<GitBranch className="size-3.5" />} loading={loading} value={fmtNum(r?.fallbacks_total)} sub={`${fmtNum(r?.fallback_requests)} requests needed one`} />
        <MetricCard label="Avg routing latency" icon={<Timer className="size-3.5" />} loading={loading} value={hasTraffic ? fmtMs(r?.avg_router_latency_ms) : '—'} sub={r?.latency_percentiles.p95 != null ? `p50 ${fmtMs(r.latency_percentiles.p50)} · p95 ${fmtMs(r.latency_percentiles.p95)}` : 'end-to-end inside router'} />
        <MetricCard label="Avg upstream latency" icon={<Waves className="size-3.5" />} loading={loading} value={hasTraffic ? fmtMs(r?.avg_upstream_latency_ms) : '—'} sub="successful attempt only" />
        <MetricCard label="Avg uncertainty" icon={<Gauge className="size-3.5" />} loading={loading} value={hasTraffic ? r?.avg_uncertainty.toFixed(3) : '—'} sub="heuristic estimator, 0–1" />
        <MetricCard testId="metric-healthy" label="Healthy nodes" icon={<HeartPulse className="size-3.5" />} loading={loading} value={`${o?.cluster.healthy ?? 0} / ${o?.cluster.total ?? 0}`} sub={o?.cluster.last_poll_ts ? `polled ${fmtTime(o.cluster.last_poll_ts)}` : 'awaiting first poll'} accent="#34d399" />
        <MetricCard label="Unhealthy nodes" icon={<AlertTriangle className="size-3.5" />} loading={loading} value={fmtNum(o?.cluster.unhealthy)} sub={Object.entries(o?.cluster.by_status ?? {}).filter(([k]) => k !== 'healthy').map(([k, v]) => `${v} ${k}`).join(' · ') || 'none'} accent={o?.cluster.unhealthy ? '#f43f5e' : undefined} />
        <MetricCard label="Mean KV utilisation" icon={<Database className="size-3.5" />} loading={loading} value={fmtPct(o?.cluster.mean_kv_utilization)} sub="across healthy nodes" />
        <MetricCard label="Active requests" icon={<Layers className="size-3.5" />} loading={loading} value={fmtNum(r?.active_requests)} sub={`in flight in router · up ${o ? fmtDuration(r!.uptime_seconds) : '—'}`} />
        <MetricCard
          label="Routing & scorer"
          icon={<Cpu className="size-3.5" />}
          loading={loading}
          value={<span className="text-[17px]">{o ? STRATEGY_LABEL[o.default_strategy] : '—'}</span>}
          sub={o ? `Rust ${o.rust.status}${o.rust.status === 'up' ? ` · ${o.rust.calls_ok} calls` : ''} · ${o.rust_fallbacks} Python fallbacks` : ''}
          accent={o?.rust.status === 'up' ? '#e0559a' : undefined}
        />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title="Request activity" subtitle="Requests per 5-second bucket, by outcome" icon={<Activity className="size-3.5" />} />
          <div className="p-3">
            {loading ? (
              <Skeleton className="h-[220px]" />
            ) : !activity.length ? (
              <EmptyState title="No traffic yet" action={<Link to="/playground" className="text-xs text-violet-soft hover:underline">Send a request from the Playground →</Link>}>
                The router has not received any requests since it started.
              </EmptyState>
            ) : (
              <div className="h-[220px]">
                <ResponsiveContainer>
                  <BarChart data={activity} margin={{ top: 8, right: 8, left: -16, bottom: 0 }} barCategoryGap={2}>
                    <CartesianGrid {...gridProps} />
                    <XAxis dataKey="t" {...axisProps} minTickGap={48} />
                    <YAxis {...axisProps} allowDecimals={false} />
                    <Tooltip content={<ChartTooltip />} cursor={{ fill: '#ffffff08' }} />
                    <Legend wrapperStyle={{ fontSize: 11, color: '#9aa3b8' }} iconType="square" />
                    <Bar dataKey="Succeeded" stackId="a" fill="#8b7cf6" maxBarSize={28} isAnimationActive={false} />
                    <Bar dataKey="Failed" stackId="a" fill="#e0559a" maxBarSize={28} radius={[3, 3, 0, 0]} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="Node health" subtitle="Current status from the health poller" icon={<HeartPulse className="size-3.5" />} right={<Link to="/topology" className="text-[11px] text-violet-soft hover:underline">Topology →</Link>} />
          <div className="space-y-2.5 p-4">
            {loading ? (
              <Skeleton className="h-28" />
            ) : (
              <>
                <div className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full" aria-label="Health distribution">
                  {(Object.entries(o!.cluster.by_status) as [NodeStatus, number][]).map(([k, v]) => (
                    <div key={k} style={{ flex: v, background: STATUS_COLOR[k] }} title={`${v} ${k}`} />
                  ))}
                </div>
                {o!.nodes.map((n) => (
                  <div key={n.url} className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-2">
                      <span className="size-2 rounded-sm" style={{ background: nodeColor(n.url, urls) }} />
                      <span className="font-medium text-fg">{n.name}</span>
                    </span>
                    <StatusIndicator status={n.status} size="sm" />
                  </div>
                ))}
              </>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="KV-cache utilisation by node" subtitle="Latest polled value; ▲ ≥ 80%" icon={<Database className="size-3.5" />} />
          <div className="space-y-3 p-4">
            {loading ? (
              <Skeleton className="h-28" />
            ) : (
              kvByNode.map((n) => (
                <div key={n.url}>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="flex items-center gap-2 font-medium text-fg">
                      <span className="size-2 rounded-sm" style={{ background: nodeColor(n.url, urls) }} />
                      {n.name}
                    </span>
                    <span className="text-fg-muted tabular">{n.known ? `${n.kv}%${n.kv >= 80 ? ' ▲' : ''}` : 'no data'}</span>
                  </div>
                  <Meter value={n.kv / 100} color={n.kv >= 80 ? '#fb923c' : nodeColor(n.url, urls)} label={`${n.name} KV utilisation`} />
                </div>
              ))
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="Routing strategy distribution" subtitle="Requests per strategy since start" icon={<Route className="size-3.5" />} />
          <div className="p-3">
            {loading ? (
              <Skeleton className="h-40" />
            ) : !hasTraffic ? (
              <EmptyState title="No routed requests" />
            ) : (
              <div className="h-40">
                <ResponsiveContainer>
                  <BarChart data={strategyRows} layout="vertical" margin={{ top: 0, right: 24, left: 8, bottom: 0 }} barSize={14}>
                    <XAxis type="number" {...axisProps} allowDecimals={false} />
                    <YAxis type="category" dataKey="name" {...axisProps} width={84} />
                    <Tooltip content={<ChartTooltip />} cursor={{ fill: '#ffffff08' }} />
                    <Bar dataKey="value" name="Requests" radius={[0, 4, 4, 0]} isAnimationActive={false}>
                      {strategyRows.map((row) => (
                        <Cell key={row.s} fill={STRATEGY_COLOR[row.s]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="Outcomes & node selection" subtitle="Success vs failure, and which node served" icon={<CheckCircle2 className="size-3.5" />} />
          <div className="space-y-4 p-4">
            {loading ? (
              <Skeleton className="h-36" />
            ) : !hasTraffic ? (
              <EmptyState title="No outcomes yet" />
            ) : (
              <>
                <div>
                  <div className="mb-1.5 flex justify-between text-xs text-fg-muted">
                    <span>Succeeded {r!.requests_succeeded}</span>
                    <span>Failed {r!.requests_failed}</span>
                  </div>
                  <div className="flex h-2.5 gap-[2px] overflow-hidden rounded-full">
                    <div style={{ flex: r!.requests_succeeded || 0.0001, background: '#34d399' }} />
                    {r!.requests_failed > 0 && <div style={{ flex: r!.requests_failed, background: '#f43f5e' }} />}
                  </div>
                </div>
                <div className="space-y-2">
                  {selectionRows.map((row) => (
                    <div key={row.url} className="grid grid-cols-[64px_1fr_40px] items-center gap-2 text-xs">
                      <span className="font-medium text-fg">{row.name}</span>
                      <Meter value={row.value / Math.max(1, r!.requests_succeeded)} color={nodeColor(row.url, urls)} label={`${row.name} share`} />
                      <span className="text-right text-fg-muted tabular">{row.value}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </Card>

        <Card className="xl:col-span-2">
          <CardHeader title="Latency trend" subtitle="Average per 5-second bucket (successful requests)" icon={<Timer className="size-3.5" />} />
          <div className="p-3">
            {loading ? <Skeleton className="h-[220px]" /> : !activity.length ? <EmptyState title="No latency samples yet" /> : <LatencyChart data={o!.timeseries} />}
          </div>
        </Card>

        <Card>
          <CardHeader title="Recent routing events" subtitle="Live from /ws/events" icon={<Waves className="size-3.5" />} />
          <div className="max-h-[260px] overflow-y-auto">
            <EventFeed events={feed} names={names} />
          </div>
        </Card>
      </div>
    </div>
  )
}
