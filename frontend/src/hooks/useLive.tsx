import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '../services/api'
import { LiveSocket, type ConnectionState } from '../services/websocket'
import type { LiveEvent, Overview } from '../types/api'

type Listener = (e: LiveEvent) => void

interface LiveContextValue {
  overview: Overview | null
  overviewError: string | null
  connection: ConnectionState
  lastUpdated: number | null
  events: LiveEvent[]
  refresh: () => void
  subscribe: (fn: Listener) => () => void
}

const LiveContext = createContext<LiveContextValue | null>(null)

const MAX_EVENTS = 300
/** Event types that change what /api/overview reports. */
const OVERVIEW_TRIGGERS = new Set([
  'nodes.snapshot',
  'node.health_changed',
  'request.completed',
  'request.failed',
  'rust.status_changed',
  'rust.circuit_opened',
  'rust.circuit_closed',
  'config.updated',
  'simulation.reset',
  'simulation.node_updated',
  'benchmark.completed',
])

export function LiveProvider({ children, socketFactory }: { children: ReactNode; socketFactory?: (s: ConstructorParameters<typeof LiveSocket>[0]) => { start(): void; stop(): void } }) {
  const [overview, setOverview] = useState<Overview | null>(null)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  const [lastUpdated, setLastUpdated] = useState<number | null>(null)
  const [events, setEvents] = useState<LiveEvent[]>([])
  const listeners = useRef(new Set<Listener>())
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inflight = useRef(false)
  const lastFetch = useRef(0)
  const eventBuffer = useRef<LiveEvent[]>([])
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetchOverview = useCallback(async () => {
    if (inflight.current) return
    inflight.current = true
    lastFetch.current = Date.now()
    try {
      const o = await api.overview()
      setOverview(o)
      setOverviewError(null)
      setLastUpdated(Date.now())
    } catch (e) {
      setOverviewError((e as Error).message)
    } finally {
      inflight.current = false
    }
  }, [])

  // Throttle: at most one overview fetch per second, trailing edge.
  const scheduleOverview = useCallback(() => {
    if (pending.current) return
    const wait = Math.max(0, 1000 - (Date.now() - lastFetch.current))
    pending.current = setTimeout(() => {
      pending.current = null
      void fetchOverview()
    }, wait)
  }, [fetchOverview])

  useEffect(() => {
    void fetchOverview()
    const onEvent = (e: LiveEvent) => {
      if (e.type === 'hello') {
        setOverview(e.data as unknown as Overview)
        setOverviewError(null)
        setLastUpdated(Date.now())
        return
      }
      listeners.current.forEach((fn) => fn(e))
      if (e.type !== 'nodes.snapshot' && e.type !== 'benchmark.progress') {
        // batch event-list updates to one render per animation-ish tick
        eventBuffer.current.push(e)
        if (!flushTimer.current) {
          flushTimer.current = setTimeout(() => {
            flushTimer.current = null
            const batch = eventBuffer.current
            eventBuffer.current = []
            setEvents((prev) => [...batch.reverse(), ...prev].slice(0, MAX_EVENTS))
          }, 150)
        }
      }
      if (OVERVIEW_TRIGGERS.has(e.type)) scheduleOverview()
    }
    const factory = socketFactory ?? ((o) => new LiveSocket(o))
    const socket = factory({ onEvent, onState: (s) => setConnection(s), getTicket: () => api.wsTicket().then((r) => r.ticket) })
    socket.start()
    return () => {
      socket.stop()
      if (pending.current) clearTimeout(pending.current)
      if (flushTimer.current) clearTimeout(flushTimer.current)
    }
  }, [fetchOverview, scheduleOverview, socketFactory])

  // Fallback polling ONLY while the live socket is down.
  useEffect(() => {
    if (connection === 'open') return
    const id = setInterval(() => void fetchOverview(), 5000)
    return () => clearInterval(id)
  }, [connection, fetchOverview])

  const subscribe = useCallback((fn: Listener) => {
    listeners.current.add(fn)
    return () => {
      listeners.current.delete(fn)
    }
  }, [])

  const value = useMemo(
    () => ({ overview, overviewError, connection, lastUpdated, events, refresh: () => void fetchOverview(), subscribe }),
    [overview, overviewError, connection, lastUpdated, events, fetchOverview, subscribe],
  )
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>
}

export function useLive(): LiveContextValue {
  const ctx = useContext(LiveContext)
  if (!ctx) throw new Error('useLive must be used inside <LiveProvider>')
  return ctx
}

/** Subscribe to live events of given types for the lifetime of a component. */
export function useLiveEvents(types: string[], fn: Listener) {
  const { subscribe } = useLive()
  const ref = useRef(fn)
  ref.current = fn
  const key = types.join(',')
  useEffect(() => {
    const set = new Set(key.split(','))
    return subscribe((e) => {
      if (set.has(e.type)) ref.current(e)
    })
  }, [subscribe, key])
}
