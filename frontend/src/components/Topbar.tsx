import { Cpu, Server } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useLive } from '../hooks/useLive'
import { STRATEGY_COLOR, STRATEGY_LABEL } from '../utils/format'
import { NAV } from './Sidebar'
import { LiveDot } from './StatusIndicator'
import { Badge } from './ui'

function useNow(interval = 1000) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), interval)
    return () => clearInterval(id)
  }, [interval])
  return now
}

export function Topbar() {
  const { overview, connection, lastUpdated } = useLive()
  const loc = useLocation()
  const now = useNow()
  const page = NAV.find((n) => (n.to === '/' ? loc.pathname === '/' : loc.pathname.startsWith(n.to)))
  const connLabel = { open: 'Live', connecting: 'Connecting…', reconnecting: 'Reconnecting…', closed: 'Disconnected' }[connection]
  const rust = overview?.rust
  const rustColor = !rust ? '#6b7591' : rust.status === 'up' ? '#34d399' : rust.status === 'disabled' ? '#6b7591' : '#f43f5e'

  return (
    <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-line bg-ink-900/80 px-5 backdrop-blur">
      <div className="flex min-w-0 items-center gap-2 text-[13px]">
        <span className="text-fg-subtle">KVRoute</span>
        <span className="text-fg-subtle/60">/</span>
        <span className="truncate font-medium text-fg">{page?.label ?? 'Not found'}</span>
      </div>
      <div className="flex items-center gap-2.5 text-xs">
        {overview && (
          <>
            <Badge color={overview.backend_mode === 'mock' ? '#fbbf24' : '#22d3ee'} title="Inference backend mode">
              <Server className="size-3" /> {overview.backend_mode === 'mock' ? 'Mock backend' : overview.backend_mode === 'vllm' ? 'vLLM backend' : 'Mixed backends'}
            </Badge>
            <Badge color={STRATEGY_COLOR[overview.default_strategy]} title="Default routing strategy">
              {STRATEGY_LABEL[overview.default_strategy]}
            </Badge>
            <Badge color={rustColor} title={rust?.error ?? 'Rust scorer status'}>
              <Cpu className="size-3" /> Rust {rust?.status ?? '…'}
            </Badge>
          </>
        )}
        <div className="ml-1 flex items-center gap-2 rounded-lg border border-line bg-ink-800 px-2.5 py-1.5" data-testid="connection-status">
          <LiveDot state={connection} />
          <span className="font-medium text-fg-muted">{connLabel}</span>
          <span className="hidden text-fg-subtle tabular sm:inline">
            {lastUpdated ? `· updated ${Math.max(0, Math.round((now - lastUpdated) / 1000))}s ago` : ''}
          </span>
        </div>
      </div>
    </header>
  )
}
