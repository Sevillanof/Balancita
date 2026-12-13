/**
 * `setInterval` for polling that rests while the tab is hidden: a hidden Terminal asks the gateway for nothing.
 * When the tab becomes visible again and at least one tick was skipped, it runs `tick` once at once, so the screen is fresh.
 * Returns the cleanup function. Without `document` (tests in node) it behaves like a plain interval.
 */
export function visibleInterval(tick: () => void, ms: number): () => void {
  let skipped = false
  const hidden = () =>
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
  const timer = setInterval(() => {
    if (hidden()) {
      skipped = true
      return
    }
    skipped = false
    tick()
  }, ms)
  const onVisible = () => {
    if (!hidden() && skipped) {
      skipped = false
      tick()
    }
  }
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', onVisible)
  return () => {
    clearInterval(timer)
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisible)
  }
}
