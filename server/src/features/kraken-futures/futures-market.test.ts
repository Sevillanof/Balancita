import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  decodeProviderJson,
  KrakenFuturesMarketCollector,
  marketSubscriptions,
  parseBookMessage,
  parseTickerMessage,
  parseTradeMessage,
  parseTradeSnapshot,
  validateInstrumentCatalog,
} from './futures-market.ts'
import { FuturesCandleBuilder } from './futures-candles.ts'
import { FuturesMarketStore } from './futures-market-store.ts'

const instrument = {
  symbol: 'PF_XBTUSD',
  type: 'flexible_futures',
  pair: 'BTC:USD',
  base: 'BTC',
  quote: 'USD',
  contractSize: 1,
  contractValueTradePrecision: 4,
  tickSize: 1,
  tradeable: true,
  isExpired: false,
}

describe('Kraken Futures market decoding', () => {
  it('preserves the provider numeric lexeme before JavaScript rounding', () => {
    const parsed = decodeProviderJson('{"price":9007199254740993.12345}') as {
      price: unknown
    }
    expect(parsed.price).toBe('9007199254740993.12345')
    const catalogSized = `${' '.repeat(300_000)}{}`
    expect(() => decodeProviderJson(catalogSized)).toThrow(/size bound/)
    expect(decodeProviderJson(catalogSized, 5_000_000)).toEqual({})
  })

  it('validates live catalog semantics and explicit EEA rules', () => {
    const spec = validateInstrumentCatalog(
      { instruments: [instrument] },
      { source: 'live', retrievedAt: 1_800_000_000_000 },
    )
    expect(spec.entryEligibility).toBe('eligible')
    expect(spec.quantityUnit).toBe('BTC')
    expect(spec.minimumQuantity).toBe('0.0001')
    expect(spec.tickSize).toBe('1')
    expect(
      validateInstrumentCatalog(
        { instruments: [{ ...instrument, tickSize: 0.5 }] },
        { source: 'live', retrievedAt: 1_800_000_000_000 },
      ).entryEligibility,
    ).toBe('metadata_invalid')
    expect(
      validateInstrumentCatalog(
        {
          instruments: [
            { ...instrument, contractValueTradePrecision: undefined },
          ],
        },
        { source: 'live', retrievedAt: 1_800_000_000_000 },
      ).entryEligibility,
    ).toBe('metadata_invalid')
  })

  it('serializes one protocol-correct public subscription per feed', () => {
    expect(marketSubscriptions()).toEqual([
      '{"event":"subscribe","feed":"trade","product_ids":["PF_XBTUSD"]}',
      '{"event":"subscribe","feed":"book","product_ids":["PF_XBTUSD"]}',
      '{"event":"subscribe","feed":"ticker","product_ids":["PF_XBTUSD"]}',
    ])
  })

  it('parses exact trade/book/ticker decimals and distinguishes unknown funding', () => {
    expect(
      parseTradeMessage(
        decodeProviderJson(
          '{"feed":"trade","product_id":"PF_XBTUSD","uid":"u1","side":"buy","type":"fill","seq":2,"time":1800000000000,"qty":0.0001,"price":9007199254740993.125}',
        ),
        { receivedAt: 1_800_000_000_001, epoch: 1 },
      ).priceUsd,
    ).toBe('9007199254740993.125')
    expect(
      parseBookMessage(
        decodeProviderJson(
          '{"feed":"book_snapshot","product_id":"PF_XBTUSD","seq":1,"timestamp":1800000000000,"bids":[{"price":100,"qty":0.01}],"asks":[{"price":101,"qty":0.02}]}',
        ),
        { receivedAt: 1_800_000_000_001, epoch: 1 },
      ).snapshot,
    ).toBe(true)
    const ticker = parseTickerMessage(
      decodeProviderJson(
        '{"feed":"ticker","product_id":"PF_XBTUSD","time":1800000000000,"bid":100,"ask":101,"last":100.5,"markPrice":100.25,"index":100.2,"suspended":false}',
      ),
      { receivedAt: 1_800_000_000_001, epoch: 1 },
    )
    expect(ticker.funding).toEqual({ status: 'unknown' })
    const observedZero = parseTickerMessage(
      {
        feed: 'ticker',
        product_id: 'PF_XBTUSD',
        time: 1,
        suspended: false,
        funding_rate: '0',
      },
      { receivedAt: 2, epoch: 1 },
    )
    expect(observedZero.funding).toEqual({
      status: 'observed',
      rate: '0',
      unit: 'provider-unresolved',
    })
    const recovered = parseTradeSnapshot(
      decodeProviderJson(
        '{"feed":"trade_snapshot","product_id":"PF_XBTUSD","trades":[{"feed":"trade","product_id":"PF_XBTUSD","uid":"old","side":"sell","type":"fill","seq":7,"time":1700000000000,"qty":0.0001,"price":1}]}',
      ),
      { receivedAt: 1_800_000_000_002, epoch: 1 },
    )
    expect(recovered[0]?.recovered).toBe(true)
    expect(recovered[0]?.receivedAt).toBe(1_800_000_000_002)
    expect(() =>
      parseTradeMessage(
        {
          feed: 'trade',
          product_id: 'PF_XBTUSD',
          uid: 'bad',
          side: 'buy',
          type: 'fill',
          seq: '9007199254740993',
          time: 1,
          qty: 1,
          price: 1,
        },
        { receivedAt: 1, epoch: 1 },
      ),
    ).toThrow(/seq/)
  })

  it('keeps Kraken partial liquidations instead of dropping the trade or the snapshot', () => {
    const recovered = parseTradeSnapshot(
      decodeProviderJson(
        '{"feed":"trade_snapshot","product_id":"PF_XBTUSD","trades":[{"feed":"trade","product_id":"PF_XBTUSD","uid":"a","side":"sell","type":"fill","seq":7,"time":1700000000000,"qty":0.0001,"price":1},{"feed":"trade","product_id":"PF_XBTUSD","uid":"b","side":"buy","type":"partial liquidation","seq":8,"time":1700000000001,"qty":0.2,"price":1}]}',
      ),
      { receivedAt: 1, epoch: 1 },
    )
    expect(recovered.map(({ tradeType }) => tradeType)).toEqual([
      'fill',
      'partial liquidation',
    ])
    expect(() =>
      parseTradeMessage(
        {
          feed: 'trade',
          product_id: 'PF_XBTUSD',
          uid: 'x',
          side: 'buy',
          type: 'something new',
          seq: 1,
          time: 1,
          qty: 1,
          price: 1,
        },
        { receivedAt: 1, epoch: 1 },
      ),
    ).toThrow(/classification/)
  })

  it('sorts large book prices exactly across mixed decimal precision', () => {
    const book = parseBookMessage(
      {
        feed: 'book_snapshot',
        product_id: 'PF_XBTUSD',
        seq: 1,
        timestamp: 1,
        bids: [
          { price: '9007199254740993.12', qty: '1' },
          { price: '9007199254740993.119999999999', qty: '1' },
          { price: '9007199254740993.1200000000005', qty: '1' },
        ],
        asks: [
          { price: '9007199254740993.120000000002', qty: '1' },
          { price: '9007199254740993.120000000001', qty: '1' },
        ],
      },
      { receivedAt: 1, epoch: 1 },
    )
    expect(book.bids?.map(({ price }) => price)).toEqual([
      '9007199254740993.1200000000005',
      '9007199254740993.12',
      '9007199254740993.119999999999',
    ])
    expect(book.asks?.map(({ price }) => price)).toEqual([
      '9007199254740993.120000000001',
      '9007199254740993.120000000002',
    ])
  })

  it('invalidates a book gap, ignores heartbeats for freshness, and recovers only on a new snapshot', () => {
    let now = 100_000
    let socket: {
      onopen: (() => void) | null
      onmessage: ((event: { data: unknown }) => void) | null
      onerror: (() => void) | null
      onclose: (() => void) | null
      send: (message: string) => void
      close: () => void
    }
    const messages: string[] = []
    const gaps: unknown[] = []
    const persisted: unknown[] = []
    const liveTradeCalls: unknown[] = []
    const states: string[] = []
    const callbacks: Array<{
      id: number
      callback: () => void
      delay: number
      active: boolean
    }> = []
    let timerId = 0
    const collector = new KrakenFuturesMarketCollector({
      clock: () => now,
      random: () => 0.5,
      makeSocket: () =>
        (socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (message) => messages.push(message),
          close: () => {},
        }),
      setTimeout: (callback, delay) => {
        timerId += 1
        callbacks.push({ id: timerId, callback, delay, active: true })
        return timerId as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (id) => {
        const timer = callbacks.find((candidate) => candidate.id === Number(id))
        if (timer) timer.active = false
      },
      persist: (event) => {
        persisted.push(event)
      },
      onTrade: (trade) => {
        liveTradeCalls.push(trade)
      },
      onState: (state, reason) => states.push(`${state}:${reason ?? ''}`),
      persistGap: (gap) => {
        gaps.push(gap)
      },
      staleAfterMs: 3000,
    })
    collector.start()
    socket!.onopen!()
    expect(messages).toHaveLength(3)
    const send = (value: unknown) =>
      socket!.onmessage!({ data: JSON.stringify(value) })
    const book = (
      feed: string,
      seq: number,
      extra: Record<string, unknown> = {},
    ) => ({
      feed,
      product_id: 'PF_XBTUSD',
      seq,
      timestamp: now,
      bids: [{ price: 100, qty: 1 }],
      asks: [
        { price: 101, qty: 1 },
        { price: 102, qty: 1 },
      ],
      ...extra,
    })
    send(book('book_snapshot', 10))
    send({
      feed: 'ticker',
      product_id: 'PF_XBTUSD',
      time: now,
      seq: 1,
      bid: 100,
      ask: 101,
      last: 100,
      markPrice: 100,
      index: 100,
      suspended: false,
    })
    send({
      feed: 'trade_snapshot',
      product_id: 'PF_XBTUSD',
      trades: [
        {
          feed: 'trade',
          product_id: 'PF_XBTUSD',
          uid: 'warmup',
          side: 'buy',
          type: 'fill',
          seq: 900,
          time: now - 60_000,
          qty: 0.1,
          price: 100,
        },
      ],
    })
    expect(liveTradeCalls).toHaveLength(0)
    expect(collector.status, states.join(',')).toBe('live')
    now += 2_000
    send({ feed: 'heartbeat' })
    expect(collector.tick()).toBe('live')
    send(book('book', 11, { side: 'sell', price: 101, qty: 0 }))
    expect(collector.book.asks).toEqual([{ price: '102', quantity: '1' }])
    expect(collector.book.executableEligible).toBe(true)
    send(book('book', 13, { side: 'sell', price: 103, qty: 1 }))
    expect(collector.status).toBe('degraded')
    expect(collector.metrics.sequenceDiscontinuityCount).toBe(1)
    expect(collector.book.executableEligible).toBe(false)
    send(book('book', 12, { side: 'sell', price: 104, qty: 1 }))
    expect(collector.status).toBe('degraded')
    expect(gaps).toHaveLength(1)
    expect(messages).toHaveLength(5)
    expect(collector.metrics.bookValid).toBe(false)
    send(book('book_snapshot', 20))
    expect(collector.metrics.bookValid).toBe(true)
    expect(collector.book.executableEligible).toBe(true)
    expect(collector.book.qualityPolicy).toBe('snapshot-contiguous-observed.v1')
    expect(collector.book.sourceGuarantee).toBe('undocumented')
    send(book('book_snapshot', 21, { bids: [] }))
    expect(collector.book.valid).toBe(false)
    expect(collector.book.executableEligible).toBe(false)
    send(book('book_snapshot', 22))
    expect(collector.book.executableEligible).toBe(true)
    const quality = collector.bookQuality
    expect(quality).toEqual({
      valid: collector.book.valid,
      executableEligible: collector.book.executableEligible,
      sequenceIntegrity: collector.book.sequenceIntegrity,
      qualityPolicy: 'snapshot-contiguous-observed.v1',
      sourceGuarantee: 'undocumented',
      sequence: collector.book.sequence,
      epoch: collector.book.epoch,
    })
    expect(quality).not.toHaveProperty('bids')
    expect(quality).not.toHaveProperty('asks')
    const ticker = (seq: number, suspended: boolean, includeMark = true) => ({
      feed: 'ticker',
      product_id: 'PF_XBTUSD',
      time: now,
      seq,
      bid: 100,
      ask: 101,
      last: 100,
      ...(includeMark ? { markPrice: 100 } : {}),
      index: 100,
      suspended,
    })
    send(ticker(2, true))
    expect(collector.book.executableEligible).toBe(false)
    send(ticker(3, false))
    expect(collector.book.executableEligible).toBe(true)
    send(ticker(4, false, false))
    expect(collector.book.executableEligible).toBe(false)
    send(ticker(5, false))
    expect(collector.book.executableEligible).toBe(true)
    now += 3001
    callbacks
      .filter((timer) => timer.active && timer.delay === 3001)
      .at(-1)!
      .callback()
    expect(collector.status).toBe('stale')
    expect(collector.book.executableEligible).toBe(false)
    expect(messages).toHaveLength(9)
    expect(persisted).toHaveLength(11)
    socket!.onclose!()
    callbacks.find((timer) => timer.active && timer.delay === 500)!.callback()
    socket!.onopen!()
    expect(collector.metrics.epoch).toBe(2)
    expect(collector.book.valid).toBe(false)
    collector.stop()
    expect(collector.status).toBe('stopped')
  })

  it('closes candles by clock and appends a late correction without replacing prior revisions', () => {
    const store = new FuturesMarketStore(':memory:')
    const builder = new FuturesCandleBuilder(store, [60_000])
    const trade = (
      uid: string,
      time: number,
      seq: number,
      price: string,
      qty: string,
    ) => ({
      type: 'trade' as const,
      productId: 'PF_XBTUSD' as const,
      seq,
      eventTime: time,
      receivedAt: time + 10,
      persistedAt: time + 11,
      epoch: 1,
      uid,
      side: 'buy' as const,
      tradeType: 'fill' as const,
      quantityBtc: qty,
      priceUsd: price,
      recovered: false as const,
      raw: {},
    })
    builder.addTrade(trade('t1', 60_001, 1, '100', '0.0001'), 60_020)
    builder.advanceClock(120_000)
    builder.addTrade(trade('late', 60_500, 2, '101', '0.0002'), 120_100)
    const revisions = store.candleRevisions() as Array<Record<string, unknown>>
    expect(revisions.map((revision) => revision.revision)).toEqual([1, 2, 3])
    expect(revisions[0]?.volume_btc).toBe('0.0001')
    expect(revisions[1]?.is_closed).toBe(1)
    expect(revisions[2]?.volume_btc).toBe('0.0003')
    expect(revisions[2]?.coverage).toBe(
      'observed_trades_only_no_gap_certification',
    )
    store.close()
  })

  it('halts on persistence failure, closes the socket, and leaves an explicit degraded reason', () => {
    let socket: {
      onopen: (() => void) | null
      onmessage: ((event: { data: unknown }) => void) | null
      onerror: (() => void) | null
      onclose: (() => void) | null
      send: (message: string) => void
      close: () => void
    }
    let closes = 0
    const states: string[] = []
    const collector = new KrakenFuturesMarketCollector({
      clock: () => 180_000,
      random: () => 0.5,
      makeSocket: () =>
        (socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => {},
          close: () => {
            closes += 1
          },
        }),
      setTimeout: (callback) => setTimeout(callback, 10_000),
      clearTimeout,
      persist: () => {
        throw new Error('disk full')
      },
      persistGap: () => {},
      onState: (state, reason) => states.push(`${state}:${reason ?? ''}`),
    })
    collector.start()
    socket!.onopen!()
    socket!.onmessage!({
      data: JSON.stringify({
        feed: 'book_snapshot',
        product_id: 'PF_XBTUSD',
        seq: 1,
        timestamp: 180_000,
        bids: [{ price: 100, qty: 1 }],
        asks: [{ price: 101, qty: 1 }],
      }),
    })
    expect(collector.status).toBe('degraded')
    expect(collector.metrics.persistenceErrorCount).toBe(1)
    expect(closes).toBe(1)
    expect(states.at(-1)).toMatch(/market_persistence_failed:disk full/)
  })
})

