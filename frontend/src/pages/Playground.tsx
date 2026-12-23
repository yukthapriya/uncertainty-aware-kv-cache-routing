import { motion } from 'framer-motion'
import { Bot, Eraser, FlaskConical, ListOrdered, Play, Route as RouteIcon, Timer } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CandidateRanking, TermLegend } from '../components/CandidateRanking'
import { AttemptWaterfall, ExplanationPanel, RoutingTimeline, ScorerBadge } from '../components/RoutingTrace'
import { useToast } from '../components/Toast'
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, KV, Label, PageHeader, Segmented, inputCls } from '../components/ui'
import { useLive } from '../hooks/useLive'
import { ApiError, api } from '../services/api'
import type { GenerateResponse, RequestTrace, Strategy } from '../types/api'
import { STRATEGY_COLOR, STRATEGY_LABEL, fmtMs, nodeName } from '../utils/format'

const EXAMPLES = [
  'Explain how KV-cache pressure affects distributed inference latency.',
  'Summarize the trade-offs between round-robin and cache-aware routing for LLM serving.',
  'Given trace /var/log/node_7/run_2025.log with 4096-token windows and block_size=16, diagnose the p99 regression.',
]

export function MockResponseNotice({ response }: { response: GenerateResponse['upstream_response'] }) {
  const isMock = response.mock === true || response.backend === 'mock'
  return isMock ? (
    <div className="mb-2 flex items-start gap-2 rounded-md border border-warn/30 bg-warn/[0.06] px-3 py-2 text-[11.5px] text-[#fde68a]" data-testid="mock-notice">
      <FlaskConical className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <b>Mock inference node.</b> No language model ran: the text below is a fixed template echoing your prompt, returned after a simulated delay. Routing, health, fallback and
        latency measurements are real.
      </span>
    </div>
  ) : (
    <div className="mb-2 flex items-center gap-2 rounded-md border border-cyan/30 bg-cyan/[0.06] px-3 py-2 text-[11.5px] text-cyan" data-testid="llm-notice">
      <Bot className="size-3.5" /> Real model output from vLLM{response.model ? ` (${String(response.model)})` : ''}.
    </div>
  )
}

