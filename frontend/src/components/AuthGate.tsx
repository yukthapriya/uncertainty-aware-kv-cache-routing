import { KeyRound, LogIn } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ApiError, UNAUTHORIZED_EVENT, api, setToken, type AuthSession } from '../services/api'
import { Logo } from './Sidebar'
import { Button, Card, ErrorState, Skeleton, inputCls } from './ui'

interface AuthContextValue {
  session: AuthSession | null
  signOut: () => void
}

const AuthContext = createContext<AuthContextValue>({ session: null, signOut: () => {} })

export function useAuth() {
  return useContext(AuthContext)
}

/**
 * Asks the router whether authentication is enabled (GET /api/auth/session,
 * the only public API endpoint) and renders the console only once the stored
 * token is accepted. Any 401 from the API returns the user to this screen.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(null)
  const [phase, setPhase] = useState<'checking' | 'signin' | 'ready' | 'error'>('checking')
  const [error, setError] = useState<ApiError | null>(null)
  const [signinError, setSigninError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const check = useCallback(async (): Promise<AuthSession | null> => {
    try {
      const s = await api.session()
      setSession(s)
      setError(null)
      setPhase(s.auth_enabled && !s.authenticated ? 'signin' : 'ready')
      return s
    } catch (e) {
      setError(e as ApiError)
      setPhase('error')
      return null
    }
  }, [])

  useEffect(() => {
    void check()
    const onUnauthorized = () => void check()
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [check])

  const signOut = useCallback(() => {
    setToken(null)
    void check()
  }, [check])

  async function submit(e: FormEvent) {
    e.preventDefault()
    const value = draft.trim()
    if (!value) return
    setSubmitting(true)
    setSigninError(null)
    setToken(value)
    const s = await check()
    if (s && !s.authenticated) {
      setToken(null)
      setSigninError('Token not accepted.')
    }
    setDraft('')
    setSubmitting(false)
  }

  if (phase === 'checking') {
    return (
      <div className="grid min-h-screen place-items-center">
        <Skeleton className="h-40 w-[380px]" />
      </div>
    )
  }
  if (phase === 'error') {
    return (
      <div className="grid min-h-screen place-items-center p-6">
        <div className="w-full max-w-md">
          <ErrorState error={error ?? 'Router unreachable'} onRetry={() => void check()} />
        </div>
      </div>
    )
  }
  if (phase === 'signin') {
    return (
      <div className="grid min-h-screen place-items-center p-6">
        <Card className="w-full max-w-[420px] p-6">
          <div className="mb-5">
            <Logo collapsed={false} />
          </div>
          <h1 className="text-[17px] font-semibold text-fg">Sign in</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-fg-muted">
            This deployment requires an access token. An <b className="text-fg">API token</b> can view data and send
            requests; an <b className="text-fg">admin token</b> can also change configuration, run benchmarks and use the
            failure lab.
          </p>
          <form className="mt-5 space-y-3" onSubmit={submit} data-testid="signin-form">
            <label htmlFor="signin-token" className="block text-xs font-medium text-fg-muted">
              Access token
            </label>
            <input
              id="signin-token"
              data-testid="signin-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className={inputCls}
              autoFocus
            />
            {signinError && (
              <div role="alert" data-testid="signin-error" className="text-xs text-crit">
                {signinError}
              </div>
            )}
            <Button type="submit" variant="primary" className="w-full" loading={submitting} icon={<LogIn className="size-3.5" />}>
              Sign in
            </Button>
          </form>
          <p className="mt-4 flex items-start gap-1.5 text-[11px] leading-relaxed text-fg-subtle">
            <KeyRound className="mt-0.5 size-3 shrink-0" />
            Kept in this browser tab only (sessionStorage) and sent as an Authorization header. Closing the tab signs you out.
          </p>
        </Card>
      </div>
    )
  }
  return <AuthContext.Provider value={{ session, signOut }}>{children}</AuthContext.Provider>
}