type GoldenSocket = {
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: (() => void) | null
  send: (message: string) => void
  close: () => void
}

/**
 * Drives a collector with a deterministic snapshot/delta/ticker/trade sequence
 * (including deletes of the best level, a crossing delta, a sequence gap and
 * snapshot recoveries). Without a store, persistence is a stub.
 */
function driveGoldenSequence(options: {
  store?: FuturesMarketStore
  observe: boolean
}): unknown[] {
  let now = 1_000_000
  let socket!: GoldenSocket
  const observed: unknown[] = []
  const collector = new KrakenFuturesMarketCollector({
    clock: () => now,
    random: () => 0.5,
    makeSocket: () =>
      (socket = {
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {},
      }),
    setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
    persist: (event) => options.store?.append(event),
    persistGap: (gap) => options.store?.appendGap(gap),
    staleAfterMs: 1_000_000,
  })
  collector.start()
  socket.onopen!()
  let state = 12345
  const random = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return Math.floor(state / 65536) % n
  }
  const bidLadder = ['90', '95.5', '98.125', '99', '99.25', '99.5', '100.0625']
  const askLadder = [
    '101',
    '101.5',
    '102.25',
    '103',
    '105.125',
    '110',
    '9007199254740993.12',
  ]
  let seq = 100
  const send = (value: Record<string, unknown>) => {
    now += 7
    socket.onmessage!({ data: JSON.stringify(value) })
    if (!options.observe) return
    const book = collector.book
    observed.push({
      bids: book.bids,
      asks: book.asks,
      valid: book.valid,
      eligible: book.executableEligible,
      integrity: book.sequenceIntegrity,
      sequence: book.sequence,
      status: collector.status,
      gaps: collector.metrics.gapCount,
    })
  }
  const snapshot = () =>
    send({
      feed: 'book_snapshot',
      product_id: 'PF_XBTUSD',
      seq: (seq += 1),
      timestamp: now,
      bids: [...bidLadder].reverse().map((p) => ({ price: Number(p), qty: 1 })),
      asks: askLadder.slice(0, 5).map((p) => ({ price: Number(p), qty: 2 })),
    })
  const ticker = (n: number) =>
    send({
      feed: 'ticker',
      product_id: 'PF_XBTUSD',
      time: now,
      seq: n,
      bid: 100,
      ask: 101,
      last: 100,
      markPrice: 100,
      index: 100,
      suspended: false,
    })
  const delta = (side: string, price: string, qty: number) =>
    send({
      feed: 'book',
      product_id: 'PF_XBTUSD',
      seq: (seq += 1),
      timestamp: now,
      side,
      price: Number(price),
      qty,
    })
  snapshot()
  ticker(1)
  for (let i = 0; i < 400; i += 1) {
    const buy = random(2) === 0
    const ladder = buy ? bidLadder : askLadder
    const price = ladder[random(ladder.length)]!
    delta(buy ? 'buy' : 'sell', price, random(3) === 0 ? 0 : 1 + random(5))
    if (i % 25 === 0) ticker(2 + i)
    if (i === 150) delta('buy', '101.5', 3) // crosses the book -> invalid
    if (i === 160 || i === 330) snapshot()
    if (i === 250) {
      seq += 3 // sequence gap -> invalid until snapshot
      delta('sell', '104', 1)
      snapshot()
    }
    if (i % 40 === 0)
      send({
        feed: 'trade',
        product_id: 'PF_XBTUSD',
        uid: `golden-${i}`,
        side: 'buy',
        type: 'fill',
        seq: 5_000 + i,
        time: now,
        qty: 0.25,
        price: 100.5,
      })
  }
  return observed
}

