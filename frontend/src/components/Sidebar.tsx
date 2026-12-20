import { motion } from 'framer-motion'
import {
  Activity,
  BrainCircuit,
  ChevronsLeft,
  ChevronsRight,
  FlaskConical,
  Gauge,
  Network,
  ScrollText,
  Settings2,
  TerminalSquare,
} from 'lucide-react'
import { NavLink } from 'react-router-dom'
import { cx } from './ui'

export const NAV = [
  { to: '/', label: 'System Overview', icon: Activity },
  { to: '/playground', label: 'Inference Playground', icon: TerminalSquare },
  { to: '/topology', label: 'Live Node Topology', icon: Network },
  { to: '/routing', label: 'Routing Intelligence', icon: BrainCircuit },
  { to: '/failure-lab', label: 'Failure Simulation Lab', icon: FlaskConical },
  { to: '/benchmarks', label: 'Benchmark Laboratory', icon: Gauge },
  { to: '/requests', label: 'Request Explorer', icon: ScrollText },
  { to: '/settings', label: 'System Configuration', icon: Settings2 },
] as const

export function Logo({ collapsed }: { collapsed: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 overflow-hidden">
      <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden>
        <rect width="32" height="32" rx="8" fill="#141a2e" stroke="#2a3657" />
        <circle cx="9" cy="16" r="3" fill="#8b7cf6" />
        <circle cx="23" cy="9" r="2.6" fill="#22d3ee" />
        <circle cx="23" cy="23" r="2.6" fill="#22d3ee" />
        <path d="M12 16 L20 10 M12 16 L20 22" stroke="#8b7cf6" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
      {!collapsed && (
        <div className="min-w-0 leading-tight">
          <div className="text-[14px] font-semibold tracking-tight text-fg">KVRoute</div>
          <div className="truncate text-[10.5px] text-fg-subtle">Uncertainty-Aware Inference Infrastructure</div>
        </div>
      )}
    </div>
  )
}

export function Sidebar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return (
    <motion.aside
      animate={{ width: collapsed ? 64 : 248 }}
      transition={{ duration: 0.2, ease: 'easeOut' }}
      className="sticky top-0 z-30 flex h-screen shrink-0 flex-col border-r border-line bg-ink-850/90 backdrop-blur"
    >
      <div className={cx('flex h-14 items-center border-b border-line', collapsed ? 'justify-center px-2' : 'px-4')}>
        <Logo collapsed={collapsed} />
      </div>
      <nav aria-label="Primary" className="flex-1 space-y-0.5 overflow-y-auto p-2">
        {NAV.map(({ to, label, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            end={to === '/'}
            title={collapsed ? label : undefined}
            className={({ isActive }) =>
              cx(
                'group relative flex items-center gap-3 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors',
                collapsed && 'justify-center',
                isActive ? 'bg-violet/10 text-fg' : 'text-fg-muted hover:bg-ink-700/60 hover:text-fg',
              )
            }
          >
            {({ isActive }) => (
              <>
                {isActive && <motion.span layoutId="nav-active" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-violet" />}
                <Icon className={cx('size-4 shrink-0', isActive ? 'text-violet-soft' : 'text-fg-subtle group-hover:text-fg-muted')} />
                {!collapsed && <span className="truncate">{label}</span>}
              </>
            )}
          </NavLink>
        ))}
      </nav>
      <button
        onClick={onToggle}
        className="m-2 flex items-center justify-center gap-2 rounded-lg border border-line py-1.5 text-xs text-fg-subtle hover:bg-ink-700 hover:text-fg"
        aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      >
        {collapsed ? <ChevronsRight className="size-4" /> : <><ChevronsLeft className="size-4" /> Collapse</>}
      </button>
    </motion.aside>
  )
}
