import { motion } from 'framer-motion'
import { FlaskConical, Gauge, History, Play, Square } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { ChartTooltip, axisProps, gridProps } from '../components/ChartTooltip'
import { StatusIndicator } from '../components/StatusIndicator'
import { useToast } from '../components/Toast'
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Label, Meter, PageHeader, Segmented, Skeleton, Toggle, cx, inputCls } from '../components/ui'
import { useAsync } from '../hooks/useAsync'
import { useLive, useLiveEvents } from '../hooks/useLive'
import { api } from '../services/api'
import type { BenchmarkConfig, BenchmarkRun, BenchmarkStrategyResult, Strategy } from '../types/api'
import { CAT, STRATEGY_COLOR, STRATEGY_LABEL, fmtDateTime, fmtMs, fmtNum, nodeColor, nodeName } from '../utils/format'

const ALL: Strategy[] = ['kv_aware', 'least_loaded', 'round_robin']

function BackendBanner({ backend }: { backend: string }) {
  return backend === 'mock' ? (
    <div className="flex items-start gap-2 rounded-lg border border-warn/25 bg-warn/[0.05] px-3 py-2 text-[11.5px] text-[#fde68a]" data-testid="mock-benchmark-banner">
      <FlaskConical className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <b>Mock-node benchmark.</b> Latency here is the client-observed time for real HTTP requests through the router to mock nodes with a simulated 50–200 ms delay. It compares routing behaviour on this machine. It does not measure LLM inference performance and says nothing about production throughput.
      </span>
    </div>
  ) : (
    <div className="rounded-lg border border-cyan/25 bg-cyan/[0.05] px-3 py-2 text-[11.5px] text-cyan">vLLM backend benchmark: latencies include real model inference on the configured workers.</div>
  )
}