describe('capture hot path equivalence', () => {
  const sha = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex')

  // Golden digests were recorded on the pre-optimisation implementation
  // (full-book sorts per delta, double canonicalisation per append).
  it('keeps book state per message identical over a recorded sequence', () => {
    const observed = driveGoldenSequence({ observe: true })
    expect(observed.length).toBeGreaterThan(400)
    expect(sha(observed)).toBe(
      '1b98e3334ec4c1b6bde8564c714c27a42602736b803bc885e9bf05ef0dadfdf2',
    )
  })

  it('persists byte-identical rows for the same recorded sequence', () => {
    const store = new FuturesMarketStore(':memory:')
    driveGoldenSequence({ store, observe: false })
    const events = store.eventsAsOf(Number.MAX_SAFE_INTEGER) as unknown[]
    const gaps = store.gapsAsOf(Number.MAX_SAFE_INTEGER) as unknown[]
    expect(events.length).toBeGreaterThan(400)
    expect(gaps.length).toBeGreaterThan(1)
    expect(sha({ events, gaps })).toBe(
      'a2846da19dbfacecfbe82e5c7aa33c11068eadb6eda5b9d28a5ff30fa4605403',
    )
  })

  it('never sorts book levels while applying a delta', () => {
    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    try {
      driveGoldenSequence({ observe: false })
      // Only the 4 snapshots (2 sorts each) may sort; 400+ deltas must not.
      expect(sortSpy.mock.calls.length).toBeLessThanOrEqual(8)
    } finally {
      sortSpy.mockRestore()
    }
  })
})

