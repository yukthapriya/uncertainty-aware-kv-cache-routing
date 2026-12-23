/* Shared Recharts tooltip: text in text inks, colour only on the swatch. */
interface Item {
  name?: string | number
  value?: number | string | (number | string)[]
  color?: string
  dataKey?: string | number
  payload?: Record<string, unknown>
}

export function ChartTooltip({
  active,
  payload,
  label,
  formatter,
  labelFormatter,
}: {
  active?: boolean
  payload?: Item[]
  label?: string | number
  formatter?: (v: number, name: string) => string
  labelFormatter?: (l: string | number) => string
}) {
  if (!active || !payload?.length) return null
  return (
    <div className="min-w-36 rounded-lg border border-line-strong bg-ink-750/95 px-3 py-2 text-xs shadow-xl backdrop-blur">
      {label !== undefined && label !== '' && <div className="mb-1.5 font-medium text-fg-muted">{labelFormatter ? labelFormatter(label) : label}</div>}
      <div className="space-y-1">
        {payload.map((p, i) => (
          <div key={i} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-1.5 text-fg-muted">
              <span className="size-2 rounded-sm" style={{ background: p.color }} />
              {String(p.name)}
            </span>
            <span className="font-medium text-fg tabular">
              {typeof p.value === 'number' ? (formatter ? formatter(p.value, String(p.name)) : p.value.toLocaleString()) : String(p.value ?? '—')}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

export const axisProps = {
  stroke: '#3a4566',
  tick: { fill: '#6b7591', fontSize: 11 },
  tickLine: false,
  axisLine: { stroke: '#1d2740' },
} as const

export const gridProps = { stroke: '#1d2740', strokeDasharray: '3 3', vertical: false } as const
