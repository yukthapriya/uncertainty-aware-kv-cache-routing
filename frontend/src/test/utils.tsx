import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { vi } from 'vitest'
import { ToastProvider } from '../components/Toast'
import { LiveProvider } from '../hooks/useLive'

/** Route table: path prefix -> JSON body (or function / Error). */
export type Routes = Record<string, unknown>

export function mockFetch(routes: Routes) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const key = Object.keys(routes)
      .filter((k) => {
        const [method, path] = k.includes(' ') ? k.split(' ') : ['GET', k]
        return url.startsWith(path) && (init?.method ?? 'GET') === method
      })
      .sort((a, b) => b.length - a.length)[0]
    if (!key) return new Response(JSON.stringify({ detail: 'not mocked: ' + url }), { status: 404 })
    let body = routes[key]
    if (typeof body === 'function') body = await (body as (u: string, i?: RequestInit) => unknown)(url, init)
    if (body instanceof Response) return body
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fn)
  return { fn, calls }
}

export const fakeSocket = () => ({ start() {}, stop() {} })

export function renderWithProviders(ui: ReactNode, { route = '/' } = {}) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <ToastProvider>
        <LiveProvider socketFactory={fakeSocket}>{ui}</LiveProvider>
      </ToastProvider>
    </MemoryRouter>,
  )
}