describe('collector without the book feed', () => {
  function harness(options: { bookFeed?: boolean } = {}) {
    let now = 100_000
    let socket!: {
      onopen: (() => void) | null
      onmessage: ((event: { data: unknown }) => void) | null
      onerror: (() => void) | null
      onclose: (() => void) | null
      send: (message: string) => void
      close: () => void
    }
    const sent: string[] = []
    const persisted: Array<Record<string, unknown>> = []
    const states: string[] = []
    const collector = new KrakenFuturesMarketCollector({
      ...options,
      clock: () => now,
      random: () => 0.5,
      makeSocket: () =>
        (socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (message) => sent.push(message),
          close: () => {},
        }),
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
      persist: (event) => {
        persisted.push(event as unknown as Record<string, unknown>)
      },
      persistGap: () => {},
      onState: (state, reason) => states.push(`${state}:${reason ?? ''}`),
      staleAfterMs: 3000,
    })
    collector.start()
    socket.onopen!()
    const ticker = (seq: number) =>
      socket.onmessage!({
        data: JSON.stringify({
          feed: 'ticker',
          product_id: 'PF_XBTUSD',
          time: now,
          seq,
          bid: 100,
          ask: 101,
          last: 100,
          markPrice: 100,
          index: 100,
          suspended: false,
        }),
      })
    return {
      collector,
      sent,
      persisted,
      states,
      ticker,
      advance: (ms: number) => (now += ms),
    }
  }

  it('marketSubscriptions can omit the book and defaults to all three feeds', () => {
    expect(marketSubscriptions(['trade', 'ticker'])).toEqual([
      '{"event":"subscribe","feed":"trade","product_ids":["PF_XBTUSD"]}',
      '{"event":"subscribe","feed":"ticker","product_ids":["PF_XBTUSD"]}',
    ])
    expect(marketSubscriptions()).toHaveLength(3)
  })

  it('subscribes to trade and ticker only and goes live on a fresh ticker', () => {
    const h = harness({ bookFeed: false })
    expect(h.sent.map((m) => JSON.parse(m).feed)).toEqual(['trade', 'ticker'])
    h.ticker(1)
    expect(h.collector.status, h.states.join(',')).toBe('live')
    expect(h.persisted.map((e) => e.type)).toEqual(['ticker'])
  })

  it('goes stale on ticker silence without ever re-requesting a book snapshot', () => {
    const h = harness({ bookFeed: false })
    h.ticker(1)
    h.advance(3_001)
    expect(h.collector.tick()).toBe('stale')
    expect(h.sent.map((m) => JSON.parse(m).event)).toEqual([
      'subscribe',
      'subscribe',
    ])
    h.ticker(2)
    expect(h.collector.status).toBe('live')
    expect(h.sent).toHaveLength(2)
  })

  it('attests the book as not observed instead of valid or invalid', () => {
    const h = harness({ bookFeed: false })
    h.ticker(1)
    expect(h.persisted[0]!.marketQuality).toMatchObject({
      schema_version: 'futures-market-quality-attestation.v1',
      book_valid: null,
      book_sequence_integrity: 'not_observed',
    })
  })

  it('keeps the default (book enabled) behaviour for every other caller', () => {
    const h = harness()
    expect(h.sent.map((m) => JSON.parse(m).feed)).toEqual([
      'trade',
      'book',
      'ticker',
    ])
    h.ticker(1)
    // No book yet: the default collector is not live and asks for a snapshot.
    expect(h.collector.status).toBe('stale')
    expect(h.persisted[0]!.marketQuality).toMatchObject({
      book_valid: false,
      book_sequence_integrity: 'invalid_or_unproven',
    })
  })
})

