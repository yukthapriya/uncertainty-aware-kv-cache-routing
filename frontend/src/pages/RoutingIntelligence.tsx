import { BrainCircuit, History, RefreshCw, Sigma } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { CandidateRanking, TERM_COLOR, TermLegend } from '../components/CandidateRanking'
import { ExplanationPanel, ScorerBadge } from '../components/RoutingTrace'
import { StatusIndicator } from '../components/StatusIndicator'
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Label, Meter, PageHeader, Segmented, Skeleton, Toggle, inputCls } from '../components/ui'
import { useAsync } from '../hooks/useAsync'
import { useLive, useLiveEvents } from '../hooks/useLive'
import { api } from '../services/api'
import type { PreviewResult, ScoreBreakdown, Strategy, Weights } from '../types/api'
import { STRATEGY_COLOR, STRATEGY_LABEL, TERM_LABEL, TERM_ORDER, fmtScore, fmtTime, nodeName } from '../utils/format'

function rawSignal(term: string, s: ScoreBreakdown): { raw: string; weight: (w: Weights) => string } {
  switch (term) {
    case 'free_kv':
      return { raw: s.free_kv_ratio.toFixed(4), weight: (w) => `+α ${w.alpha}` }
    case 'prefix_affinity':
      return { raw: s.prefix_affinity.toFixed(0), weight: (w) => `+${w.affinity}` }
    case 'load':
      return { raw: s.load_ratio.toFixed(4), weight: (w) => `−β ${w.beta}` }
    case 'uncertainty_x_pressure':
      return { raw: `${s.uncertainty.toFixed(3)} × ${s.cache_pressure.toFixed(3)}`, weight: (w) => `−γ ${w.gamma}` }
    case 'stale_penalty':
      return { raw: s.stale_penalty.toFixed(0), weight: (w) => `−δ ${w.delta}` }
    default:
      return { raw: '', weight: () => '' }
  }
}

