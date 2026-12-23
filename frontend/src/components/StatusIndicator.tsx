import { AlertOctagon, CheckCircle2, CircleDashed, Clock, WifiOff, XCircle } from 'lucide-react'
import type { NodeStatus } from '../types/api'
import { STATUS_COLOR } from '../utils/format'
import { cx } from './ui'

const ICON: Record<NodeStatus | 'success' | 'failed', typeof CheckCircle2> = {
  healthy: CheckCircle2,
  success: CheckCircle2,
  degraded: AlertOctagon,
  stale: Clock,
  unreachable: WifiOff,
  failed: XCircle,
  unknown: CircleDashed,
}

const LABEL: Record<NodeStatus | 'success' | 'failed', string> = {
  healthy: 'Healthy',
  success: 'Success',
  degraded: 'Degraded',
  stale: 'Stale',
  unreachable: 'Unreachable',
  failed: 'Failed',
  unknown: 'Unknown',
}

/** Status is never colour-only: icon + label always accompany the hue. */
export function StatusIndicator({ status, size = 'md', className, showLabel = true }: { status: NodeStatus | 'success' | 'failed'; size?: 'sm' | 'md'; className?: string; showLabel?: boolean }) {
  const Icon = ICON[status] ?? CircleDashed
  const color = STATUS_COLOR[status] ?? '#6b7591'
  return (
    <span className={cx('inline-flex items-center gap-1.5 font-medium', size === 'sm' ? 'text-[11px]' : 'text-xs', className)} style={{ color }}>
      <Icon className={size === 'sm' ? 'size-3' : 'size-3.5'} aria-hidden />
      {showLabel ? <span>{LABEL[status]}</span> : <span className="sr-only">{LABEL[status]}</span>}
    </span>
  )
}

export function LiveDot({ state }: { state: 'open' | 'connecting' | 'reconnecting' | 'closed' }) {
  const color = state === 'open' ? '#34d399' : state === 'closed' ? '#f43f5e' : '#fbbf24'
  return (
    <span className="relative inline-flex size-2">
      {state === 'open' && <span className="absolute inset-0 animate-ping rounded-full opacity-40" style={{ background: color }} />}
      <span className="relative inline-flex size-2 rounded-full" style={{ background: color }} />
    </span>
  )
}
