import type { NodeStatus, Strategy } from '../types/api'

export const STRATEGY_LABEL: Record<Strategy, string> = {
  kv_aware: 'KV-aware',
  least_loaded: 'Least-loaded',
  round_robin: 'Round-robin',
}

/** Categorical slots (validated, dark surface). Colour follows the entity. */
export const CAT = ['#8b7cf6', '#0ea5c6', '#d48806', '#e0559a'] as const
export const STRATEGY_COLOR: Record<Strategy, string> = {
  kv_aware: CAT[0],
  least_loaded: CAT[1],
  round_robin: CAT[2],
}

export const STATUS_COLOR: Record<NodeStatus | 'success' | 'failed', string> = {
  healthy: '#34d399',
  success: '#34d399',
  degraded: '#fb923c',
  stale: '#fbbf24',
  unreachable: '#f43f5e',
  failed: '#f43f5e',
  unknown: '#6b7591',
}

export const TERM_LABEL: Record<string, string> = {
  prefix_affinity: 'Session affinity',
  free_kv: 'Free KV capacity',
  load: 'Active load',
  uncertainty_x_pressure: 'Uncertainty × pressure',
  stale_penalty: 'Stale penalty',
}
export const TERM_ORDER = ['free_kv', 'prefix_affinity', 'load', 'uncertainty_x_pressure', 'stale_penalty']

/** Stable colour per node, by its index in the configured node list. */
export function nodeColor(url: string, allUrls: string[]): string {
  const i = allUrls.indexOf(url)
  return i >= 0 && i < CAT.length ? CAT[i] : '#6b7591'
}

export function shortUrl(url: string | null | undefined): string {
  if (!url) return '—'
  return url.replace(/^https?:\/\//, '')
}

export function nodeName(url: string | null | undefined, names: Record<string, string>): string {
  if (!url) return '—'
  return names[url] ?? shortUrl(url)
}

export function fmtMs(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—'
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`
  return `${v.toFixed(digits)} ms`
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined) return '—'
  return `${(v * 100).toFixed(digits)}%`
}

export function fmtNum(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined) return '—'
  return v.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

export function fmtScore(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  return (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(4)
}

export function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—'
  return new Date(ts * 1000).toLocaleTimeString(undefined, { hour12: false })
}

export function fmtDateTime(ts: number | null | undefined): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour12: false })}`
}

export function ago(ts: number | null | undefined, now = Date.now() / 1000): string {
  if (!ts) return 'never'
  const s = Math.max(0, now - ts)
  if (s < 1) return 'just now'
  if (s < 60) return `${Math.floor(s)}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  return `${Math.floor(s / 3600)}h ago`
}

export function fmtKv(used: number | undefined, cap: number | undefined, unit: 'mb' | 'percent' | undefined): string {
  if (used === undefined || cap === undefined) return '—'
  if (unit === 'percent') return `${used}% of 100%`
  return `${(used / 1024).toFixed(1)} / ${(cap / 1024).toFixed(1)} GB`
}

export function fmtDuration(s: number): string {
  if (s < 60) return `${Math.floor(s)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
