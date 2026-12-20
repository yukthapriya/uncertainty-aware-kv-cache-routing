import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { TimeBucket } from '../types/api'
import { fmtMs, fmtTime } from '../utils/format'
import { ChartTooltip, axisProps, gridProps } from './ChartTooltip'

/** Router (end-to-end inside the router) vs upstream latency per 5 s bucket. One axis, one unit. */
export function LatencyChart({ data, height = 220 }: { data: TimeBucket[]; height?: number }) {
  const rows = data.map((b) => ({ t: fmtTime(b.ts), router: b.avg_router_latency_ms, upstream: b.avg_upstream_latency_ms }))
  return (
    <div style={{ height }}>
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ top: 8, right: 12, left: -8, bottom: 0 }}>
          <CartesianGrid {...gridProps} />
          <XAxis dataKey="t" {...axisProps} minTickGap={48} />
          <YAxis {...axisProps} unit=" ms" width={64} />
          <Tooltip content={<ChartTooltip formatter={(v) => fmtMs(v)} />} cursor={{ stroke: '#3a4566' }} />
          <Legend iconType="plainline" wrapperStyle={{ fontSize: 11, color: '#9aa3b8' }} />
          <Line type="monotone" dataKey="router" name="Router (total)" stroke="#8b7cf6" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
          <Line type="monotone" dataKey="upstream" name="Upstream" stroke="#0ea5c6" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}
