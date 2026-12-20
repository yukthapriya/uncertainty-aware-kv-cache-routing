import { AnimatePresence, motion } from 'framer-motion'
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FlaskConical,
  Loader2,
  Play,
  Power,
  PowerOff,
  RotateCcw,
  ShieldAlert,
  Zap,
} from 'lucide-react'
import { useState } from 'react'
import { CandidateRanking } from '../components/CandidateRanking'
import { AttemptWaterfall, ExplanationPanel } from '../components/RoutingTrace'
import { StatusIndicator } from '../components/StatusIndicator'
import { useToast } from '../components/Toast'
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, KV, Label, Meter, PageHeader, Segmented, Skeleton, Toggle, cx, inputCls } from '../components/ui'
import { useAsync } from '../hooks/useAsync'
import { useLive, useLiveEvents } from '../hooks/useLive'
import { api } from '../services/api'
import type { GenerateResponse, MockBehaviour, NodeInfo, Overview, RequestTrace, SimulationNodeState, Strategy } from '../types/api'
import { STRATEGY_LABEL, fmtMs, fmtPct, nodeName } from '../utils/format'
import { EventFeed } from './Overview'

/* ------------------------------------------------------------------ */
/* Node control card                                                    */
/* ------------------------------------------------------------------ */
function NodeControl({ sim, node, onChanged }: { sim: SimulationNodeState; node?: NodeInfo; onChanged: () => void }) {
  const toast = useToast()
  const b = sim.behaviour
  const [busy, setBusy] = useState<string | null>(null)
  const [fr, setFr] = useState(b?.failure_rate ?? 0)
  const [kv, setKv] = useState(b?.kv_used_mb_base ?? 0)
  const [cap, setCap] = useState(b?.kv_capacity_mb ?? 8192)
  const [load, setLoad] = useState(b?.active_requests_base ?? 0)
  const id = sim.name

  async function act(label: string, fn: () => Promise<unknown>, msg: string) {
    setBusy(label)
    try {
      await fn()
      toast('success', msg)
      onChanged()
    } catch (e) {
      toast('error', `${label} failed`, (e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const patch = (p: Partial<MockBehaviour>, msg: string) => act('Update', () => api.patchNode(id, p), msg)

  if (!sim.reachable || !b) {
    return (
      <Card className="p-4">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">{sim.name}</span>
          <Badge color="#f43f5e">admin API unreachable</Badge>
        </div>
        <div className="mt-2 font-mono text-[11px] text-fg-subtle">{sim.error}</div>
      </Card>
    )
  }

  return (
    <Card className={cx('overflow-hidden', b.down && 'border-crit/40')} data-testid={`sim-node-${sim.name}`}>
      <div className="flex items-start justify-between gap-2 border-b border-line/70 px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-fg">{sim.name}</div>
          <div className="font-mono text-[10.5px] text-fg-subtle">{sim.url}</div>
        </div>
        <div className="flex flex-col items-end gap-1">
          {node && <StatusIndicator status={node.status} size="sm" />}
          <span className="text-[10.5px] text-fg-subtle">KV {fmtPct(node?.kv_utilization, 0)} · active {node?.metrics?.active_requests ?? '—'}</span>
        </div>
      </div>
      <div className="space-y-3.5 p-4">
        <div className="flex gap-2">
          {b.down ? (
            <Button size="sm" variant="primary" icon={<Power className="size-3.5" />} loading={busy === 'Restore'} onClick={() => act('Restore', () => api.restoreNode(id), `${id} restored`)} className="flex-1">
              Restore node
            </Button>
          ) : (
            <Button size="sm" variant="danger" icon={<PowerOff className="size-3.5" />} loading={busy === 'Disable'} onClick={() => act('Disable', () => api.disableNode(id), `${id} is now hard-down`)} className="flex-1">
              Disable (hard down)
            </Button>
          )}
          <Button size="sm" icon={<RotateCcw className="size-3.5" />} loading={busy === 'Heal'} onClick={() => act('Heal', () => api.restoreNode(id), `${id} healed`)} title="down=false, failure rate 0">
            Heal
          </Button>
        </div>

        <div>
          <Label hint={`${Math.round(fr * 100)}% of /generate calls fail`}>Failure probability</Label>
          <div className="flex items-center gap-2">
            <input type="range" min={0} max={1} step={0.05} value={fr} onChange={(e) => setFr(+e.target.value)} className="flex-1" aria-label={`${id} failure probability`} />
            <Button size="sm" icon={<Zap className="size-3" />} onClick={() => act('Inject', () => api.injectFailure(id, fr), `${id} failure probability → ${Math.round(fr * 100)}%`)} loading={busy === 'Inject'}>
              Apply
            </Button>
          </div>
          <div className="mt-1 text-[10.5px] text-fg-subtle">current: {fmtPct(b.failure_rate, 0)} · health endpoint stays green</div>
        </div>

        <div>
          <Label hint={`${kv} MB base (${fmtPct(kv / cap, 0)})`}>KV-cache used</Label>
          <input type="range" min={0} max={cap} step={64} value={kv} onChange={(e) => setKv(+e.target.value)} onMouseUp={() => patch({ kv_used_mb_base: kv }, `${id} KV base → ${kv} MB`)} onKeyUp={() => patch({ kv_used_mb_base: kv }, `${id} KV base → ${kv} MB`)} className="w-full" aria-label={`${id} KV used`} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label hint="MB">KV capacity</Label>
            <input type="number" min={256} max={1048576} value={cap} onChange={(e) => setCap(+e.target.value)} onBlur={() => cap !== b.kv_capacity_mb && patch({ kv_capacity_mb: cap }, `${id} capacity → ${cap} MB`)} className={inputCls + ' py-1.5'} aria-label={`${id} KV capacity`} />
          </div>
          <div>
            <Label hint={load}>Active-request base</Label>
            <input type="range" min={0} max={32} value={load} onChange={(e) => setLoad(+e.target.value)} onMouseUp={() => patch({ active_requests_base: load }, `${id} load base → ${load}`)} onKeyUp={() => patch({ active_requests_base: load }, `${id} load base → ${load}`)} className="mt-2 w-full" aria-label={`${id} active requests`} />
          </div>
        </div>
        <div className="flex items-center justify-between text-xs text-fg-muted">
          <span>Metric jitter (±512 MB, +0–6 requests)</span>
          <Toggle checked={b.jitter} onChange={(v) => patch({ jitter: v }, `${id} jitter ${v ? 'on' : 'off'}`)} label="jitter" />
        </div>
        <div className="grid grid-cols-3 gap-2 border-t border-line/70 pt-3 text-center text-[11px]">
          <div><div className="text-fg-subtle">served</div><div className="font-semibold tabular">{sim.served}</div></div>
          <div><div className="text-fg-subtle">failed</div><div className="font-semibold tabular">{sim.failed}</div></div>
          <div><div className="text-fg-subtle">in flight</div><div className="font-semibold tabular">{sim.inflight}</div></div>
        </div>
      </div>
    </Card>
  )
}

/* ------------------------------------------------------------------ */
/* Guided scenario                                                      */
/* ------------------------------------------------------------------ */
interface ScenarioState {
  step: number
  running: boolean
  error: string | null
  cluster?: NodeInfo[]
  first?: GenerateResponse
  firstTrace?: RequestTrace
  primary?: string
  metricsBefore?: Overview['router']
  second?: GenerateResponse
  secondTrace?: RequestTrace
  primaryHealth?: { status: string; last_error: string | null; degraded_until: number | null }
  metricsAfter?: Overview['router']
}

const STEPS = [
  'Show the healthy cluster',
  'Submit a request',
  'Show normal routing',
  'Fail the selected node',
  'Submit another request',
  'Detect the node failure',
  'Re-rank the candidates',
  'Fall back to another node',
  'Show the final result',
  'Update fallback metrics',
]

const PROMPT = 'Explain how a router should react when an inference worker starts failing.'

function GuidedScenario({ names, onChanged }: { names: Record<string, string>; onChanged: () => void }) {
  const toast = useToast()
  const [s, setS] = useState<ScenarioState>({ step: 0, running: false, error: null })

  async function runStep() {
    const i = s.step
    setS((p) => ({ ...p, running: true, error: null }))
    try {
      const next: Partial<ScenarioState> = {}
      switch (i) {
        case 0: {
          await api.resetSimulation(false)
          // Stabilise the cluster so the demo is reproducible: no random
          // failures, no metric jitter. Done through the same admin API.
          const sims = (await api.simulation()).nodes
          for (const n of sims) await api.patchNode(n.name, { failure_rate: 0, jitter: false, refresh: true })
          const nodes = (await api.nodes()).nodes
          next.cluster = nodes
          next.metricsBefore = (await api.overview()).router
          break
        }
        case 1: {
          const r = await api.generateAs({ prompt: PROMPT, session_id: 'scenario', routing_strategy: 'kv_aware', temperature: 0.7 }, 'scenario')
          next.first = r
          next.primary = r.selected_node
          next.firstTrace = await api.requestTrace(r.request_id)
          break
        }
        case 2:
          break
        case 3: {
          const name = names[s.primary!] ?? s.primary!
          // Generation fails while /metrics still reports healthy: the router
          // only discovers it when it forwards traffic.
          await api.injectFailure(name, 1.0)
          break
        }
        case 4: {
          next.metricsBefore = (await api.overview()).router
          const r = await api.generateAs({ prompt: PROMPT, session_id: 'scenario', routing_strategy: 'kv_aware', temperature: 0.7 }, 'scenario')
          next.second = r
          next.secondTrace = await api.requestTrace(r.request_id)
          break
        }
        case 5: {
          const name = names[s.primary!] ?? s.primary!
          const n = await api.node(name)
          next.primaryHealth = { status: n.status, last_error: n.last_error, degraded_until: n.degraded_until }
          break
        }
        case 6:
        case 7:
        case 8:
          break
        case 9:
          next.metricsAfter = (await api.overview()).router
          break
      }
      setS((p) => ({ ...p, ...next, step: Math.min(STEPS.length, i + 1), running: false }))
      onChanged()
    } catch (e) {
      setS((p) => ({ ...p, running: false, error: (e as Error).message }))
      toast('error', `Step ${i + 1} failed`, (e as Error).message)
    }
  }

  async function restart() {
    if (s.primary) {
      try {
        await api.restoreNode(names[s.primary] ?? s.primary)
      } catch {
        /* ignore */
      }
    }
    await api.resetSimulation(false).catch(() => undefined)
    setS({ step: 0, running: false, error: null })
    onChanged()
  }

  const primaryName = s.primary ? nodeName(s.primary, names) : 'the selected node'
  const done = s.step >= STEPS.length

  function content(i: number) {
    switch (i) {
      case 0:
        return s.cluster && (
          <div>
          <div className="mb-2 text-xs text-fg-muted">Reset every mock node, then set failure probability to 0% and turned off metric jitter so this run is reproducible.</div>
          <div className="flex flex-wrap gap-2">
            {s.cluster.map((n) => (
              <div key={n.url} className="rounded-md border border-line px-2.5 py-1.5 text-xs">
                <span className="mr-2 font-medium">{n.name}</span>
                <StatusIndicator status={n.status} size="sm" />
                <span className="ml-2 text-fg-subtle">KV {fmtPct(n.kv_utilization, 0)}</span>
              </div>
            ))}
          </div>
          </div>
        )
      case 1:
        return s.first && <div className="text-xs text-fg-muted">Request <span className="font-mono">{s.first.request_id.slice(0, 8)}</span> routed with {STRATEGY_LABEL[s.first.routing_strategy]} ({s.first.scoring.scorer} scorer) → <b className="text-fg">{primaryName}</b> in {fmtMs(s.first.router_latency_ms)}.</div>
      case 2:
        return s.first && <CandidateRanking strategy="kv_aware" scores={s.first.routing_scores} snapshot={s.firstTrace?.node_snapshot} names={names} selected={s.first.selected_node} attempts={s.first.attempts} compact />
      case 3:
        return <div className="text-xs text-fg-muted">Injected a 100% generation failure on <b className="text-fg">{primaryName}</b> via its admin API. Its <span className="font-mono">/metrics</span> endpoint still answers, so the health poller still reports it healthy. The router will only find out when it forwards traffic.</div>
      case 4:
        return s.second && <div className="text-xs text-fg-muted">Same prompt and session again. The router ranks <b className="text-fg">{nodeName(s.second.tried_nodes[0], names)}</b> first, as before.</div>
      case 5:
        return s.second && (
          <div className="space-y-2 text-xs">
            {s.second.attempts.filter((a) => !a.ok).map((a, k) => (
              <div key={k} className="rounded-md border border-crit/30 bg-crit/5 px-3 py-2 font-mono text-[11px] text-[#fda4af]">
                attempt #{k + 1} → {nodeName(a.node_url, names)}: {a.error} ({fmtMs(a.duration_ms)})
              </div>
            ))}
            {s.primaryHealth && (
              <div className="flex items-center gap-2 text-fg-muted">
                {primaryName} is now <StatusIndicator status={s.primaryHealth.status as NodeInfo['status']} size="sm" />
                {s.primaryHealth.degraded_until && <span>· excluded for {Math.max(0, Math.round(s.primaryHealth.degraded_until - Date.now() / 1000))}s</span>}
              </div>
            )}
          </div>
        )
      case 6:
        return s.second && <CandidateRanking strategy="kv_aware" scores={s.second.routing_scores} snapshot={s.secondTrace?.node_snapshot} names={names} selected={s.second.selected_node} attempts={s.second.attempts} compact />
      case 7:
        return s.second && (
          <div className="space-y-2">
            <div className="text-xs text-fg-muted">Fallback path: {s.second.tried_nodes.map((u) => nodeName(u, names)).join(' → ')}</div>
            <AttemptWaterfall attempts={s.second.attempts} total={s.second.router_latency_ms} names={names} />
          </div>
        )
      case 8:
        return s.second && (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-x-6 sm:grid-cols-4">
              <KV k="Served by" v={nodeName(s.second.selected_node, names)} />
              <KV k="Router latency" v={fmtMs(s.second.router_latency_ms)} />
              <KV k="Upstream latency" v={fmtMs(s.second.upstream_latency_ms)} />
              <KV k="Client status" v="200 OK" />
            </div>
            <ExplanationPanel lines={s.second.explanation} title="Router's account of this request" />
          </div>
        )
      case 9:
        return s.metricsAfter && s.metricsBefore && (
          <div className="grid grid-cols-3 gap-3 text-xs">
            {(
              [
                ['fallbacks_total', 'Fallback attempts'],
                ['fallback_requests', 'Requests with fallback'],
                ['requests_failed', 'Failed requests'],
              ] as const
            ).map(([k, label]) => (
              <div key={k} className="rounded-md border border-line p-2.5">
                <div className="text-fg-subtle">{label}</div>
                <div className="mt-1 text-base font-semibold tabular">
                  {s.metricsBefore![k]} → <span className={s.metricsAfter![k] > s.metricsBefore![k] ? 'text-serious' : ''}>{s.metricsAfter![k]}</span>
                </div>
              </div>
            ))}
          </div>
        )
    }
  }

  return (
    <Card>
      <CardHeader
        title="Guided scenario: primary inference node failure"
        subtitle="Each step makes real API calls against the router and the mock nodes"
        icon={<ShieldAlert className="size-3.5" />}
        right={
          <>
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={restart} disabled={s.running}>
              {s.step > 0 ? 'Restore & restart' : 'Reset'}
            </Button>
            <Button size="sm" variant="primary" icon={s.running ? undefined : <Play className="size-3.5" />} loading={s.running} onClick={runStep} disabled={done} data-testid="scenario-next">
              {done ? 'Scenario complete' : `Run step ${s.step + 1}`}
            </Button>
          </>
        }
      />
      {s.error && <div className="px-4 pt-3"><ErrorState error={s.error} compact /></div>}
      <ol className="divide-y divide-line/50">
        {STEPS.map((label, i) => {
          const state = i < s.step ? 'done' : i === s.step ? (s.running ? 'running' : 'next') : 'pending'
          const body = i < s.step ? content(i) : null
          return (
            <li key={i} className={cx('px-4 py-2.5', state === 'pending' && 'opacity-50')} data-testid={`scenario-step-${i + 1}`} data-state={state}>
              <div className="flex items-center gap-2.5 text-[13px]">
                {state === 'done' ? (
                  <CheckCircle2 className="size-4 text-ok" />
                ) : state === 'running' ? (
                  <Loader2 className="size-4 animate-spin text-violet-soft" />
                ) : state === 'next' ? (
                  <ChevronRight className="size-4 text-violet-soft" />
                ) : (
                  <CircleDashed className="size-4 text-fg-subtle" />
                )}
                <span className="w-5 font-mono text-[11px] text-fg-subtle">{i + 1}</span>
                <span className={state === 'next' ? 'font-medium text-fg' : 'text-fg-muted'}>{label}</span>
              </div>
              <AnimatePresence>
                {body && (
                  <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} className="mt-2 ml-[54px] overflow-hidden">
                    {body}
                  </motion.div>
                )}
              </AnimatePresence>
            </li>
          )
        })}
      </ol>
      {done && (
        <div className="border-t border-line px-4 py-3 text-xs text-fg-muted">
          The node is still failing and stays excluded until its degrade window expires. Click <b>Restore & restart</b> to heal it and watch it go back to <i>healthy</i> in the event log.
        </div>
      )}
    </Card>
  )
}

/* ------------------------------------------------------------------ */
export default function FailureLab() {
  const { overview, events } = useLive()
  const toast = useToast()
  const sim = useAsync(() => api.simulation(), [])
  useLiveEvents(['simulation.node_updated', 'simulation.reset', 'node.health_changed'], () => void sim.reload())
  const names = Object.fromEntries((overview?.nodes ?? []).map((n) => [n.url, n.name]))
  const byUrl = new Map((overview?.nodes ?? []).map((n) => [n.url, n]))
  const [clearMetrics, setClearMetrics] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [burst, setBurst] = useState({ count: 20, concurrency: 4, strategy: 'kv_aware' as Strategy })
  const [bursting, setBursting] = useState(false)
  const [burstResult, setBurstResult] = useState<Awaited<ReturnType<typeof api.burst>> | null>(null)

  const labEvents = (events.length ? events : (overview?.recent_events ?? []).slice().reverse()).filter((e) => ['node.health_changed', 'request.fallback', 'request.failed', 'simulation.node_updated', 'simulation.reset', 'simulation.burst_completed', 'rust.status_changed'].includes(e.type))

  async function reset() {
    setResetting(true)
    try {
      await api.resetSimulation(clearMetrics)
      toast('success', 'Simulation reset', clearMetrics ? 'Mock nodes restored and router metrics cleared' : 'Mock nodes restored to their startup behaviour')
      void sim.reload()
    } catch (e) {
      toast('error', 'Reset failed', (e as Error).message)
    } finally {
      setResetting(false)
    }
  }

  async function runBurst() {
    setBursting(true)
    try {
      const r = await api.burst({ count: burst.count, concurrency: burst.concurrency, routing_strategy: burst.strategy })
      setBurstResult(r)
      toast(r.failed ? 'error' : 'success', `Burst finished: ${r.succeeded}/${r.count} ok`, `${r.fallbacks} requests needed fallback`)
    } catch (e) {
      toast('error', 'Burst failed', (e as Error).message)
    } finally {
      setBursting(false)
    }
  }

  if (sim.data && !sim.data.enabled) {
    return (
      <div>
        <PageHeader title="Failure Simulation Lab" />
        <Card>
          <EmptyState title="Failure simulation is disabled" icon={<ShieldAlert className="size-4" />}>
            Simulation controls only work against the mock backend, and only when <span className="font-mono">KVROUTE_SIMULATION_ENABLED</span> is on. The current backend mode is <b>{sim.data.backend_mode}</b>. Real vLLM workers are never modified.
          </EmptyState>
        </Card>
      </div>
    )
  }

  return (
    <div>
      <PageHeader
        title="Failure Simulation Lab"
        description="Change the real behaviour of the mock inference processes (hard down, failure probability, KV pressure, load), then watch the router discover it through health polling and failed forwards. Nothing here is simulated in the browser."
        right={
          <>
            <label className="flex items-center gap-2 text-xs text-fg-muted">
              <Toggle checked={clearMetrics} onChange={setClearMetrics} label="Also clear router metrics" /> clear metrics
            </label>
            <Button onClick={reset} loading={resetting} icon={<RotateCcw className="size-3.5" />}>Reset simulation</Button>
          </>
        }
      />
      <div className="mb-4 flex items-start gap-2 rounded-lg border border-warn/25 bg-warn/[0.05] px-3 py-2 text-[11.5px] text-[#fde68a]">
        <FlaskConical className="mt-0.5 size-3.5 shrink-0" />
        Mock/demo backend only. These endpoints return 403 when any node uses the vLLM backend, and need an admin token when <span className="font-mono">KVROUTE_ADMIN_TOKEN</span> is set.
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_380px]">
        <GuidedScenario names={names} onChanged={() => void sim.reload()} />
        <Card className="h-fit xl:sticky xl:top-20">
          <CardHeader title="Status transitions & fallback events" subtitle="Live" icon={<Activity className="size-3.5" />} />
          <div className="max-h-[560px] overflow-y-auto">
            <EventFeed events={labEvents} names={names} max={60} />
          </div>
        </Card>
      </div>

      {sim.error && <div className="mt-4"><ErrorState error={sim.error} onRetry={sim.reload} /></div>}
      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {!sim.data
          ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-80" />)
          : sim.data.nodes.map((n) => (
              <NodeControl key={`${n.url}-${JSON.stringify(n.behaviour)}`} sim={n} node={byUrl.get(n.url)} onChanged={() => void sim.reload()} />
            ))}
      </div>

      <Card className="mt-4">
        <CardHeader title="Traffic burst" subtitle="Fire N real requests through the routing engine (POST /api/simulation/burst)" icon={<Activity className="size-3.5" />} />
        <div className="grid gap-4 p-4 md:grid-cols-[1fr_1fr_auto] md:items-end">
          <div>
            <Label hint={burst.count}>Requests</Label>
            <input type="range" min={1} max={200} value={burst.count} onChange={(e) => setBurst({ ...burst, count: +e.target.value })} className="w-full" aria-label="burst count" />
          </div>
          <div>
            <Label hint={burst.concurrency}>Concurrency</Label>
            <input type="range" min={1} max={32} value={burst.concurrency} onChange={(e) => setBurst({ ...burst, concurrency: +e.target.value })} className="w-full" aria-label="burst concurrency" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented size="sm" value={burst.strategy} onChange={(v) => setBurst({ ...burst, strategy: v })} options={(['kv_aware', 'least_loaded', 'round_robin'] as Strategy[]).map((v) => ({ value: v, label: STRATEGY_LABEL[v] }))} />
            <Button variant="primary" onClick={runBurst} loading={bursting} icon={<Zap className="size-3.5" />}>Fire</Button>
          </div>
        </div>
        {burstResult && (
          <div className="grid gap-4 border-t border-line p-4 md:grid-cols-2">
            <div className="grid grid-cols-2 gap-x-6">
              <KV k="Succeeded" v={`${burstResult.succeeded} / ${burstResult.count}`} />
              <KV k="Failed" v={burstResult.failed} />
              <KV k="Needed fallback" v={burstResult.fallbacks} />
              <KV k="Wall time" v={fmtMs(burstResult.wall_time_ms)} />
            </div>
            <div className="space-y-1.5">
              {Object.entries(burstResult.selection_distribution).map(([u, c]) => (
                <div key={u} className="grid grid-cols-[64px_1fr_32px] items-center gap-2 text-xs">
                  <span className="font-medium">{nodeName(u, names)}</span>
                  <Meter value={c / Math.max(1, burstResult.succeeded)} label="share" />
                  <span className="text-right tabular text-fg-muted">{c}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>
    </div>
  )
}
