import type { ReactNode } from 'react'
import { Card, Skeleton, cx } from './ui'

export function MetricCard({
  label,
  value,
  sub,
  icon,
  loading,
  accent,
  className,
  testId,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  icon?: ReactNode
  loading?: boolean
  accent?: string
  className?: string
  testId?: string
}) {
  return (
    <Card className={cx('relative overflow-hidden px-4 py-3.5', className)} data-testid={testId}>
      {accent && <div className="absolute inset-x-0 top-0 h-px" style={{ background: `linear-gradient(90deg, transparent, ${accent}99, transparent)` }} />}
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-fg-subtle">
        <span>{label}</span>
        {icon && <span className="text-fg-subtle/80">{icon}</span>}
      </div>
      <div className="mt-2 text-[22px] leading-none font-semibold tracking-tight text-fg tabular" data-testid={testId ? `${testId}-value` : undefined}>
        {loading ? <Skeleton className="h-6 w-20" /> : value}
      </div>
      {sub && <div className="mt-2 truncate text-[11px] text-fg-subtle tabular">{loading ? <Skeleton className="h-3 w-28" /> : sub}</div>}
    </Card>
  )
}
