import { AnimatePresence, motion } from 'framer-motion'
import { ChevronLeft, ChevronRight, ScrollText, Search, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { CandidateRanking, TermLegend } from '../components/CandidateRanking'
import { AttemptWaterfall, ExplanationPanel, RoutingTimeline, ScorerBadge } from '../components/RoutingTrace'
import { StatusIndicator } from '../components/StatusIndicator'
import { Badge, Button, Card, EmptyState, ErrorState, KV, PageHeader, SectionTitle, Skeleton, cx, inputCls } from '../components/ui'
import { useAsync } from '../hooks/useAsync'
import { useLive, useLiveEvents } from '../hooks/useLive'
import { api } from '../services/api'
import type { Strategy } from '../types/api'
import { STRATEGY_COLOR, STRATEGY_LABEL, fmtDateTime, fmtMs, fmtTime, nodeName } from '../utils/format'
import { MockResponseNotice } from './Playground'

const PAGE = 25
const WINDOWS: Record<string, number | undefined> = { all: undefined, '5m': 300, '1h': 3600, '24h': 86400 }

function TraceDrawer({ id, onClose, names }: { id: string; onClose: () => void; names: Record<string, string> }) {
  const { data: t, error, loading, reload } = useAsync(() => api.requestTrace(id), [id])
  return (
    <>
      <motion.div className="fixed inset-0 z-40 bg-black/40" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose} />
      <motion.aside
        role="dialog"
        aria-label="Request trace"
        initial={{ x: 720 }}
        animate={{ x: 0 }}
        exit={{ x: 720 }}
        transition={{ type: 'tween', duration: 0.22 }}
        className="fixed top-0 right-0 z-50 flex h-screen w-[760px] max-w-full flex-col border-l border-line-strong bg-ink-850 shadow-2xl"
        data-testid="trace-drawer"
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-fg">Routing trace</div>
            <div className="truncate font-mono text-[11px] text-fg-subtle">{id}</div>
          </div>
          <button onClick={onClose} className="rounded-md p-1 text-fg-subtle hover:bg-ink-700 hover:text-fg" aria-label="Close trace">
            <X className="size-4" />
          </button>
        </div>
        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {error && <ErrorState error={error} onRetry={reload} />}
          {loading && !t ? (
            <div className="space-y-3"><Skeleton className="h-20" /><Skeleton className="h-40" /><Skeleton className="h-40" /></div>
          ) : t ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StatusIndicator status={t.status} />
                <Badge color={STRATEGY_COLOR[t.strategy]}>{STRATEGY_LABEL[t.strategy]}</Badge>
                <ScorerBadge scoring={t.scoring} />
                {t.fallback && <Badge color="#fb923c">fallback</Badge>}
                <Badge>{t.source}</Badge>
              </div>
              <div className="grid grid-cols-2 gap-x-8">
                <KV k="Timestamp" v={fmtDateTime(t.ts)} />
                <KV k="Selected node" v={nodeName(t.selected_node, names)} />
                <KV k="Uncertainty" v={t.uncertainty?.toFixed(4) ?? '—'} />
                <KV k="Tried nodes" v={t.tried_nodes.map((u) => nodeName(u, names)).join(' → ') || '—'} />
                <KV k="Router latency" v={fmtMs(t.router_latency_ms, 2)} />
                <KV k="Upstream latency" v={fmtMs(t.upstream_latency_ms, 2)} />
                <KV k="Temperature / max tokens" v={`${t.temperature} / ${t.max_tokens}`} />
                <KV k="Session" v={t.session_id ?? '—'} mono />
              </div>
              {t.error && <ErrorState error={t.error} compact />}
              <div>
                <SectionTitle>Prompt</SectionTitle>
                <pre className="max-h-40 overflow-y-auto rounded-lg border border-line bg-ink-900 p-3 font-mono text-[11.5px] whitespace-pre-wrap text-fg">{t.prompt}</pre>
              </div>
              <ExplanationPanel lines={t.explanation} title={t.status === 'success' ? 'Why was this node selected?' : 'What happened?'} />
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <SectionTitle>Candidates (node state at decision time)</SectionTitle>
                  {t.strategy === 'kv_aware' && <TermLegend />}
                </div>
                {t.routing_scores.length ? (
                  <div className="rounded-lg border border-line"><CandidateRanking strategy={t.strategy} scores={t.routing_scores} snapshot={t.node_snapshot} names={names} selected={t.selected_node} attempts={t.attempts} compact /></div>
                ) : (
                  <div className="text-xs text-fg-subtle">No candidates were scored (request rejected before scoring).</div>
                )}
              </div>
              <div className="grid gap-5 md:grid-cols-2">
                <div>
                  <SectionTitle>Execution timeline</SectionTitle>
                  <RoutingTimeline timeline={t.timeline} />
                </div>
                <div>
                  <SectionTitle>Forward attempts</SectionTitle>
                  {t.attempts.length ? <AttemptWaterfall attempts={t.attempts} total={t.router_latency_ms ?? 0} names={names} /> : <div className="text-xs text-fg-subtle">No forward attempts.</div>}
                  <div className="mt-4">
                    <SectionTitle>Weights used</SectionTitle>
                    <div className="font-mono text-[11px] text-fg-muted">
                      α {t.weights.alpha} · β {t.weights.beta} · γ {t.weights.gamma} · δ {t.weights.delta} · affinity {t.weights.affinity} · max_active {t.max_active_requests}
                    </div>
                  </div>
                </div>
              </div>
              {t.upstream_response && (
                <div>
                  <SectionTitle>Upstream response</SectionTitle>
                  <MockResponseNotice response={t.upstream_response} />
                  <pre className="rounded-lg border border-line bg-ink-900 p-3 font-mono text-[11.5px] whitespace-pre-wrap text-fg">{String(t.upstream_response.text ?? '')}</pre>
                </div>
              )}
              <details className="text-xs text-fg-subtle">
                <summary className="cursor-pointer hover:text-fg-muted">Raw trace JSON</summary>
                <pre className="mt-2 overflow-x-auto rounded bg-ink-900 p-3 font-mono text-[10.5px]">{JSON.stringify(t, null, 2)}</pre>
              </details>
            </>
          ) : null}
        </div>
      </motion.aside>
    </>
  )
}