function ResultsView({ run, names, urls }: { run: BenchmarkRun; names: Record<string, string>; urls: string[] }) {
  const results = (run.results ?? {}) as Partial<Record<Strategy, BenchmarkStrategyResult>>
  const strategies = ALL.filter((s) => results[s])
  if (!strategies.length) return <EmptyState title="No results in this run">{run.error ?? 'The run produced no strategy results.'}</EmptyState>

  const pctRows = (['p50', 'p95', 'p99'] as const).map((p) => ({
    p: p.toUpperCase(),
    ...Object.fromEntries(strategies.map((s) => [s, results[s]![`${p}_latency_ms`]])),
  }))
  const thrRows = strategies.map((s) => ({ name: STRATEGY_LABEL[s], s, rps: results[s]!.throughput_rps ?? 0 }))
  const failRows = strategies.map((s) => ({ name: STRATEGY_LABEL[s], Failed: results[s]!.failed_requests, 'Needed fallback': results[s]!.fallback_requests }))
  const nodeUrls = Array.from(new Set(strategies.flatMap((s) => Object.keys(results[s]!.selection_distribution)))).sort((a, b) => urls.indexOf(a) - urls.indexOf(b))
  const distRows = strategies.map((s) => ({ name: STRATEGY_LABEL[s], ...Object.fromEntries(nodeUrls.map((u) => [nodeName(u, names), results[s]!.selection_distribution[u] ?? 0])) }))

  return (
    <div className="space-y-4" data-testid="benchmark-results">
      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full min-w-[860px] text-xs whitespace-nowrap">
          <thead>
            <tr className="border-b border-line bg-ink-850 text-left text-[11px] text-fg-subtle uppercase">
              {['Strategy', 'Total', 'Success', 'Failed', 'Fallback req.', 'Avg', 'P50', 'P95', 'P99', 'Throughput', 'Scorer', 'Wall time'].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {strategies.map((s) => {
              const r = results[s]!
              return (
                <tr key={s} className="border-b border-line/60 last:border-0">
                  <td className="px-3 py-2"><span className="inline-flex items-center gap-1.5 font-medium text-fg"><span className="size-2 rounded-sm" style={{ background: STRATEGY_COLOR[s] }} />{STRATEGY_LABEL[s]}</span></td>
                  <td className="px-3 py-2 tabular">{r.total_requests}</td>
                  <td className="px-3 py-2 tabular">{r.successful_requests}</td>
                  <td className={cx('px-3 py-2 tabular', r.failed_requests > 0 && 'text-crit')}>{r.failed_requests}</td>
                  <td className="px-3 py-2 tabular">{r.fallback_requests}</td>
                  <td className="px-3 py-2 tabular">{fmtMs(r.avg_latency_ms)}</td>
                  <td className="px-3 py-2 tabular">{fmtMs(r.p50_latency_ms)}</td>
                  <td className="px-3 py-2 tabular">{fmtMs(r.p95_latency_ms)}</td>
                  <td className="px-3 py-2 tabular">{fmtMs(r.p99_latency_ms)}</td>
                  <td className="px-3 py-2 tabular">{r.throughput_rps != null ? `${r.throughput_rps.toFixed(1)} req/s` : '—'}</td>
                  <td className="px-3 py-2 text-fg-muted">{Object.entries(r.scorer_distribution).map(([k, v]) => `${k} ${v}`).join(', ')}</td>
                  <td className="px-3 py-2 tabular">{r.wall_time_s.toFixed(2)} s</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Latency percentiles" subtitle="Client-observed, ms" />
          <div className="h-60 p-3">
            <ResponsiveContainer>
              <BarChart data={pctRows} margin={{ top: 8, right: 8, left: -8, bottom: 0 }} barGap={2}>
                <CartesianGrid {...gridProps} />
                <XAxis dataKey="p" {...axisProps} />
                <YAxis {...axisProps} unit=" ms" width={64} />
                <Tooltip content={<ChartTooltip formatter={(v) => fmtMs(v)} />} cursor={{ fill: '#ffffff08' }} />
                <Legend wrapperStyle={{ fontSize: 11 }} iconType="square" />
                {strategies.map((s) => (
                  <Bar key={s} dataKey={s} name={STRATEGY_LABEL[s]} fill={STRATEGY_COLOR[s]} radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card>
          <CardHeader title="Throughput" subtitle="Successful requests / wall time" />
          <div className="h-60 p-3">
            <ResponsiveContainer>
              <BarChart data={thrRows} layout="vertical" margin={{ top: 8, right: 24, left: 8, bottom: 0 }} barSize={18}>
                <CartesianGrid {...gridProps} horizontal={false} vertical />
                <XAxis type="number" {...axisProps} unit=" rps" />
                <YAxis type="category" dataKey="name" {...axisProps} width={88} />
                <Tooltip content={<ChartTooltip formatter={(v) => `${v.toFixed(2)} req/s`} />} cursor={{ fill: '#ffffff08' }} />
                <Bar dataKey="rps" name="Throughput" radius={[0, 4, 4, 0]} isAnimationActive={false} fill={CAT[0]} shape={(props: unknown) => {
                  const p = props as { x: number; y: number; width: number; height: number; payload: { s: Strategy } }
                  return <rect x={p.x} y={p.y} width={Math.max(0, p.width)} height={p.height} rx={4} fill={STRATEGY_COLOR[p.payload.s]} />
                }} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card>
          <CardHeader title="Request distribution" subtitle="Which node served each successful request" />
          <div className="h-60 p-3">
            <ResponsiveContainer>
              <BarChart data={distRows} margin={{ top: 8, right: 8, left: -16, bottom: 0 }} barSize={36}>
                <CartesianGrid {...gridProps} />
                <XAxis dataKey="name" {...axisProps} />
                <YAxis {...axisProps} allowDecimals={false} />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: '#ffffff08' }} />
                <Legend wrapperStyle={{ fontSize: 11 }} iconType="square" />
                {nodeUrls.map((u, i) => (
                  <Bar key={u} dataKey={nodeName(u, names)} stackId="n" fill={nodeColor(u, urls)} stroke="#0f1424" strokeWidth={2} radius={i === nodeUrls.length - 1 ? [4, 4, 0, 0] : 0} isAnimationActive={false} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card>
          <CardHeader title="Failures & fallbacks" subtitle="Per strategy" />
          <div className="h-60 p-3">
            <ResponsiveContainer>
              <BarChart data={failRows} margin={{ top: 8, right: 8, left: -16, bottom: 0 }} barGap={2}>
                <CartesianGrid {...gridProps} />
                <XAxis dataKey="name" {...axisProps} />
                <YAxis {...axisProps} allowDecimals={false} />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: '#ffffff08' }} />
                <Legend wrapperStyle={{ fontSize: 11 }} iconType="square" />
                <Bar dataKey="Failed" fill="#e0559a" radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
                <Bar dataKey="Needed fallback" fill="#d48806" radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      </div>
    </div>
  )
}

export default function Benchmarks() {
  const { overview } = useLive()
  const toast = useToast()
  const meta = useAsync(() => api.workloads(), [])
  const runs = useAsync(() => api.benchmarks(), [])
  const names = Object.fromEntries((overview?.nodes ?? []).map((n) => [n.url, n.name]))
  const urls = (overview?.nodes ?? []).map((n) => n.url)

  const [cfg, setCfg] = useState<BenchmarkConfig>({ strategies: [...ALL], requests: 60, concurrency: 8, workload: 'default', failure: null, isolate_strategies: true })
  const [failureOn, setFailureOn] = useState(false)
  const [starting, setStarting] = useState(false)
  const [progress, setProgress] = useState<{ strategy: string | null; completed: number; total: number } | null>(null)
  const [selected, setSelected] = useState<string | null>(null)

  const current = runs.data?.current?.status === 'running' ? runs.data.current : null
  useEffect(() => {
    if (current?.progress) setProgress(current.progress)
  }, [current?.run_id]) // eslint-disable-line react-hooks/exhaustive-deps

  useLiveEvents(['benchmark.progress'], (e) => setProgress(e.data as never))
  useLiveEvents(['benchmark.started', 'benchmark.strategy_completed'], () => void runs.reload())
  useLiveEvents(['benchmark.completed'], (e) => {
    const d = e.data as { run_id: string; status: string; error?: string }
    setProgress(null)
    setSelected(d.run_id)
    void runs.reload()
    toast(d.status === 'completed' ? 'success' : 'error', `Benchmark ${d.status}`, d.error ?? undefined)
  })

  useEffect(() => {
    if (!failureOn) setCfg((c) => ({ ...c, failure: null }))
    else if (!cfg.failure && urls.length) setCfg((c) => ({ ...c, failure: { node_url: urls[1] ?? urls[0], mode: 'failure_rate', failure_rate: 0.5 } }))
  }, [failureOn, urls.length]) // eslint-disable-line react-hooks/exhaustive-deps

  async function start() {
    setStarting(true)
    try {
      const run = await api.startBenchmark(cfg)
      setProgress(run.progress ?? null)
      toast('info', 'Benchmark started', `${cfg.requests} requests × ${cfg.strategies.length} strategies`)
      void runs.reload()
    } catch (e) {
      toast('error', 'Could not start benchmark', (e as Error).message)
    } finally {
      setStarting(false)
    }
  }

  const completed = (runs.data?.runs ?? []).filter((r) => r.results && Object.keys(r.results).length)
  const shown = completed.find((r) => r.run_id === selected) ?? completed[0]
  const historyRows = useMemo(
    () =>
      completed
        .slice()
        .reverse()
        .map((r, i) => ({ run: `#${i + 1}`, ...Object.fromEntries(ALL.map((s) => [s, (r.results as Record<string, BenchmarkStrategyResult> | null)?.[s]?.p95_latency_ms ?? null])) })),
    [completed],
  )
  const limits = meta.data?.limits ?? { max_requests: 500, max_concurrency: 32 }
  const running = !!progress || !!current

  return (
    <div>
      <PageHeader
        title="Benchmark Laboratory"
        description="Runs the repository's benchmark core (kv_router/benchmarking.py, the same code as benchmark.py) from inside the router: real HTTP requests to /generate, one strategy after another, with live progress."
      />
      {meta.data && <div className="mb-4"><BackendBanner backend={meta.data.backend} /></div>}

      <div className="grid gap-4 xl:grid-cols-[360px_1fr]">
        <Card className="h-fit">
          <CardHeader title="Configure run" icon={<Gauge className="size-3.5" />} />
          <div className="space-y-4 p-4">
            {meta.error && <ErrorState error={meta.error} onRetry={meta.reload} compact />}
            <div>
              <Label>Strategies</Label>
              <div className="flex flex-wrap gap-1.5">
                {ALL.map((s) => {
                  const on = cfg.strategies.includes(s)
                  return (
                    <button
                      key={s}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setCfg((c) => ({ ...c, strategies: on ? c.strategies.filter((x) => x !== s) : ALL.filter((x) => x === s || c.strategies.includes(x)) }))}
                      className={cx('flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium', on ? 'border-line-strong bg-ink-700 text-fg' : 'border-line text-fg-subtle')}
                    >
                      <span className="size-2 rounded-sm" style={{ background: on ? STRATEGY_COLOR[s] : '#3a4566' }} />
                      {STRATEGY_LABEL[s]}
                    </button>
                  )
                })}
              </div>
            </div>
            <div>
              <Label hint={`${cfg.requests} per strategy`}>Request count</Label>
              <input type="range" min={5} max={limits.max_requests} step={5} value={cfg.requests} onChange={(e) => setCfg({ ...cfg, requests: +e.target.value })} className="w-full" aria-label="request count" />
            </div>
            <div>
              <Label hint={cfg.concurrency}>Concurrency</Label>
              <input type="range" min={1} max={limits.max_concurrency} value={cfg.concurrency} onChange={(e) => setCfg({ ...cfg, concurrency: +e.target.value })} className="w-full" aria-label="concurrency" />
            </div>
            <div>
              <Label htmlFor="wl">Prompt workload</Label>
              <select id="wl" value={cfg.workload} onChange={(e) => setCfg({ ...cfg, workload: e.target.value })} className={inputCls}>
                {(meta.data?.workloads ?? [{ id: 'default', label: 'Original benchmark prompts', description: '' }]).map((w) => (
                  <option key={w.id} value={w.id}>{w.label}</option>
                ))}
              </select>
              <div className="mt-1 text-[11px] text-fg-subtle">{meta.data?.workloads.find((w) => w.id === cfg.workload)?.description}</div>
            </div>
            <div className="rounded-lg border border-line p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-fg-muted">Failure condition</span>
                <Toggle checked={failureOn} onChange={setFailureOn} label="failure condition" disabled={meta.data ? !meta.data.failure_injection_available : false} />
              </div>
              {failureOn && cfg.failure && (
                <div className="mt-3 space-y-3">
                  <select value={cfg.failure.node_url} onChange={(e) => setCfg({ ...cfg, failure: { ...cfg.failure!, node_url: e.target.value } })} className={inputCls} aria-label="failure node">
                    {urls.map((u) => <option key={u} value={u}>{nodeName(u, names)}</option>)}
                  </select>
                  <Segmented size="sm" value={cfg.failure.mode} onChange={(m) => setCfg({ ...cfg, failure: { ...cfg.failure!, mode: m } })} options={[{ value: 'failure_rate', label: 'Failure probability' }, { value: 'down', label: 'Hard down' }]} />
                  {cfg.failure.mode === 'failure_rate' && (
                    <div>
                      <Label hint={`${Math.round(cfg.failure.failure_rate * 100)}%`}>Probability</Label>
                      <input type="range" min={0.05} max={1} step={0.05} value={cfg.failure.failure_rate} onChange={(e) => setCfg({ ...cfg, failure: { ...cfg.failure!, failure_rate: +e.target.value } })} className="w-full" aria-label="failure probability" />
                    </div>
                  )}
                  <div className="text-[10.5px] text-fg-subtle">Applied before the run and restored afterwards.</div>
                </div>
              )}
            </div>
            <div className="flex items-center justify-between text-xs text-fg-muted">
              <span title="Clear degrade windows and re-poll nodes before each strategy">Isolate strategies</span>
              <Toggle checked={cfg.isolate_strategies} onChange={(v) => setCfg({ ...cfg, isolate_strategies: v })} label="isolate strategies" />
            </div>
            {running ? (
              <Button variant="danger" className="w-full" icon={<Square className="size-3.5" />} onClick={() => api.cancelBenchmark().then(() => toast('info', 'Cancelling benchmark…'))}>
                Cancel run
              </Button>
            ) : (
              <Button variant="primary" className="w-full" loading={starting} disabled={!cfg.strategies.length} icon={<Play className="size-3.5" />} onClick={start} data-testid="start-benchmark">
                Run benchmark
              </Button>
            )}
          </div>
        </Card>

        <div className="min-w-0 space-y-4">
          {progress && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <Card className="p-4" data-testid="benchmark-progress">
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-medium text-fg">Running{progress.strategy ? ` · ${STRATEGY_LABEL[progress.strategy as Strategy]}` : ''}</span>
                  <span className="text-fg-muted tabular">{progress.completed} / {progress.total} requests</span>
                </div>
                <Meter value={progress.completed / Math.max(1, progress.total)} className="h-2" label="benchmark progress" />
              </Card>
            </motion.div>
          )}
          <Card>
            <CardHeader
              title={shown ? `Results · ${fmtDateTime(shown.created_ts)}` : 'Results'}
              subtitle={shown ? `${shown.config.requests} req/strategy · concurrency ${shown.config.concurrency} · workload ${shown.config.workload}${shown.config.failure ? ` · failure on ${nodeName(shown.config.failure.node_url, names)} (${shown.config.failure.mode === 'down' ? 'down' : `${Math.round(shown.config.failure.failure_rate * 100)}%`})` : ''}` : undefined}
              right={shown && <><Badge color={shown.backend === 'mock' ? '#fbbf24' : '#22d3ee'}>{shown.backend} backend</Badge><StatusIndicator status={shown.status === 'completed' ? 'success' : 'failed'} size="sm" /></>}
            />
            <div className="p-4">
              {runs.error && <ErrorState error={runs.error} onRetry={runs.reload} />}
              {runs.loading && !runs.data ? <Skeleton className="h-72" /> : shown ? <ResultsView run={shown} names={names} urls={urls} /> : (
                <EmptyState title="No benchmark runs yet" icon={<Gauge className="size-4" />}>Configure a run on the left. Results are stored in SQLite and listed below.</EmptyState>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader title="Benchmark history" subtitle="P95 latency per strategy across completed runs" icon={<History className="size-3.5" />} />
            {completed.length > 1 && (
              <div className="h-48 p-3">
                <ResponsiveContainer>
                  <LineChart data={historyRows} margin={{ top: 8, right: 12, left: -8, bottom: 0 }}>
                    <CartesianGrid {...gridProps} />
                    <XAxis dataKey="run" {...axisProps} />
                    <YAxis {...axisProps} unit=" ms" width={64} />
                    <Tooltip content={<ChartTooltip formatter={(v) => fmtMs(v)} />} />
                    <Legend wrapperStyle={{ fontSize: 11 }} iconType="plainline" />
                    {ALL.map((s) => (
                      <Line key={s} dataKey={s} name={STRATEGY_LABEL[s]} stroke={STRATEGY_COLOR[s]} strokeWidth={2} dot={{ r: 4, strokeWidth: 2, stroke: '#0f1424' }} connectNulls isAnimationActive={false} />
                    ))}
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
            <ul className="divide-y divide-line/60">
              {(runs.data?.runs ?? []).map((r) => (
                <li key={r.run_id}>
                  <button onClick={() => setSelected(r.run_id)} className={cx('flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs hover:bg-ink-750/40', shown?.run_id === r.run_id && 'bg-violet/[0.06]')}>
                    <span className="flex items-center gap-2">
                      <StatusIndicator status={r.status === 'completed' ? 'success' : r.status === 'running' ? 'unknown' : 'failed'} size="sm" showLabel={false} />
                      <span className="text-fg">{fmtDateTime(r.created_ts)}</span>
                      <Badge color={r.backend === 'mock' ? '#fbbf24' : '#22d3ee'}>{r.backend}</Badge>
                      <span className="text-fg-subtle">{r.config.strategies.map((s) => STRATEGY_LABEL[s]).join(', ')}</span>
                    </span>
                    <span className="text-fg-muted tabular">
                      {fmtNum(r.config.requests)} × {r.config.strategies.length} · c={r.config.concurrency} · {r.status}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  )
}
