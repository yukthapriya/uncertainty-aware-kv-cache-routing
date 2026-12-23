import { Network, Send } from 'lucide-react'
import { useState } from 'react'
import { NodeInspector } from '../components/NodeInspector'
import { NodeTopology } from '../components/NodeTopology'
import { StatusIndicator } from '../components/StatusIndicator'
import { useToast } from '../components/Toast'
import { Badge, Button, Card, CardHeader, EmptyState, ErrorState, Meter, PageHeader, Skeleton } from '../components/ui'
import { useLive } from '../hooks/useLive'
import { api } from '../services/api'
import { ago, fmtKv, fmtPct } from '../utils/format'

export default function Topology() {
  const { overview, overviewError, refresh } = useLive()
  const toast = useToast()
  const [inspect, setInspect] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const nodes = overview?.nodes ?? []

  async function sendOne() {
    setSending(true)
    try {
      const r = await api.generateAs({ prompt: 'Topology probe: explain KV-cache aware routing.', session_id: `probe-${Date.now() % 7}` }, 'playground')
      toast('success', `Routed to ${nodes.find((n) => n.url === r.selected_node)?.name ?? r.selected_node}`, r.fallback ? 'after fallback' : undefined)
    } catch (e) {
      toast('error', 'Request failed', (e as Error).message)
    } finally {
      setSending(false)
    }
  }

  return (
    <div>
      <PageHeader
        title="Live Node Topology"
        description="Every registered inference node, its health and KV-cache state. Request packets animate only when the router emits a real completion or fallback event. Click a node to inspect it."
        right={
          <Button onClick={sendOne} loading={sending} icon={<Send className="size-3.5" />} variant="primary">
            Send a request
          </Button>
        }
      />
      {overviewError && !overview && <ErrorState error={overviewError} onRetry={refresh} />}
      <Card>
        <CardHeader
          title="Client → Router → Inference nodes"
          icon={<Network className="size-3.5" />}
          right={
            <div className="flex flex-wrap gap-2 text-[11px] text-fg-subtle">
              <span className="inline-flex items-center gap-1"><span className="h-0.5 w-4 bg-violet" /> served</span>
              <span className="inline-flex items-center gap-1"><span className="h-0.5 w-4 bg-crit" /> failed attempt</span>
              <span className="inline-flex items-center gap-1"><span className="h-0.5 w-4 border-t border-dashed border-fg-subtle" /> unhealthy</span>
              <span className="inline-flex items-center gap-1"><span className="h-2 w-3 rounded-sm bg-serious" /> KV ≥ 80%</span>
            </div>
          }
        />
        <div className="p-4">
          {!overview ? <Skeleton className="h-[340px]" /> : nodes.length ? <NodeTopology nodes={nodes} selected={inspect} onSelect={setInspect} /> : <EmptyState title="No nodes registered" />}
        </div>
      </Card>

      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {nodes.map((n) => (
          <button key={n.url} onClick={() => setInspect(n.url)} className="text-left" data-testid={`node-card-${n.name}`}>
            <Card className="p-4 transition-colors hover:border-line-strong">
              <div className="flex items-start justify-between">
                <div>
                  <div className="text-sm font-semibold text-fg">{n.name}</div>
                  <div className="font-mono text-[11px] text-fg-subtle">{n.url}</div>
                </div>
                <StatusIndicator status={n.status} size="sm" />
              </div>
              <div className="mt-3 flex items-center gap-2">
                <Meter value={n.kv_utilization} color={(n.kv_utilization ?? 0) >= 0.8 ? '#fb923c' : '#8b7cf6'} label="KV utilisation" />
                <span className="w-11 text-right text-xs font-semibold tabular">{fmtPct(n.kv_utilization, 0)}</span>
              </div>
              <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
                <div><div className="text-fg-subtle">KV used/total</div><div className="text-fg tabular">{fmtKv(n.metrics?.kv_used_mb, n.metrics?.kv_capacity_mb, n.metrics?.kv_unit)}</div></div>
                <div><div className="text-fg-subtle">Active req.</div><div className="text-fg tabular">{n.metrics?.active_requests ?? '—'}</div></div>
                <div><div className="text-fg-subtle">Served / failed</div><div className="text-fg tabular">{n.stats.selections} / {n.stats.failures}</div></div>
                <div><div className="text-fg-subtle">Failure ratio</div><div className="text-fg tabular">{n.stats.failure_ratio === null ? '—' : fmtPct(n.stats.failure_ratio, 0)}</div></div>
                <div><div className="text-fg-subtle">Last update</div><div className="text-fg tabular">{ago(n.last_updated_ts)}</div></div>
                <div><div className="text-fg-subtle">Backend</div><div><Badge color={n.backend === 'mock' ? '#fbbf24' : '#22d3ee'}>{n.backend}</Badge></div></div>
              </div>
              {n.last_error && <div className="mt-2 truncate font-mono text-[10.5px] text-[#fda4af]" title={n.last_error}>{n.last_error}</div>}
            </Card>
          </button>
        ))}
      </div>
      <NodeInspector nodeId={inspect} onClose={() => setInspect(null)} />
    </div>
  )
}
