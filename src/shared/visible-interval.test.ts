import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { visibleInterval } from './visible-interval.ts'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('visibleInterval', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setVisibility('visible')
  })
  afterEach(() => {
    vi.useRealTimers()
    setVisibility('visible')
  })

  it('ticks while visible', () => {
    const tick = vi.fn()
    const stop = visibleInterval(tick, 1000)
    vi.advanceTimersByTime(3000)
    expect(tick).toHaveBeenCalledTimes(3)
    stop()
  })

  it('rests while hidden and refreshes once when it is visible again', () => {
    const tick = vi.fn()
    const stop = visibleInterval(tick, 1000)
    setVisibility('hidden')
    vi.advanceTimersByTime(5000)
    expect(tick).not.toHaveBeenCalled()
    setVisibility('visible')
    expect(tick).toHaveBeenCalledTimes(1)
    stop()
  })

  it('does not refresh on return if no tick was skipped, and stops for good', () => {
    const tick = vi.fn()
    const stop = visibleInterval(tick, 1000)
    setVisibility('hidden')
    setVisibility('visible')
    expect(tick).not.toHaveBeenCalled()
    stop()
    vi.advanceTimersByTime(3000)
    setVisibility('hidden')
    setVisibility('visible')
    expect(tick).not.toHaveBeenCalled()
  })
})