export default function RequestExplorer() {
  const { overview } = useLive()
  const { id } = useParams()
  const navigate = useNavigate()
  const names = Object.fromEntries((overview?.nodes ?? []).map((n) => [n.url, n.name]))
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [strategy, setStrategy] = useState<'' | Strategy>('')
  const [node, setNode] = useState('')
  const [status, setStatus] = useState('')
  const [source, setSource] = useState('')
  const [win, setWin] = useState('all')
  const [page, setPage] = useState(0)
  const [newCount, setNewCount] = useState(0)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 250)
    return () => clearTimeout(t)
  }, [q])
  useEffect(() => setPage(0), [debouncedQ, strategy, node, status, source, win])

  const list = useAsync(
    () =>
      api.requests({
        limit: PAGE,
        offset: page * PAGE,
        q: debouncedQ || undefined,
        strategy: strategy || undefined,
        node: node || undefined,
        status: status || undefined,
        source: source || undefined,
        since: WINDOWS[win] ? Math.floor(Date.now() / 1000 - WINDOWS[win]!) : undefined,
      }),
    [debouncedQ, strategy, node, status, source, win, page],
  )
  useLiveEvents(['request.completed', 'request.failed'], () => setNewCount((c) => c + 1))

  const total = list.data?.total ?? 0
  const sel = 'rounded-lg border border-line-strong bg-ink-850 px-2.5 py-1.5 text-xs text-fg focus:border-violet/70 focus:outline-none'

  return (
    <div>
      <PageHeader
        title="Request Explorer"
        description="Every request the router has handled, persisted in SQLite with its full routing trace: node snapshot, candidate scores, scorer, attempts, timeline and response."
      />
      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <div className="relative min-w-56 flex-1">
            <Search className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fg-subtle" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search request id, prompt, session…" className={inputCls + ' py-1.5 pl-8 text-xs'} aria-label="Search requests" />
          </div>
          <select value={strategy} onChange={(e) => setStrategy(e.target.value as Strategy | '')} className={sel} aria-label="Filter by strategy">
            <option value="">All strategies</option>
            {(['kv_aware', 'least_loaded', 'round_robin'] as Strategy[]).map((s) => <option key={s} value={s}>{STRATEGY_LABEL[s]}</option>)}
          </select>
          <select value={node} onChange={(e) => setNode(e.target.value)} className={sel} aria-label="Filter by node">
            <option value="">All nodes</option>
            {(overview?.nodes ?? []).map((n) => <option key={n.url} value={n.name}>{n.name}</option>)}
          </select>
          <select value={status} onChange={(e) => setStatus(e.target.value)} className={sel} aria-label="Filter by status">
            <option value="">Any status</option>
            <option value="success">Success</option>
            <option value="failed">Failed</option>
          </select>
          <select value={source} onChange={(e) => setSource(e.target.value)} className={sel} aria-label="Filter by source">
            <option value="">Any source</option>
            {['playground', 'api', 'benchmark', 'simulation', 'scenario'].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <select value={win} onChange={(e) => setWin(e.target.value)} className={sel} aria-label="Time window">
            <option value="all">All time</option>
            <option value="5m">Last 5 min</option>
            <option value="1h">Last hour</option>
            <option value="24h">Last 24 h</option>
          </select>
          {newCount > 0 && (
            <Button size="sm" variant="primary" onClick={() => { setNewCount(0); setPage(0); void list.reload() }}>
              {newCount} new · refresh
            </Button>
          )}
        </div>
        {list.error && <div className="p-3"><ErrorState error={list.error} onRetry={list.reload} /></div>}
        {list.loading && !list.data ? (
          <div className="space-y-2 p-4">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-8" />)}</div>
        ) : !list.data?.items.length ? (
          <EmptyState title="No requests match" icon={<ScrollText className="size-4" />}>Requests from the Playground, benchmarks, bursts and direct API calls are recorded here.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1080px] text-xs" data-testid="request-table">
              <thead>
                <tr className="border-b border-line text-left text-[11px] text-fg-subtle uppercase">
                  {['Status', 'Request', 'Time', 'Prompt', 'Strategy', 'Uncertainty', 'Selected', 'Tried', 'Fallback', 'Router', 'Upstream', 'Source'].map((h) => (
                    <th key={h} className="px-3 py-2 font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((r) => (
                  <tr key={r.request_id} onClick={() => navigate(`/requests/${r.request_id}`)} className={cx('cursor-pointer border-b border-line/50 hover:bg-ink-750/50', id === r.request_id && 'bg-violet/[0.07]')}>
                    <td className="px-3 py-2"><StatusIndicator status={r.status} size="sm" /></td>
                    <td className="px-3 py-2 font-mono text-[11px] text-fg-muted">{r.request_id.slice(0, 8)}</td>
                    <td className="px-3 py-2 text-fg-muted tabular">{fmtTime(r.ts)}</td>
                    <td className="max-w-[260px] truncate px-3 py-2 text-fg" title={r.prompt_preview}>{r.prompt_preview}</td>
                    <td className="px-3 py-2"><span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-sm" style={{ background: STRATEGY_COLOR[r.strategy] }} />{STRATEGY_LABEL[r.strategy]}{r.scorer === 'rust' && <span className="text-fg-subtle">· rust</span>}</span></td>
                    <td className="px-3 py-2 tabular">{r.uncertainty?.toFixed(3) ?? '—'}</td>
                    <td className="px-3 py-2 font-medium">{nodeName(r.selected_node, names)}</td>
                    <td className="px-3 py-2 text-fg-muted">{r.tried_nodes.map((u) => nodeName(u, names)).join(' → ') || '—'}</td>
                    <td className="px-3 py-2">{r.fallback ? <Badge color="#fb923c">yes</Badge> : <span className="text-fg-subtle">no</span>}</td>
                    <td className="px-3 py-2 tabular">{fmtMs(r.router_latency_ms)}</td>
                    <td className="px-3 py-2 tabular">{fmtMs(r.upstream_latency_ms)}</td>
                    <td className="px-3 py-2 text-fg-subtle">{r.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center justify-between border-t border-line px-4 py-2 text-xs text-fg-muted">
          <span className="tabular">{total ? `${page * PAGE + 1}–${Math.min(total, (page + 1) * PAGE)} of ${total}` : '0 requests'}</span>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setPage((p) => p - 1)} icon={<ChevronLeft className="size-3.5" />}>Prev</Button>
            <Button size="sm" variant="ghost" disabled={(page + 1) * PAGE >= total} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="size-3.5" /></Button>
          </div>
        </div>
      </Card>
      <AnimatePresence>{id && <TraceDrawer key={id} id={id} names={names} onClose={() => navigate('/requests')} />}</AnimatePresence>
    </div>
  )
}