function KvBreakdownTable({ scores, weights, names }: { scores: ScoreBreakdown[]; weights: Weights; names: Record<string, string> }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-xs">
        <thead>
          <tr className="border-b border-line text-left text-[11px] text-fg-subtle uppercase">
            <th className="py-2 pr-3 pl-3 font-medium">Term</th>
            <th className="py-2 pr-3 font-medium">Weight</th>
            {scores.map((s) => (
              <th key={s.node_url} className="py-2 pr-3 text-right font-medium normal-case">
                {nodeName(s.node_url, names)}
                <div className="text-[10px] font-normal text-fg-subtle">signal → contribution</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TERM_ORDER.map((t) => (
            <tr key={t} className="border-b border-line/50">
              <td className="py-2 pr-3 pl-3">
                <span className="inline-flex items-center gap-1.5 text-fg">
                  <span className="size-2 rounded-sm" style={{ background: TERM_COLOR[t] }} />
                  {TERM_LABEL[t]}
                </span>
              </td>
              <td className="py-2 pr-3 font-mono text-fg-muted">{scores[0] ? rawSignal(t, scores[0]).weight(weights) : ''}</td>
              {scores.map((s) => (
                <td key={s.node_url} className="py-2 pr-3 text-right font-mono tabular">
                  <span className="text-fg-subtle">{rawSignal(t, s).raw} → </span>
                  <span className="text-fg">{fmtScore(s.contributions[t] ?? 0)}</span>
                </td>
              ))}
            </tr>
          ))}
          <tr>
            <td className="py-2 pr-3 pl-3 font-semibold text-fg" colSpan={2}>Score (sum)</td>
            {scores.map((s) => (
              <td key={s.node_url} className="py-2 pr-3 text-right font-mono font-semibold text-fg tabular">{s.score <= -9000 ? 'no metrics' : s.score.toFixed(4)}</td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function StrategyExplainer({ preview, names }: { preview: PreviewResult; names: Record<string, string> }) {
  const w = preview.weights
  if (preview.strategy === 'kv_aware') {
    return (
      <div className="space-y-3 text-[12.5px] leading-relaxed text-fg-muted">
        <div className="rounded-lg border border-line bg-ink-900 p-3 font-mono text-[12px] text-fg">
          score = <span style={{ color: TERM_COLOR.prefix_affinity }}>{w.affinity}·affinity</span> + <span style={{ color: TERM_COLOR.free_kv }}>{w.alpha}·free_kv</span> −{' '}
          <span style={{ color: TERM_COLOR.load }}>{w.beta}·load</span> − <span style={{ color: TERM_COLOR.uncertainty_x_pressure }}>{w.gamma}·uncertainty·pressure</span> −{' '}
          <span style={{ color: TERM_COLOR.stale_penalty }}>{w.delta}·stale</span>
        </div>
        <ul className="list-disc space-y-1 pl-4 text-[12px]">
          <li><b className="text-fg">free_kv</b> = (capacity − used) / capacity, from the node's last polled metrics.</li>
          <li><b className="text-fg">load</b> = min(1, active_requests / {preview.max_active_requests}).</li>
          <li><b className="text-fg">uncertainty</b> = heuristic estimate for this prompt & temperature ({preview.uncertainty.toFixed(3)}); it scales the <b className="text-fg">cache-pressure</b> penalty, so uncertain requests avoid full caches.</li>
          <li><b className="text-fg">affinity</b> = 1 when a hash of the session id (or prompt prefix) maps to the node's slot. This is a deterministic heuristic, not a measured prefix-cache hit.</li>
          <li><b className="text-fg">stale</b> = 1 if the node's metrics are older than the stale threshold. Unhealthy nodes are scored but skipped when forwarding.</li>
        </ul>
      </div>
    )
  }
  if (preview.strategy === 'least_loaded') {
    return (
      <div className="space-y-3">
        <p className="text-[12.5px] text-fg-muted">score = −load_ratio − stale_penalty. KV-cache state and uncertainty are ignored; the node with the fewest active requests wins.</p>
        {preview.routing_scores.map((s) => (
          <div key={s.node_url} className="grid grid-cols-[72px_1fr_60px] items-center gap-2 text-xs">
            <span className="font-medium text-fg">{nodeName(s.node_url, names)}</span>
            <Meter value={s.load_ratio} color={STRATEGY_COLOR.least_loaded} label="load ratio" />
            <span className="text-right font-mono text-fg-muted tabular">{s.load_ratio.toFixed(3)}</span>
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="space-y-3">
      <p className="text-[12.5px] text-fg-muted">
        A global counter rotates the node list; the next request starts at index {preview.round_robin_index ?? 0}. Unhealthy nodes are skipped (the next one in rotation is tried). KV and load signals are ignored.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {preview.routing_scores.map((s, i) => (
          <div key={s.node_url} className="flex items-center gap-2">
            <div className={`rounded-lg border px-3 py-2 text-xs ${i === 0 ? 'border-[#d48806] bg-[#d48806]/10 text-fg' : 'border-line text-fg-muted'}`}>
              <div className="font-medium">{nodeName(s.node_url, names)}</div>
              <div className="text-[10.5px] text-fg-subtle">{i === 0 ? 'next' : `+${i}`} · {s.healthy ? 'healthy' : 'skip'}</div>
            </div>
            {i < preview.routing_scores.length - 1 && <span className="text-fg-subtle">→</span>}
          </div>
        ))}
      </div>
    </div>
  )
}

export default function RoutingIntelligence() {
  const { overview } = useLive()
  const names = Object.fromEntries((overview?.nodes ?? []).map((n) => [n.url, n.name]))
  const [strategy, setStrategy] = useState<Strategy>('kv_aware')
  const [prompt, setPrompt] = useState('Explain how KV-cache pressure affects distributed inference latency.')
  const [temperature, setTemperature] = useState(0.7)
  const [sessionId, setSessionId] = useState('demo-session')
  const [auto, setAuto] = useState(true)
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [previewTs, setPreviewTs] = useState<number | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [loading, setLoading] = useState(false)
  const busy = useRef(false)

  const run = useCallback(async () => {
    if (busy.current || !prompt.trim()) return
    busy.current = true
    setLoading(true)
    try {
      setPreview(await api.preview({ prompt, temperature, session_id: sessionId || null, routing_strategy: strategy }))
      setPreviewTs(Date.now() / 1000)
      setError(null)
    } catch (e) {
      setError(e as Error)
    } finally {
      busy.current = false
      setLoading(false)
    }
  }, [prompt, temperature, sessionId, strategy])

  useEffect(() => {
    const id = setTimeout(() => void run(), 250)
    return () => clearTimeout(id)
  }, [run])

  // Re-score whenever the router publishes fresh node metrics.
  useLiveEvents(['nodes.snapshot', 'node.health_changed', 'config.updated', 'simulation.node_updated'], () => {
    if (auto) void run()
  })

  const decisions = useAsync(() => api.decisions(12), [])
  useLiveEvents(['request.completed', 'request.failed'], () => void decisions.reload())
  const [openDecision, setOpenDecision] = useState<string | null>(null)

  return (
    <div>
      <PageHeader
        title="Routing Intelligence"
        description="How the router evaluates every candidate. The live preview runs the same scoring code path as /generate (including the Rust scorer for KV-aware) without forwarding the request, and re-scores whenever node metrics change."
      />

      <div className="grid gap-4 xl:grid-cols-[340px_1fr]">
        <Card className="h-fit">
          <CardHeader title="What-if request" subtitle="POST /api/routing/preview (dry run)" icon={<BrainCircuit className="size-3.5" />} />
          <div className="space-y-4 p-4">
            <div>
              <Label>Strategy</Label>
              <Segmented ariaLabel="Strategy" size="sm" value={strategy} onChange={setStrategy} options={(['kv_aware', 'least_loaded', 'round_robin'] as Strategy[]).map((s) => ({ value: s, label: STRATEGY_LABEL[s], color: STRATEGY_COLOR[s] }))} />
            </div>
            <div>
              <Label htmlFor="ri-prompt">Prompt</Label>
              <textarea id="ri-prompt" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} className={inputCls + ' font-mono text-[12px]'} />
            </div>
            <div>
              <Label htmlFor="ri-temp" hint={temperature.toFixed(2)}>Temperature</Label>
              <input id="ri-temp" type="range" min={0} max={2} step={0.05} value={temperature} onChange={(e) => setTemperature(+e.target.value)} className="w-full" />
            </div>
            <div>
              <Label htmlFor="ri-session">Session ID</Label>
              <input id="ri-session" value={sessionId} onChange={(e) => setSessionId(e.target.value)} className={inputCls + ' font-mono text-[12px]'} />
            </div>
            <div className="flex items-center justify-between rounded-lg border border-line px-3 py-2 text-xs text-fg-muted">
              <span>Re-score on live node updates</span>
              <Toggle checked={auto} onChange={setAuto} label="Auto re-score" />
            </div>
            <Button onClick={() => void run()} loading={loading} icon={<RefreshCw className="size-3.5" />} className="w-full">Re-score now</Button>
            <p className="text-[11px] leading-relaxed text-fg-subtle">
              Change a node's KV utilisation or load in the <Link to="/failure-lab" className="text-violet-soft hover:underline">Failure Lab</Link> and watch the ranking change here.
            </p>
          </div>
        </Card>

        <div className="min-w-0 space-y-4">
          {error && <ErrorState error={error} onRetry={() => void run()} />}
          {!preview ? (
            <Card className="p-4"><Skeleton className="h-64" /></Card>
          ) : (
            <>
              <Card>
                <CardHeader
                  title={
                    <span>
                      Candidate evaluation · would route to{' '}
                      <span className="text-violet-soft" data-testid="would-select">{preview.would_select ? nodeName(preview.would_select, names) : 'nobody (503)'}</span>
                    </span>
                  }
                  subtitle={`uncertainty ${preview.uncertainty.toFixed(4)} · scored ${previewTs ? fmtTime(previewTs) : ''}`}
                  right={<><ScorerBadge scoring={preview.scoring} /><Badge color={STRATEGY_COLOR[preview.strategy]}>{STRATEGY_LABEL[preview.strategy]}</Badge></>}
                />
                <div className="p-2">
                  <CandidateRanking strategy={preview.strategy} scores={preview.routing_scores} snapshot={preview.node_snapshot} names={names} selected={preview.would_select} />
                </div>
                {preview.strategy !== 'round_robin' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5">
                    <TermLegend terms={preview.strategy === 'kv_aware' ? TERM_ORDER : ['load', 'stale_penalty']} />
                    <span className="text-[10.5px] text-fg-subtle">Numbers are actual scores. Bar lengths are normalised to the largest contribution for display only.</span>
                  </div>
                )}
              </Card>

              <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                  <CardHeader title="Scoring model" subtitle="As implemented in kv_router/scoring.py and rust_scorer/src/main.rs" icon={<Sigma className="size-3.5" />} />
                  <div className="p-4"><StrategyExplainer preview={preview} names={names} /></div>
                </Card>
                <ExplanationPanel lines={preview.explanation} title="Why would this node be selected?" />
              </div>

              {preview.strategy === 'kv_aware' && (
                <Card>
                  <CardHeader title="Per-term breakdown" subtitle="Raw signal from node metrics → weighted contribution to the score" icon={<Sigma className="size-3.5" />} />
                  <div className="p-2"><KvBreakdownTable scores={preview.routing_scores} weights={preview.weights} names={names} /></div>
                </Card>
              )}
            </>
          )}

          <Card>
            <CardHeader title="Recent routing decisions" subtitle="From request history; click to expand the ranking that was used" icon={<History className="size-3.5" />} />
            {decisions.error && <div className="p-3"><ErrorState error={decisions.error} onRetry={decisions.reload} compact /></div>}
            {!decisions.data ? (
              <div className="p-4"><Skeleton className="h-24" /></div>
            ) : decisions.data.decisions.length === 0 ? (
              <EmptyState title="No routing decisions yet">Send a request from the <Link to="/playground" className="text-violet-soft hover:underline">Playground</Link>.</EmptyState>
            ) : (
              <ul className="divide-y divide-line/60">
                {decisions.data.decisions.map((d) => (
                  <li key={d.request_id}>
                    <button onClick={() => setOpenDecision(openDecision === d.request_id ? null : d.request_id)} className="flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs hover:bg-ink-750/40">
                      <span className="flex min-w-0 items-center gap-2">
                        <StatusIndicator status={d.status} size="sm" showLabel={false} />
                        <span className="font-mono text-[11px] text-fg-muted">{d.request_id.slice(0, 8)}</span>
                        <Badge color={STRATEGY_COLOR[d.strategy]}>{STRATEGY_LABEL[d.strategy]}</Badge>
                        {d.scorer && <span className="text-fg-subtle">{d.scorer}</span>}
                        <span className="truncate text-fg-subtle">{d.prompt_preview}</span>
                      </span>
                      <span className="shrink-0 text-fg-muted">→ {nodeName(d.selected_node, names)}{d.fallback ? ' ↺' : ''} · {fmtTime(d.ts)}</span>
                    </button>
                    {openDecision === d.request_id && (
                      <div className="space-y-3 border-t border-line/60 bg-ink-850/60 p-3">
                        <CandidateRanking strategy={d.strategy} scores={d.routing_scores} names={names} selected={d.selected_node} attempts={d.attempts} compact />
                        <ExplanationPanel lines={d.explanation} />
                        <Link to={`/requests/${d.request_id}`} className="text-[11px] text-violet-soft hover:underline">Open full trace →</Link>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  )
}
