import { AnimatePresence, motion } from 'framer-motion'
import { useEffect, useRef, useState } from 'react'
import { useLiveEvents } from '../hooks/useLive'
import type { LiveEvent, NodeInfo } from '../types/api'
import { STATUS_COLOR, fmtPct } from '../utils/format'

interface Packet {
  id: number
  url: string
  kind: 'ok' | 'fail'
  delay: number
}

const W = 960
const CARD_W = 270
const CARD_H = 92
const GAP = 18

const STATUS_TEXT: Record<string, string> = {
  healthy: '● healthy',
  degraded: '▲ degraded',
  stale: '◷ stale',
  unreachable: '✕ unreachable',
  unknown: '○ unknown',
}

/**
 * Client → Router → Nodes. Packets are spawned only by real `request.completed`,
 * `request.failed` and `request.fallback` events from the router.
 */
export function NodeTopology({
  nodes,
  selected,
  onSelect,
  highlight,
}: {
  nodes: NodeInfo[]
  selected?: string | null
  onSelect?: (url: string) => void
  highlight?: { selected?: string | null; failed?: string[] }
}) {
  const [packets, setPackets] = useState<Packet[]>([])
  const [lastServed, setLastServed] = useState<Record<string, number>>({})
  const [lastFailed, setLastFailed] = useState<Record<string, number>>({})
  const pid = useRef(0)

  useLiveEvents(['request.completed', 'request.fallback', 'request.failed'], (e: LiveEvent) => {
    const d = e.data as { selected_node?: string; failed_node?: string; tried_nodes?: string[] }
    const now = Date.now()
    if (e.type === 'request.fallback' && d.failed_node) {
      const p = { id: ++pid.current, url: d.failed_node, kind: 'fail' as const, delay: 0 }
      setPackets((ps) => [...ps.slice(-24), p])
      setLastFailed((m) => ({ ...m, [d.failed_node!]: now }))
    } else if (e.type === 'request.completed' && d.selected_node) {
      const p = { id: ++pid.current, url: d.selected_node, kind: 'ok' as const, delay: 0 }
      setPackets((ps) => [...ps.slice(-24), p])
      setLastServed((m) => ({ ...m, [d.selected_node!]: now }))
    }
  })

  useEffect(() => {
    if (!packets.length) return
    const id = setTimeout(() => setPackets((ps) => ps.slice(1)), 1300)
    return () => clearTimeout(id)
  }, [packets])

  const n = Math.max(nodes.length, 1)
  const H = Math.max(300, n * (CARD_H + GAP) + 40)
  const client = { x: 70, y: H / 2 }
  const router = { x: 360, y: H / 2 }
  const nodeX = W - CARD_W - 20
  const pos = nodes.map((_, i) => ({ x: nodeX, y: 20 + i * (CARD_H + GAP) + (H - 40 - n * (CARD_H + GAP) + GAP) / 2 }))
  const posByUrl = new Map(nodes.map((nd, i) => [nd.url, pos[i]]))
  const now = Date.now()

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full select-none" role="img" aria-label="Request routing topology" data-testid="topology">
      <defs>
        <radialGradient id="routerGlow">
          <stop offset="0%" stopColor="#8b7cf6" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#8b7cf6" stopOpacity="0" />
        </radialGradient>
      </defs>

      {/* client -> router */}
      <line x1={client.x + 34} y1={client.y} x2={router.x - 52} y2={router.y} stroke="#2a3657" strokeWidth={2} />
      <line x1={client.x + 34} y1={client.y} x2={router.x - 52} y2={router.y} stroke="#8b7cf6" strokeOpacity={0.5} strokeWidth={2} className="flow-line" />

      {/* router -> nodes */}
      {nodes.map((nd, i) => {
        const p = pos[i]
        const failedRecently = now - (lastFailed[nd.url] ?? 0) < 1500 || highlight?.failed?.includes(nd.url)
        const servedRecently = now - (lastServed[nd.url] ?? 0) < 1500 || highlight?.selected === nd.url
        const color = nd.status !== 'healthy' ? '#3a2a36' : failedRecently ? '#f43f5e' : servedRecently ? '#8b7cf6' : '#2a3657'
        return (
          <g key={nd.url}>
            <line
              x1={router.x + 52}
              y1={router.y}
              x2={p.x}
              y2={p.y + CARD_H / 2}
              stroke={color}
              strokeWidth={servedRecently || failedRecently ? 2.5 : 1.5}
              strokeDasharray={nd.status === 'healthy' ? undefined : '4 6'}
            />
          </g>
        )
      })}

      {/* packets */}
      <AnimatePresence>
        {packets.map((pk) => {
          const p = posByUrl.get(pk.url)
          if (!p) return null
          const tx = p.x
          const ty = p.y + CARD_H / 2
          return (
            <motion.circle
              key={pk.id}
              r={5}
              fill={pk.kind === 'ok' ? '#a99ef9' : '#f43f5e'}
              initial={{ cx: client.x + 34, cy: client.y, opacity: 0 }}
              animate={{ cx: [client.x + 34, router.x, tx], cy: [client.y, router.y, ty], opacity: [0, 1, 1, 0] }}
              transition={{ duration: 1.1, ease: 'easeInOut', times: [0, 0.4, 1] }}
              exit={{ opacity: 0 }}
            />
          )
        })}
      </AnimatePresence>

      {/* client */}
      <g>
        <rect x={client.x - 34} y={client.y - 26} width={68} height={52} rx={10} fill="#131a2d" stroke="#2a3657" />
        <text x={client.x} y={client.y - 2} textAnchor="middle" fill="#e6e9f2" fontSize={12} fontWeight={600}>Client</text>
        <text x={client.x} y={client.y + 14} textAnchor="middle" fill="#6b7591" fontSize={10}>/generate</text>
      </g>

      {/* router */}
      <g>
        <circle cx={router.x} cy={router.y} r={90} fill="url(#routerGlow)" />
        <rect x={router.x - 52} y={router.y - 38} width={104} height={76} rx={14} fill="#161c33" stroke="#8b7cf6" strokeOpacity={0.6} />
        <text x={router.x} y={router.y - 8} textAnchor="middle" fill="#e6e9f2" fontSize={13} fontWeight={600}>Router</text>
        <text x={router.x} y={router.y + 9} textAnchor="middle" fill="#9aa3b8" fontSize={10}>score · rank</text>
        <text x={router.x} y={router.y + 23} textAnchor="middle" fill="#9aa3b8" fontSize={10}>forward · fallback</text>
      </g>

      {/* nodes */}
      {nodes.map((nd, i) => {
        const p = pos[i]
        const sc = STATUS_COLOR[nd.status] ?? '#6b7591'
        const util = nd.kv_utilization ?? 0
        const hot = util >= 0.8
        const isSel = selected === nd.url
        const failedRecently = now - (lastFailed[nd.url] ?? 0) < 1500
        return (
          <g
            key={nd.url}
            transform={`translate(${p.x} ${p.y})`}
            onClick={() => onSelect?.(nd.url)}
            className="cursor-pointer"
            role="button"
            tabIndex={0}
            aria-label={`Inspect ${nd.name}`}
            onKeyDown={(e) => e.key === 'Enter' && onSelect?.(nd.url)}
            data-testid={`topology-node-${nd.name}`}
          >
            <rect
              width={CARD_W}
              height={CARD_H}
              rx={12}
              fill={nd.status === 'healthy' ? '#111729' : '#1a1320'}
              stroke={isSel ? '#a99ef9' : failedRecently ? '#f43f5e' : nd.status === 'healthy' ? '#2a3657' : `${sc}88`}
              strokeWidth={isSel ? 2 : 1}
            />
            <rect x={0} y={14} width={3} height={CARD_H - 28} rx={1.5} fill={sc} />
            <text x={16} y={24} fill="#e6e9f2" fontSize={13} fontWeight={600}>{nd.name}</text>
            <text x={16 + nd.name.length * 8 + 8} y={24} fill="#6b7591" fontSize={10} fontFamily="JetBrains Mono Variable, monospace">
              {nd.url.replace(/^https?:\/\//, '')}
            </text>
            <text x={CARD_W - 12} y={24} textAnchor="end" fill={sc} fontSize={10.5} fontWeight={600}>
              {STATUS_TEXT[nd.status] ?? nd.status}
            </text>
            {/* KV bar */}
            <text x={16} y={47} fill="#6b7591" fontSize={10}>KV cache</text>
            <rect x={70} y={40} width={CARD_W - 130} height={8} rx={4} fill="#1d2740" />
            <motion.rect
              x={70}
              y={40}
              height={8}
              rx={4}
              fill={hot ? '#fb923c' : '#8b7cf6'}
              animate={{ width: Math.max(0, (CARD_W - 130) * util) }}
              transition={{ duration: 0.5 }}
            />
            <text x={CARD_W - 12} y={48} textAnchor="end" fill="#e6e9f2" fontSize={11} fontWeight={600}>
              {nd.kv_utilization === null ? '—' : fmtPct(util, 0)}
              {hot ? ' ▲' : ''}
            </text>
            <text x={16} y={72} fill="#9aa3b8" fontSize={10.5}>
              {nd.metrics ? `active ${nd.metrics.active_requests}` : 'no metrics'}
              {'   ·   '}served {nd.stats.selections}
              {'   ·   '}failed {nd.stats.failures}
            </text>
            <text x={CARD_W - 12} y={72} textAnchor="end" fill="#6b7591" fontSize={10}>{nd.backend}</text>
          </g>
        )
      })}
    </svg>
  )
}
