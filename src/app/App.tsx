import { lazy, Suspense } from 'react'
import { sectionForPath } from './app-routes.ts'
import TerminalEntry from './TerminalEntry.tsx'

// Estrategias loads only when that route is opened: the Terminal (landing page) no longer carries its code.
const LaboratoryPage = lazy(() => import('./LaboratoryPage.tsx'))

/**
 * Two screens: the Kraken futures paper terminal (also the landing page) and
 * the strategy laboratory. The spot BTC-EUR stack was retired (SS-13).
 */
export default function App() {
  if (sectionForPath(window.location.pathname) === 'estrategias')
    return (
      <Suspense fallback={null}>
        <LaboratoryPage />
      </Suspense>
    )
  return <TerminalEntry />
}
