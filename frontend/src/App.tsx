import { AnimatePresence, motion } from 'framer-motion'
import { useEffect, useState } from 'react'
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom'
import { AuthGate } from './components/AuthGate'
import { Sidebar } from './components/Sidebar'
import { ToastProvider } from './components/Toast'
import { Topbar } from './components/Topbar'
import { EmptyState } from './components/ui'
import { LiveProvider } from './hooks/useLive'
import Benchmarks from './pages/Benchmarks'
import FailureLab from './pages/FailureLab'
import Overview from './pages/Overview'
import Playground from './pages/Playground'
import RequestExplorer from './pages/RequestExplorer'
import RoutingIntelligence from './pages/RoutingIntelligence'
import Settings from './pages/Settings'
import Topology from './pages/Topology'

function AnimatedRoutes() {
  const location = useLocation()
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.main
        key={location.pathname}
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.15 }}
        className="mx-auto w-full max-w-[1500px] px-5 py-6"
      >
        <Routes location={location}>
          <Route path="/" element={<Overview />} />
          <Route path="/playground" element={<Playground />} />
          <Route path="/topology" element={<Topology />} />
          <Route path="/routing" element={<RoutingIntelligence />} />
          <Route path="/failure-lab" element={<FailureLab />} />
          <Route path="/benchmarks" element={<Benchmarks />} />
          <Route path="/requests" element={<RequestExplorer />} />
          <Route path="/requests/:id" element={<RequestExplorer />} />
          <Route path="/settings" element={<Settings />} />
          <Route
            path="*"
            element={
              <EmptyState title="Page not found" action={<Link className="text-violet-soft hover:underline" to="/">Back to overview</Link>}>
                This route does not exist.
              </EmptyState>
            }
          />
        </Routes>
      </motion.main>
    </AnimatePresence>
  )
}

export function Shell() {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('kvroute.sidebar') === 'collapsed')
  useEffect(() => {
    localStorage.setItem('kvroute.sidebar', collapsed ? 'collapsed' : 'open')
  }, [collapsed])
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 900px)')
    if (mq?.matches) setCollapsed(true)
  }, [])
  return (
    <div className="flex min-h-screen">
      <Sidebar collapsed={collapsed} onToggle={() => setCollapsed((c) => !c)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar />
        <AnimatedRoutes />
      </div>
    </div>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthGate>
          <LiveProvider>
            <Shell />
          </LiveProvider>
        </AuthGate>
      </ToastProvider>
    </BrowserRouter>
  )
}
