import { AlertTriangle, Inbox, Loader2, RefreshCw } from 'lucide-react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(' ')
}

export function Card({ children, className, ...rest }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...rest} className={cx('rounded-xl border border-line bg-ink-800/80 shadow-[0_1px_0_0_rgb(255_255_255/0.02)_inset]', className)}>
      {children}
    </div>
  )
}

export function CardHeader({ title, subtitle, right, icon }: { title: ReactNode; subtitle?: ReactNode; right?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line/70 px-4 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-[13px] font-semibold tracking-tight text-fg">
          {icon && <span className="text-fg-subtle">{icon}</span>}
          {title}
        </div>
        {subtitle && <div className="mt-0.5 text-xs text-fg-subtle">{subtitle}</div>}
      </div>
      {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
    </div>
  )
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'
export function Button({
  variant = 'secondary',
  size = 'md',
  loading,
  icon,
  children,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md'; loading?: boolean; icon?: ReactNode }) {
  const styles: Record<Variant, string> = {
    primary: 'bg-violet text-white hover:bg-violet-soft border-transparent shadow-[0_0_0_1px_rgb(139_124_246/0.4),0_8px_24px_-8px_rgb(139_124_246/0.6)]',
    secondary: 'bg-ink-700 text-fg border-line-strong hover:bg-ink-750 hover:border-[#36446b]',
    ghost: 'bg-transparent text-fg-muted border-transparent hover:bg-ink-700 hover:text-fg',
    danger: 'bg-crit/10 text-[#fda4af] border-crit/40 hover:bg-crit/20',
  }
  return (
    <button
      {...rest}
      disabled={rest.disabled || loading}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-lg border font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet',
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-9 px-3.5 text-[13px]',
        styles[variant],
        className,
      )}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {children}
    </button>
  )
}

export function Badge({ children, color, className, title }: { children: ReactNode; color?: string; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={cx('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-none whitespace-nowrap', className)}
      style={color ? { color, borderColor: `${color}55`, background: `${color}14` } : undefined}
    >
      {children}
    </span>
  )
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div className={cx('relative overflow-hidden rounded-md bg-ink-700/70', className)} aria-hidden>
      <div className="absolute inset-0 -translate-x-full animate-[shimmer_1.6s_infinite] bg-gradient-to-r from-transparent via-white/[0.04] to-transparent" />
    </div>
  )
}

export function EmptyState({ title, children, icon, action }: { title: string; children?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <div className="grid size-10 place-items-center rounded-full border border-line bg-ink-750 text-fg-subtle">{icon ?? <Inbox className="size-4" />}</div>
      <div className="text-sm font-medium text-fg">{title}</div>
      {children && <div className="max-w-sm text-xs leading-relaxed text-fg-subtle">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

export function ErrorState({ error, onRetry, compact }: { error: Error | string; onRetry?: () => void; compact?: boolean }) {
  const msg = typeof error === 'string' ? error : error.message
  return (
    <div role="alert" className={cx('flex items-start gap-3 rounded-lg border border-crit/30 bg-crit/[0.06] text-sm', compact ? 'p-3' : 'p-4')}>
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-crit" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-[#fecdd3]">Request failed</div>
        <div className="mt-0.5 break-words text-xs text-fg-muted">{msg}</div>
      </div>
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry} icon={<RefreshCw className="size-3" />}>
          Retry
        </Button>
      )}
    </div>
  )
}

export function Label({ children, hint, htmlFor }: { children: ReactNode; hint?: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 flex items-baseline justify-between gap-2 text-xs font-medium text-fg-muted">
      <span>{children}</span>
      {hint && <span className="font-normal text-fg-subtle tabular">{hint}</span>}
    </label>
  )
}

export const inputCls =
  'w-full rounded-lg border border-line-strong bg-ink-850 px-3 py-2 text-[13px] text-fg placeholder:text-fg-subtle focus:border-violet/70 focus:outline-none focus:ring-2 focus:ring-violet/20 disabled:opacity-60'

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
  ariaLabel,
}: {
  value: T
  options: { value: T; label: ReactNode; color?: string }[]
  onChange: (v: T) => void
  size?: 'sm' | 'md'
  ariaLabel?: string
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="inline-flex rounded-lg border border-line-strong bg-ink-850 p-0.5">
      {options.map((o) => {
        const active = o.value === value
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cx(
              'flex items-center gap-1.5 rounded-md font-medium transition-colors',
              size === 'sm' ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs',
              active ? 'bg-ink-700 text-fg shadow-[0_0_0_1px_rgb(255_255_255/0.06)]' : 'text-fg-subtle hover:text-fg-muted',
            )}
          >
            {o.color && <span className="size-1.5 rounded-full" style={{ background: o.color }} />}
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50',
        checked ? 'border-violet/60 bg-violet/80' : 'border-line-strong bg-ink-700',
      )}
    >
      <span className={cx('inline-block size-3.5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[18px]' : 'translate-x-[2px]')} />
    </button>
  )
}

export function KV({ k, v, mono }: { k: ReactNode; v: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-xs">
      <span className="text-fg-subtle">{k}</span>
      <span className={cx('text-right text-fg tabular', mono && 'font-mono text-[11px]')}>{v}</span>
    </div>
  )
}

export function Meter({ value, color, className, label }: { value: number | null | undefined; color?: string; className?: string; label?: string }) {
  const v = Math.max(0, Math.min(1, value ?? 0))
  return (
    <div className={cx('h-1.5 w-full overflow-hidden rounded-full bg-ink-700', className)} role="meter" aria-valuenow={Math.round(v * 100)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${v * 100}%`, background: color ?? 'var(--color-violet)' }} />
    </div>
  )
}

export function PageHeader({ title, description, right }: { title: string; description?: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-lg font-semibold tracking-tight text-fg">{title}</h1>
        {description && <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-fg-muted">{description}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2">{right}</div>}
    </div>
  )
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <div className="mb-2 text-[11px] font-semibold tracking-wider text-fg-subtle uppercase">{children}</div>
}