describe('collector for another perpetual (PF_ETHUSD)', () => {
  function harness(options: { productId?: string } = {}) {
    const now = 100_000
    let socket!: {
      onopen: (() => void) | null
      onmessage: ((event: { data: unknown }) => void) | null
      onerror: (() => void) | null
      onclose: (() => void) | null
      send: (message: string) => void
      close: () => void
    }
    const sent: string[] = []
    const persisted: Array<Record<string, unknown>> = []
    const gaps: Array<Record<string, unknown>> = []
    const states: string[] = []
    const collector = new KrakenFuturesMarketCollector({
      ...options,
      clock: () => now,
      random: () => 0.5,
      makeSocket: () =>
        (socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: (message) => sent.push(message),
          close: () => {},
        }),
      setTimeout: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
      persist: (event) => {
        persisted.push(event as unknown as Record<string, unknown>)
      },
      persistGap: (gap) => {
        gaps.push(gap as unknown as Record<string, unknown>)
      },
      onState: (state, reason) => states.push(`${state}:${reason ?? ''}`),
      staleAfterMs: 3000,
    })
    collector.start()
    socket.onopen!()
    const send = (value: unknown) =>
      socket.onmessage!({ data: JSON.stringify(value) })
    return { collector, sent, persisted, gaps, states, send, now: () => now }
  }

  it('marketSubscriptions takes the product and keeps PF_XBTUSD by default', () => {
    expect(marketSubscriptions(['trade'], 'PF_ETHUSD')).toEqual([
      '{"event":"subscribe","feed":"trade","product_ids":["PF_ETHUSD"]}',
    ])
    expect(marketSubscriptions(['trade'])).toEqual([
      '{"event":"subscribe","feed":"trade","product_ids":["PF_XBTUSD"]}',
    ])
  })

  it('subscribes to its own product and persists its trades and book with that product', () => {
    const h = harness({ productId: 'PF_ETHUSD' })
    expect(h.sent.map((m) => JSON.parse(m).product_ids)).toEqual([
      ['PF_ETHUSD'],
      ['PF_ETHUSD'],
      ['PF_ETHUSD'],
    ])
    h.send({
      feed: 'book_snapshot',
      product_id: 'PF_ETHUSD',
      seq: 1,
      timestamp: 100_000,
      bids: [{ price: 2500, qty: 3 }],
      asks: [{ price: 2500.1, qty: 2 }],
    })
    h.send({
      feed: 'trade',
      product_id: 'PF_ETHUSD',
      uid: 'e1',
      side: 'sell',
      type: 'fill',
      seq: 1,
      time: 100_000,
      qty: 1.5,
      price: 2500,
    })
    expect(h.persisted.map((e) => [e.type, e.productId])).toEqual([
      ['book', 'PF_ETHUSD'],
      ['trade', 'PF_ETHUSD'],
    ])
    expect(h.collector.book.bids).toEqual([{ price: '2500', quantity: '3' }])
  })

  it('records book gaps against its own product and re-requests the snapshot for it', () => {
    const h = harness({ productId: 'PF_ETHUSD' })
    h.send({
      feed: 'book_snapshot',
      product_id: 'PF_ETHUSD',
      seq: 1,
      timestamp: 100_000,
      bids: [{ price: 2500, qty: 3 }],
      asks: [{ price: 2500.1, qty: 2 }],
    })
    h.send({
      feed: 'book',
      product_id: 'PF_ETHUSD',
      side: 'buy',
      seq: 5,
      timestamp: 100_001,
      price: 2499,
      qty: 1,
    })
    expect(h.gaps).toHaveLength(1)
    expect(h.gaps[0]).toMatchObject({ productId: 'PF_ETHUSD', feed: 'book' })
    const resubscribe = h.sent.slice(3).map((m) => JSON.parse(m))
    expect(resubscribe.map((m) => [m.event, m.product_ids[0]])).toEqual([
      ['unsubscribe', 'PF_ETHUSD'],
      ['subscribe', 'PF_ETHUSD'],
    ])
  })

  it('the default collector still rejects a PF_ETHUSD message (BTC behaviour unchanged)', () => {
    const h = harness()
    expect(h.sent.map((m) => JSON.parse(m).product_ids)).toEqual([
      ['PF_XBTUSD'],
      ['PF_XBTUSD'],
      ['PF_XBTUSD'],
    ])
    h.send({
      feed: 'trade',
      product_id: 'PF_ETHUSD',
      uid: 'e1',
      side: 'sell',
      type: 'fill',
      seq: 1,
      time: 100_000,
      qty: 1.5,
      price: 2500,
    })
    expect(h.persisted).toEqual([])
    expect(h.collector.metrics.rejectedCount).toBe(1)
    expect(h.states.at(-1)).toBe('degraded:Unexpected futures product_id.')
  })

  it('a PF_ETHUSD collector rejects a PF_XBTUSD message', () => {
    const h = harness({ productId: 'PF_ETHUSD' })
    h.send({
      feed: 'trade',
      product_id: 'PF_XBTUSD',
      uid: 'b1',
      side: 'buy',
      type: 'fill',
      seq: 1,
      time: 100_000,
      qty: 0.1,
      price: 90_000,
    })
    expect(h.persisted).toEqual([])
    expect(h.collector.metrics.rejectedCount).toBe(1)
  })
})
