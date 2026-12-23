import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react'
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react'

type Kind = 'success' | 'error' | 'info'
interface Toast {
  id: number
  kind: Kind
  title: string
  body?: string
}

const ToastCtx = createContext<{ push: (kind: Kind, title: string, body?: string) => void } | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const id = useRef(0)
  const dismiss = useCallback((tid: number) => setToasts((t) => t.filter((x) => x.id !== tid)), [])
  const push = useCallback(
    (kind: Kind, title: string, body?: string) => {
      const tid = ++id.current
      setToasts((t) => [...t.slice(-3), { id: tid, kind, title, body }])
      setTimeout(() => dismiss(tid), kind === 'error' ? 7000 : 4000)
    },
    [dismiss],
  )
  const value = useMemo(() => ({ push }), [push])
  const Icon = { success: CheckCircle2, error: AlertTriangle, info: Info }
  const color = { success: '#34d399', error: '#f43f5e', info: '#8b7cf6' }
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
        <AnimatePresence initial={false}>
          {toasts.map((t) => {
            const I = Icon[t.kind]
            return (
              <motion.div
                key={t.id}
                layout
                initial={{ opacity: 0, y: 12, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, x: 24 }}
                transition={{ duration: 0.18 }}
                className="pointer-events-auto flex items-start gap-2.5 rounded-lg border border-line-strong bg-ink-750/95 p-3 shadow-2xl backdrop-blur"
                role={t.kind === 'error' ? 'alert' : 'status'}
              >
                <I className="mt-0.5 size-4 shrink-0" style={{ color: color[t.kind] }} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-fg">{t.title}</div>
                  {t.body && <div className="mt-0.5 break-words text-xs text-fg-muted">{t.body}</div>}
                </div>
                <button onClick={() => dismiss(t.id)} className="text-fg-subtle hover:text-fg" aria-label="Dismiss">
                  <X className="size-3.5" />
                </button>
              </motion.div>
            )
          })}
        </AnimatePresence>
      </div>
    </ToastCtx.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastCtx)
  if (!ctx) throw new Error('useToast outside ToastProvider')
  return ctx.push
}
