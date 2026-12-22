import { Cpu, KeyRound, Radio, RefreshCw, Save, Server, Settings2, SlidersHorizontal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { LiveDot } from '../components/StatusIndicator'
import { useToast } from '../components/Toast'
import { Badge, Button, Card, CardHeader, ErrorState, KV, Label, PageHeader, Segmented, Skeleton, Toggle, inputCls } from '../components/ui'
import { useAsync } from '../hooks/useAsync'
import { useLive, useLiveEvents } from '../hooks/useLive'
import { useAuth } from '../components/AuthGate'
import { api } from '../services/api'
import type { Strategy, SystemConfig, Weights } from '../types/api'
import { STRATEGY_COLOR, STRATEGY_LABEL, ago, fmtMs, fmtTime } from '../utils/format'

interface Draft {
  default_strategy: Strategy
  weights: Weights
  polling_interval_s: number
  stale_after_s: number
  degrade_duration_s: number
  forward_timeout_s: number
  max_active_requests: number
}

function toDraft(c: SystemConfig): Draft {
  return {
    default_strategy: c.router.default_strategy,
    weights: { ...c.weights },
    polling_interval_s: c.polling.interval_s,
    stale_after_s: c.polling.stale_after_s,
    degrade_duration_s: c.polling.degrade_duration_s,
    forward_timeout_s: c.timeouts.forward_request_timeout_s,
    max_active_requests: c.router.max_active_requests,
  }
}

function NumberField({ label, value, onChange, step = 1, min, max, hint }: { label: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number; hint?: string }) {
  const id = `f-${label.replace(/\W+/g, '-')}`
  return (
    <div>
      <Label htmlFor={id} hint={hint}>{label}</Label>
      <input id={id} type="number" value={value} step={step} min={min} max={max} onChange={(e) => onChange(e.target.value === '' ? NaN : +e.target.value)} className={inputCls + ' py-1.5 font-mono text-[12px]'} />
    </div>
  )
}

export default function Settings() {
  const { connection, overview } = useLive()
  const toast = useToast()
  const cfg = useAsync(() => api.config(), [])
  useLiveEvents(['rust.status_changed', 'config.updated'], () => void cfg.reload())
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const { session, signOut } = useAuth()

  useEffect(() => {
    if (cfg.data && !draft) setDraft(toDraft(cfg.data))
  }, [cfg.data, draft])

  const c = cfg.data
  const dirty = c && draft && JSON.stringify(toDraft(c)) !== JSON.stringify(draft)

  async function save() {
    if (!draft) return
    setSaving(true)
    setSaveError(null)
    try {
      const updated = await api.patchConfig(draft)
      cfg.setData(updated)
      setDraft(toDraft(updated))
      toast('success', 'Configuration applied', 'Changes are live in the router (not persisted to config.yaml).')
    } catch (e) {
      setSaveError((e as Error).message)
      toast('error', 'Rejected by backend validation', (e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function toggleRust(v: boolean) {
    try {
      const updated = await api.patchConfig({ rust_enabled: v })
      cfg.setData(updated)
      toast('success', `Rust scorer ${v ? 'enabled' : 'disabled'}`, v ? 'KV-aware routing will call the Rust service.' : 'KV-aware routing will score in Python.')
    } catch (e) {
      toast('error', 'Could not change Rust scorer', (e as Error).message)
    }
  }

  async function checkRust() {
    setChecking(true)
    try {
      const r = await api.rustHealth()
      toast(r.status === 'up' ? 'success' : 'error', `Rust scorer ${r.status}`, r.error ?? (r.health_latency_ms != null ? `health check ${fmtMs(r.health_latency_ms)}` : undefined))
      void cfg.reload()
    } finally {
      setChecking(false)
    }
  }

  const rust = c?.rust_scorer
  const rustColor = rust?.status === 'up' ? '#34d399' : rust?.status === 'disabled' ? '#6b7591' : '#f43f5e'

  return (
    <div>
      <PageHeader
        title="System Configuration"
        description="Live router configuration from GET /api/config. Safe settings can be changed at runtime; the backend validates every change. Secrets are never sent to the browser."
        right={
          <>
            <Button variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={() => { setDraft(null); void cfg.reload() }}>Reload</Button>
            <Button variant="primary" icon={<Save className="size-3.5" />} disabled={!dirty} loading={saving} onClick={save} data-testid="save-config">Apply changes</Button>
          </>
        }
      />
      {cfg.error && <ErrorState error={cfg.error} onRetry={cfg.reload} />}
      {saveError && <div className="mb-4"><ErrorState error={saveError} /></div>}
      {!c || !draft ? (
        <div className="grid gap-4 lg:grid-cols-2"><Skeleton className="h-72" /><Skeleton className="h-72" /></div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader title="Router" icon={<Settings2 className="size-3.5" />} right={<Badge color={c.backend_mode === 'mock' ? '#fbbf24' : '#22d3ee'}>backend: {c.backend_mode}</Badge>} />
            <div className="space-y-4 p-4">
              <div>
                <Label>Default routing strategy</Label>
                <Segmented ariaLabel="Default strategy" value={draft.default_strategy} onChange={(v) => setDraft({ ...draft, default_strategy: v })} options={(['kv_aware', 'least_loaded', 'round_robin'] as Strategy[]).map((s) => ({ value: s, label: STRATEGY_LABEL[s], color: STRATEGY_COLOR[s] }))} />
                <div className="mt-1 text-[11px] text-fg-subtle">Used when a /generate request omits routing_strategy.</div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <NumberField label="Max active requests" hint="load_ratio denominator" value={draft.max_active_requests} min={1} onChange={(v) => setDraft({ ...draft, max_active_requests: v })} />
                <NumberField label="Forward timeout (s)" value={draft.forward_timeout_s} step={0.5} min={0.5} onChange={(v) => setDraft({ ...draft, forward_timeout_s: v })} />
              </div>
              <div className="border-t border-line pt-3">
                <KV k="Generate path (mock backend)" v={c.router.generate_path} mono />
                <KV k="Simulation controls" v={c.simulation_enabled ? 'enabled (mock only)' : 'disabled'} />
                <KV k="Authentication" v={c.auth?.enabled ? 'required (bearer token)' : 'disabled (local demo)'} />
                <KV k="Request history" v={`${c.storage.engine} · ${c.storage.path}`} mono />
                <KV k="Benchmark target" v={String(c.benchmark.router_url)} mono />
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader title="Rust scorer" icon={<Cpu className="size-3.5" />} right={<Badge color={rustColor}>{rust?.status}</Badge>} />
            <div className="space-y-3 p-4">
              <div className="flex items-center justify-between rounded-lg border border-line px-3 py-2.5">
                <div>
                  <div className="text-[13px] font-medium text-fg">Use Rust for KV-aware scoring</div>
                  <div className="text-[11px] text-fg-subtle">When it's off or unreachable, the router scores in Python with the same formula.</div>
                </div>
                <Toggle checked={!!rust?.enabled} onChange={toggleRust} label="Rust scorer enabled" />
              </div>
              <KV k="URL" v={rust?.url ?? '—'} mono />
              <KV k="Reachable" v={rust?.reachable ? 'yes' : 'no'} />
              <KV k="Version / uptime" v={rust?.version ? `${rust.version} · ${Math.round(rust.uptime_seconds ?? 0)}s` : '—'} />
              <KV k="Last health check" v={rust?.last_checked_ts ? `${fmtTime(rust.last_checked_ts)} (${fmtMs(rust.health_latency_ms)})` : '—'} />
              <KV k="Score calls ok / failed" v={`${rust?.calls_ok ?? 0} / ${rust?.calls_failed ?? 0}`} />
              <KV k="Last score call" v={rust?.last_call_ts ? `${ago(rust.last_call_ts)} · ${fmtMs(rust.last_call_ms)}` : 'never'} />
              <KV k="Python fallbacks (since start)" v={overview?.rust_fallbacks ?? '—'} />
              <KV k="Scorer timeout (hard limit)" v={`${c.timeouts.rust_scorer_timeout_s}s · ${rust?.timeouts ?? 0} timed out`} />
              <KV
                k="Circuit breaker"
                v={
                  <span data-testid="rust-circuit">
                    {rust?.circuit ?? '—'}
                    {rust?.circuit === 'open' && rust.circuit_open_until_ts ? ` until ${new Date(rust.circuit_open_until_ts * 1000).toLocaleTimeString()}` : ''}
                    {` · ${rust?.skipped_calls ?? 0} skipped · opens after ${c.timeouts.rust_failure_threshold ?? '—'} failures for ${c.timeouts.rust_cooldown_s ?? '—'}s`}
                  </span>
                }
              />
              <KV k="When Rust is unavailable" v={c.timeouts.rust_on_failure === 'reject' ? 'reject request (503)' : 'score in Python'} />
              {rust?.error && <div className="rounded-md border border-crit/30 bg-crit/5 px-3 py-2 font-mono text-[11px] text-[#fda4af]">{rust.error}</div>}
              <Button size="sm" onClick={checkRust} loading={checking} icon={<RefreshCw className="size-3" />}>Run health check</Button>
            </div>
          </Card>

          <Card>
            <CardHeader title="KV-aware scoring weights" subtitle="score = affinity·aff + α·free_kv − β·load − γ·uncertainty·pressure − δ·stale" icon={<SlidersHorizontal className="size-3.5" />} />
            <div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3">
              {(['alpha', 'beta', 'gamma', 'delta', 'affinity'] as const).map((k) => (
                <NumberField key={k} label={k === 'affinity' ? 'affinity' : `${{ alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ' }[k]} (${k})`} value={draft.weights[k]} step={0.05} min={0} max={10} onChange={(v) => setDraft({ ...draft, weights: { ...draft.weights, [k]: v } })} />
              ))}
            </div>
            <div className="border-t border-line px-4 py-3">
              <div className="mb-1 text-[11px] font-medium text-fg-subtle">Uncertainty estimator: {c.uncertainty_estimator.type ?? 'heuristic'} (read-only)</div>
              <div className="font-mono text-[11px] text-fg-muted">
                {Object.entries(c.uncertainty_estimator.params ?? {}).map(([k, v]) => `${k}=${v}`).join(' · ')}
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader title="Health polling" icon={<Radio className="size-3.5" />} />
            <div className="grid grid-cols-2 gap-3 p-4">
              <NumberField label="Poll interval (s)" value={draft.polling_interval_s} step={0.5} min={0.5} max={60} onChange={(v) => setDraft({ ...draft, polling_interval_s: v })} />
              <NumberField label="Stale after (s)" hint="> interval" value={draft.stale_after_s} step={1} min={1} onChange={(v) => setDraft({ ...draft, stale_after_s: v })} />
              <NumberField label="Degrade window (s)" hint="after a failed forward" value={draft.degrade_duration_s} step={1} min={0} onChange={(v) => setDraft({ ...draft, degrade_duration_s: v })} />
              <div>
                <Label>Metrics timeout</Label>
                <div className="py-1.5 font-mono text-[12px] text-fg-muted">{c.polling.metrics_timeout_s}s (config.yaml)</div>
              </div>
            </div>
          </Card>

          <Card>
            <CardHeader title="Node endpoints" icon={<Server className="size-3.5" />} subtitle="From config.yaml / KVROUTE_NODES (restart to change)" />
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left text-[11px] text-fg-subtle uppercase">
                  <th className="px-4 py-2 font-medium">Name</th>
                  <th className="px-4 py-2 font-medium">URL</th>
                  <th className="px-4 py-2 font-medium">Backend</th>
                  <th className="px-4 py-2 font-medium">Model</th>
                </tr>
              </thead>
              <tbody>
                {c.nodes.map((n) => (
                  <tr key={n.url} className="border-b border-line/50 last:border-0">
                    <td className="px-4 py-2 font-medium">{n.name}</td>
                    <td className="px-4 py-2 font-mono text-[11px] text-fg-muted">{n.url}</td>
                    <td className="px-4 py-2"><Badge color={n.backend === 'mock' ? '#fbbf24' : '#22d3ee'}>{n.backend}</Badge></td>
                    <td className="px-4 py-2 text-fg-muted">{n.model ?? (n.backend === 'vllm' ? 'auto (/v1/models)' : '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card>
            <CardHeader title="Live connection & access" icon={<KeyRound className="size-3.5" />} />
            <div className="space-y-3 p-4">
              <div className="flex items-center gap-2 text-xs">
                <LiveDot state={connection} />
                <span className="text-fg">WebSocket {connection}</span>
                <span className="text-fg-subtle">· {c.websocket.path} · {c.websocket.clients} client(s) connected</span>
              </div>
              <div data-testid="access-panel">
                {session?.auth_enabled ? (
                  <>
                    <KV k="Authentication" v="enabled" />
                    <KV k="Signed in as" v={session.role ?? '—'} />
                    <div className="mt-2 flex items-center justify-between gap-3">
                      <span className="text-[11px] text-fg-subtle">
                        {session.role === 'admin' ? 'Full control.' : 'Read and generate only; admin actions return 403.'} Token kept in this tab only.
                      </span>
                      <Button size="sm" onClick={signOut} data-testid="sign-out">Sign out</Button>
                    </div>
                  </>
                ) : (
                  <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] leading-relaxed text-warn" data-testid="auth-disabled-warning">
                    Authentication is disabled: anyone who can reach this router can read request history and use admin
                    actions. Fine on localhost; before exposing it, set KVROUTE_API_TOKEN and KVROUTE_ADMIN_TOKEN.
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>
      )}
    </div>
  )
}
