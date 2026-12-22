import type { LiveEvent } from '../types/api'

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed'

export interface LiveSocketOptions {
  url?: string
  onEvent: (event: LiveEvent) => void
  onState: (state: ConnectionState, info: { attempts: number; lastSeq: number }) => void
  /** Returns a one-time ticket for the handshake (authenticated deployments). */
  getTicket?: () => Promise<string | null>
  /** Injected for tests. */
  WebSocketImpl?: typeof WebSocket
}

/**
 * Reconnecting WebSocket client for /ws/events.
 *  - exponential backoff (0.5s → 10s) with jitter
 *  - resumes from the last seen `seq` (`?after=`), dropping duplicates and
 *    anything out of order, so consumers see a strictly increasing stream
 */
export class LiveSocket {
  private ws: WebSocket | null = null
  private attempts = 0
  private lastSeq = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private readonly opts: LiveSocketOptions

  constructor(opts: LiveSocketOptions) {
    this.opts = opts
  }

  private url(ticket: string | null): string {
    const proto = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss' : 'ws'
    const base = this.opts.url ?? `${(import.meta.env.VITE_WS_BASE as string | undefined) ?? `${proto}://${location.host}`}/ws/events`
    const q = new URLSearchParams()
    if (this.lastSeq) q.set('after', String(this.lastSeq))
    if (ticket) q.set('ticket', ticket)
    const qs = q.toString()
    return qs ? `${base}?${qs}` : base
  }

  start() {
    this.stopped = false
    void this.connect()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.ws?.close()
    this.ws = null
    this.opts.onState('closed', { attempts: this.attempts, lastSeq: this.lastSeq })
  }

  private async connect() {
    const Impl = this.opts.WebSocketImpl ?? WebSocket
    this.opts.onState(this.attempts ? 'reconnecting' : 'connecting', { attempts: this.attempts, lastSeq: this.lastSeq })
    let ticket: string | null = null
    if (this.opts.getTicket) {
      try {
        ticket = await this.opts.getTicket()
      } catch {
        // unauthenticated or router down: back off and try again
        this.scheduleReconnect()
        return
      }
      if (this.stopped) return
    }
    let ws: WebSocket
    try {
      ws = new Impl(this.url(ticket))
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      this.attempts = 0
      this.opts.onState('open', { attempts: 0, lastSeq: this.lastSeq })
    }
    ws.onmessage = (msg) => {
      let event: LiveEvent
      try {
        event = JSON.parse(msg.data as string)
      } catch {
        return
      }
      if (event.type === 'hello') {
        // hello carries a fresh snapshot; always deliver it
        this.opts.onEvent(event)
        // A hello below our last seq means the router restarted and its
        // sequence began again: resync, or every new event would be dropped.
        if (!this.lastSeq || event.seq < this.lastSeq) this.lastSeq = event.seq
        return
      }
      if (event.type === 'ping') return
      if (event.seq <= this.lastSeq) return // duplicate / replayed
      this.lastSeq = event.seq
      this.opts.onEvent(event)
    }
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null
      if (!this.stopped) this.scheduleReconnect()
    }
    ws.onerror = () => ws.close()
  }

  private scheduleReconnect() {
    if (this.stopped) return
    this.attempts += 1
    this.opts.onState('reconnecting', { attempts: this.attempts, lastSeq: this.lastSeq })
    const delay = Math.min(10_000, 500 * 2 ** Math.min(this.attempts - 1, 5)) * (0.75 + Math.random() * 0.5)
    this.timer = setTimeout(() => void this.connect(), delay)
  }
}