export default function Playground() {
  const { overview } = useLive()
  const toast = useToast()
  const [prompt, setPrompt] = useState(EXAMPLES[0])
  const [maxTokens, setMaxTokens] = useState(64)
  const [temperature, setTemperature] = useState(0.7)
  const [sessionId, setSessionId] = useState('demo-session')
  const [strategy, setStrategy] = useState<Strategy>('kv_aware')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const [result, setResult] = useState<GenerateResponse | null>(null)
  const [trace, setTrace] = useState<RequestTrace | null>(null)
  const [history, setHistory] = useState<GenerateResponse[]>([])

  const names = Object.fromEntries((overview?.nodes ?? []).map((n) => [n.url, n.name]))

  async function submit(e?: React.FormEvent) {
    e?.preventDefault()
    if (!prompt.trim()) return
    setBusy(true)
    setError(null)
    try {
      const res = await api.generate({ prompt, max_tokens: maxTokens, temperature, session_id: sessionId || null, routing_strategy: strategy })
      setResult(res)
      setHistory((h) => [res, ...h].slice(0, 8))
      api.requestTrace(res.request_id).then(setTrace).catch(() => setTrace(null))
      if (res.fallback) toast('info', 'Served after fallback', `${res.tried_nodes.length - 1} failed attempt(s) before ${nodeName(res.selected_node, names)}`)
    } catch (err) {
      const ae = err as ApiError
      setError(ae)
      setResult(null)
      if (ae.requestId) api.requestTrace(ae.requestId).then(setTrace).catch(() => setTrace(null))
      else setTrace(null)
      toast('error', 'Request failed', ae.message)
    } finally {
      setBusy(false)
    }
  }

  function clear() {
    setResult(null)
    setTrace(null)
    setError(null)
    setPrompt('')
  }

  const failedTrace = error && trace && trace.status === 'failed' ? trace : null

  return (
    <div>
      <PageHeader
        title="Inference Playground"
        description="Submit a real request to the router's /generate endpoint and inspect exactly how it was routed: uncertainty, candidate scores, the scorer that ran, every forward attempt and the upstream response."
      />
      <div className="grid gap-4 xl:grid-cols-[380px_1fr]">
        <Card className="h-fit xl:sticky xl:top-20">
          <CardHeader title="Request" subtitle="POST /generate" icon={<Play className="size-3.5" />} />
          <form onSubmit={submit} className="space-y-4 p-4">
            <div>
              <Label htmlFor="prompt" hint={`${prompt.split(/\s+/).filter(Boolean).length} tokens (whitespace)`}>Prompt</Label>
              <textarea id="prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={6} className={inputCls + ' resize-y font-mono text-[12px] leading-relaxed'} placeholder="Ask something…" />
              <div className="mt-1.5 flex flex-wrap gap-1">
                {EXAMPLES.map((ex, i) => (
                  <button type="button" key={i} onClick={() => setPrompt(ex)} className="rounded border border-line px-1.5 py-0.5 text-[10.5px] text-fg-subtle hover:border-line-strong hover:text-fg-muted">
                    example {i + 1}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <Label>Routing strategy</Label>
              <Segmented
                ariaLabel="Routing strategy"
                value={strategy}
                onChange={setStrategy}
                options={(['kv_aware', 'least_loaded', 'round_robin'] as Strategy[]).map((s) => ({ value: s, label: STRATEGY_LABEL[s], color: STRATEGY_COLOR[s] }))}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="maxtok" hint={maxTokens}>Max tokens</Label>
                <input id="maxtok" type="range" min={1} max={1024} value={maxTokens} onChange={(e) => setMaxTokens(+e.target.value)} className="w-full" />
              </div>
              <div>
                <Label htmlFor="temp" hint={temperature.toFixed(2)}>Temperature</Label>
                <input id="temp" type="range" min={0} max={2} step={0.05} value={temperature} onChange={(e) => setTemperature(+e.target.value)} className="w-full" />
              </div>
            </div>
            <div>
              <Label htmlFor="session" hint="drives the affinity term">Session ID</Label>
              <input id="session" value={sessionId} onChange={(e) => setSessionId(e.target.value)} className={inputCls + ' font-mono text-[12px]'} placeholder="optional" />
            </div>
            <div className="flex gap-2 pt-1">
              <Button type="submit" variant="primary" loading={busy} icon={<Play className="size-3.5" />} className="flex-1" disabled={!prompt.trim()}>
                Submit request
              </Button>
              <Button type="button" onClick={clear} icon={<Eraser className="size-3.5" />}>
                Clear
              </Button>
            </div>
          </form>
          {history.length > 0 && (
            <div className="border-t border-line px-4 py-3">
              <div className="mb-1.5 text-[11px] font-medium text-fg-subtle">This session</div>
              <ul className="space-y-1">
                {history.map((h) => (
                  <li key={h.request_id}>
                    <button onClick={() => { setResult(h); setError(null); api.requestTrace(h.request_id).then(setTrace) }} className="flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-[11px] hover:bg-ink-700">
                      <span className="font-mono text-fg-muted">{h.request_id.slice(0, 8)}</span>
                      <span className="text-fg-subtle">{STRATEGY_LABEL[h.routing_strategy]} → {nodeName(h.selected_node, names)}{h.fallback ? ' ↺' : ''}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>

        <div className="min-w-0 space-y-4">
          {error && (
            <ErrorState error={`${error.message}${error.requestId ? ` (request ${error.requestId.slice(0, 8)})` : ''}`} onRetry={() => void submit()} />
          )}
          {!result && !failedTrace && !error && !busy && (
            <Card>
              <EmptyState title="No request submitted yet" icon={<RouteIcon className="size-4" />}>
                Submit a prompt to watch the router evaluate every node. Try changing the strategy, or fill a node's cache in the <Link to="/failure-lab" className="text-violet-soft hover:underline">Failure Lab</Link>, and submit again.
              </EmptyState>
            </Card>
          )}

          {failedTrace && (
            <Card>
              <CardHeader title="Failed request trace" subtitle={failedTrace.error} />
              <div className="space-y-4 p-4">
                <CandidateRanking strategy={failedTrace.strategy} scores={failedTrace.routing_scores} snapshot={failedTrace.node_snapshot} names={names} attempts={failedTrace.attempts} />
                <ExplanationPanel lines={failedTrace.explanation} title="What happened?" />
              </div>
            </Card>
          )}

          {result && (
            <motion.div key={result.request_id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="space-y-4" data-testid="playground-result">
              <Card>
                <CardHeader
                  title={<span>Routed to <span className="text-violet-soft" data-testid="selected-node">{nodeName(result.selected_node, names)}</span></span>}
                  subtitle={<span className="font-mono">{result.request_id}</span>}
                  right={
                    <>
                      <ScorerBadge scoring={result.scoring} />
                      {result.fallback ? <Badge color="#fb923c">fallback ×{result.tried_nodes.length - 1}</Badge> : <Badge color="#34d399">first choice</Badge>}
                    </>
                  }
                />
                <div className="grid gap-x-6 px-4 py-2 sm:grid-cols-2 lg:grid-cols-4">
                  <KV k="Strategy" v={<span style={{ color: STRATEGY_COLOR[result.routing_strategy] }}>{STRATEGY_LABEL[result.routing_strategy]}</span>} />
                  <KV k="Uncertainty" v={result.uncertainty.toFixed(4)} />
                  <KV k="Router latency" v={fmtMs(result.router_latency_ms, 2)} />
                  <KV k="Upstream latency" v={fmtMs(result.upstream_latency_ms, 2)} />
                  <KV k="Scoring latency" v={fmtMs(result.scoring.scoring_latency_ms, 2)} />
                  <KV k="Nodes attempted" v={result.tried_nodes.map((u) => nodeName(u, names)).join(' → ')} />
                  <KV k="Backend" v={result.backend} />
                  <KV k="Rust error" v={result.scoring.rust_error ? <span className="text-crit">{result.scoring.rust_error.slice(0, 40)}</span> : 'none'} />
                </div>
              </Card>

              <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
                <Card>
                  <CardHeader title="Upstream response" subtitle={`from ${nodeName(result.selected_node, names)}`} icon={<Bot className="size-3.5" />} />
                  <div className="p-4">
                    <MockResponseNotice response={result.upstream_response} />
                    <pre className="rounded-lg border border-line bg-ink-900 p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-fg" data-testid="upstream-text">
                      {String(result.upstream_response.text ?? JSON.stringify(result.upstream_response, null, 2))}
                    </pre>
                    <details className="mt-2 text-[11px] text-fg-subtle">
                      <summary className="cursor-pointer hover:text-fg-muted">Raw upstream JSON</summary>
                      <pre className="mt-1 overflow-x-auto rounded bg-ink-900 p-2 font-mono">{JSON.stringify(result.upstream_response, null, 2)}</pre>
                    </details>
                  </div>
                </Card>
                <Card>
                  <CardHeader title="Execution timeline" subtitle="Router stage timestamps" icon={<Timer className="size-3.5" />} />
                  <div className="p-4">
                    <RoutingTimeline timeline={result.timeline} />
                    <div className="mt-3 border-t border-line pt-3">
                      <div className="mb-2 text-[11px] font-medium text-fg-subtle">Forward attempts</div>
                      <AttemptWaterfall attempts={result.attempts} total={result.router_latency_ms} names={names} />
                    </div>
                  </div>
                </Card>
              </div>

              <Card>
                <CardHeader
                  title="Candidate ranking"
                  subtitle="Actual scores returned by the scorer; bars visualise each term's signed contribution"
                  icon={<ListOrdered className="size-3.5" />}
                  right={result.routing_strategy === 'kv_aware' ? <TermLegend /> : null}
                />
                <div className="p-2">
                  <CandidateRanking strategy={result.routing_strategy} scores={result.routing_scores} snapshot={trace?.node_snapshot} names={names} selected={result.selected_node} attempts={result.attempts} />
                </div>
              </Card>
              <ExplanationPanel lines={result.explanation} />
            </motion.div>
          )}
        </div>
      </div>
    </div>
  )
}
