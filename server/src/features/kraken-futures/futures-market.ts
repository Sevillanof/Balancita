import { createHash } from 'node:crypto'
import {
  FUNDING_WS_ALIVE_MARK_INTERVAL_MS,
  fundingChangeKey,
  fundingObservationFromTicker,
  type FundingWsMark,
  type FundingWsObservation,
} from './funding-ws.ts'

export const FUTURES_PRODUCT = 'PF_XBTUSD'
/**
 * Products whose market events (tickers, trades, books: `paper_futures_market_events`) the capture stores
 * (datos-utiles S5). The other pinned products keep their official candles, funding, analytics and
 * instrument metadata, but no longer have raw events. PF_ETHUSD is the product that is operated;
 * PF_XBTUSD stays because its trade WebSocket is the only source of the observed 60 s candles
 * (the BTC "tramo vivo"), of the BTC funding observations and of the gateway's default product
 * (`gateway.ts` PRODUCT_ID). Dropping it is removing it from this list; nothing else changes.
 * Readers of that table (observability health, the terminal follower) read this list too.
 */
export const MARKET_EVENT_PRODUCTS: readonly string[] = Object.freeze([
  FUTURES_PRODUCT,
  'PF_ETHUSD',
])
export const FUTURES_INSTRUMENT_ID = 'kraken-futures:PF_XBTUSD'
export const FUTURES_WS_URL = 'wss://futures.kraken.com/ws/v1'
export const MARKET_POLICY_VERSION = 'kraken-futures-ordering-unproven-v2'
export const PAPER_MARKET_QUALITY_POLICY = Object.freeze({
  version: 'snapshot-contiguous-observed.v1',
  sourceGuarantee: 'undocumented',
  eligibility: 'paper_only',
  requirements: [
    'valid instrument metadata',
    'instrument is not suspended',
    'fresh ticker mark and book',
    'book reconstructed from a valid snapshot',
    'observed contiguous book sequence within the epoch',
    'no feed gap, malformed depth, crossed book, or stale market status',
  ],
  exclusions: [
    'provider sequence-delivery guarantee is not established',
    'real exchange execution is unavailable',
    'unknown funding keeps cost accounting incomplete',
  ],
})
const MAX_MESSAGE_BYTES = 256_000
const MAX_BOOK_LEVELS = 5_000

type JsonRecord = Record<string, unknown>
export type MarketFeed = 'trade' | 'book' | 'ticker'
export type MarketStatus =
  | 'connecting'
  | 'syncing'
  | 'live'
  | 'degraded'
  | 'stale'
  | 'disconnected'
  | 'stopped'

export interface InstrumentSpec {
  readonly version: 1
  readonly instrumentId: typeof FUTURES_INSTRUMENT_ID
  readonly venue: 'KrakenDerivatives'
  readonly productId: typeof FUTURES_PRODUCT
  readonly marketType: 'linear_perpetual'
  readonly base: 'BTC'
  readonly quote: 'USD'
  readonly settlement: 'USD'
  readonly quantityUnit: 'BTC'
  readonly contractSize: string
  readonly tickSize: string
  readonly quantityPrecision: number
  readonly minimumQuantity: string
  readonly quantityStep: string
  readonly source: 'live' | 'fixture'
  readonly retrievedAt: number
  readonly metadataHash: string
  readonly eeaRulesVersion: 'kraken-eea-linear-perpetual-2026-09-30'
  readonly entryEligibility: 'eligible' | 'metadata_invalid'
  readonly reason?: string
}

function record(value: unknown, label: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(`${label} must be an object.`)
  return value as JsonRecord
}

function decimal(value: unknown, label: string, allowZero = false): string {
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new TypeError(`${label} must be a decimal.`)
  const text = String(value)
  if (
    text.length > 128 ||
    !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)
  )
    throw new TypeError(`${label} must be a bounded finite decimal.`)
  const [mantissa, exponentText] = text.toLowerCase().split('e')
  const exponent = Number(exponentText ?? 0)
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100)
    throw new RangeError(`${label} exponent is out of range.`)
  const negative = mantissa!.startsWith('-')
  const unsigned = mantissa!.replace(/^[+-]/, '')
  const [whole = '', fraction = ''] = unsigned.split('.')
  const digits = `${whole}${fraction}`
  const point = whole.length + exponent
  let output =
    point <= 0
      ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length
        ? `${digits}${'0'.repeat(point - digits.length)}`
        : `${digits.slice(0, point)}.${digits.slice(point)}`
  if (output.includes('.'))
    output = output.replace(/0+$/, '').replace(/\.$/, '')
  output = output.replace(/^0+(?=\d)/, '') || '0'
  if (negative && output !== '0') output = `-${output}`
  if ((!allowZero && output.startsWith('-')) || (output === '0' && !allowZero))
    throw new RangeError(`${label} must be positive.`)
  return output
}

function integer(value: unknown, label: string): number {
  const parsed =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0)
    throw new TypeError(`${label} must be a non-negative safe integer.`)
  return parsed
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Parse provider JSON without first rounding financial numbers to IEEE-754. */
export function decodeProviderJson(
  text: string,
  maxBytes = MAX_MESSAGE_BYTES,
): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 5_000_000)
    throw new RangeError('Provider message size limit is invalid.')
  if (Buffer.byteLength(text, 'utf8') > maxBytes)
    throw new RangeError('Provider message exceeds the configured size bound.')
  type SourceContext = { source?: string }
  const decode = JSON.parse as (
    text: string,
    reviver: (
      this: unknown,
      key: string,
      value: unknown,
      context?: SourceContext,
    ) => unknown,
  ) => unknown
  return decode(text, function (_key, value, context) {
    if (typeof value === 'number') {
      const source = context?.source
      if (!source || source.length > 128)
        throw new TypeError('Numeric source lexeme is unavailable or too long.')
      return source
    }
    return value
  })
}

export function marketSubscriptions(
  feeds: readonly MarketFeed[] = ['trade', 'book', 'ticker'],
  productId: string = FUTURES_PRODUCT,
): string[] {
  return feeds.map((feed) =>
    JSON.stringify({
      event: 'subscribe',
      feed,
      product_ids: [productId],
    }),
  )
}

export function validateInstrumentCatalog(
  input: unknown,
  evidence: {
    readonly source: 'live' | 'fixture'
    readonly retrievedAt: number
  },
): InstrumentSpec {
  integer(evidence.retrievedAt, 'retrievedAt')
  const payload = record(input, 'catalog')
  if (
    !Array.isArray(payload.instruments) ||
    payload.instruments.length > 20_000
  )
    throw new TypeError('Catalog instruments must be a bounded array.')
  const matches = payload.instruments.filter(
    (item) => record(item, 'instrument').symbol === FUTURES_PRODUCT,
  )
  if (matches.length !== 1)
    throw new TypeError(
      'Catalog must contain exactly one PF_XBTUSD instrument.',
    )
  const row = record(matches[0], 'instrument')
  const contractSize = decimal(row.contractSize, 'contractSize')
  const tickSize = decimal(row.tickSize, 'tickSize')
  const precision =
    row.contractValueTradePrecision === undefined
      ? undefined
      : integer(row.contractValueTradePrecision, 'contractValueTradePrecision')
  const invalidReason =
    row.type !== 'flexible_futures'
      ? 'Expected the linear multi-collateral flexible_futures contract.'
      : row.pair !== 'BTC:USD' || row.base !== 'BTC' || row.quote !== 'USD'
        ? 'Catalog currency identity does not match BTC/USD.'
        : contractSize !== '1'
          ? 'Catalog contract size is not one BTC per contract.'
          : tickSize !== '1'
            ? 'Catalog price tick conflicts with the configured EEA tick.'
            : precision !== 4
              ? 'Catalog quantity precision conflicts with the EEA lot precision.'
              : row.tradeable !== true || row.isExpired !== false
                ? 'Instrument is not confirmed tradeable and unexpired.'
                : undefined
  const metadata = {
    symbol: row.symbol,
    type: row.type,
    pair: row.pair,
    base: row.base,
    quote: row.quote,
    contractSize,
    tickSize,
    precision,
    tradeable: row.tradeable,
    isExpired: row.isExpired,
  }
  return {
    version: 1,
    instrumentId: FUTURES_INSTRUMENT_ID,
    venue: 'KrakenDerivatives',
    productId: FUTURES_PRODUCT,
    marketType: 'linear_perpetual',
    base: 'BTC',
    quote: 'USD',
    settlement: 'USD',
    quantityUnit: 'BTC',
    contractSize,
    tickSize,
    quantityPrecision: typeof precision === 'number' ? precision : 0,
    minimumQuantity: '0.0001',
    quantityStep: '0.0001',
    source: evidence.source,
    retrievedAt: evidence.retrievedAt,
    metadataHash: hash(metadata),
    eeaRulesVersion: 'kraken-eea-linear-perpetual-2026-09-30',
    entryEligibility: invalidReason ? 'metadata_invalid' : 'eligible',
    ...(invalidReason ? { reason: invalidReason } : {}),
  }
}

export interface FeedContext {
  /** Product the message must belong to (default PF_XBTUSD). */
  readonly productId?: string
  readonly receivedAt: number
  readonly persistedAt?: number
  readonly epoch: number
}

interface MarketEnvelope {
  readonly productId: string
  readonly seq: number
  readonly eventTime: number
  readonly receivedAt: number
  readonly persistedAt: number
  readonly epoch: number
  readonly raw: unknown
  readonly marketQuality?: {
    readonly schema_version: 'futures-market-quality-attestation.v1'
    readonly policy_version: 'snapshot-contiguous-observed.v1'
    readonly source_guarantee: 'undocumented'
    readonly epoch: number
    readonly feed_sequence: number
    readonly received_at: number
    /** `null` and `not_observed`: the book feed was never subscribed to. */
    readonly book_valid: boolean | null
    readonly book_sequence_integrity:
      'observed_contiguous' | 'invalid_or_unproven' | 'not_observed'
  }
}

export interface TradeEvent extends MarketEnvelope {
  readonly type: 'trade'
  readonly uid: string
  readonly side: 'buy' | 'sell'
  // Kraken also sends `partial liquidation` (a position it closes only in part);
  // it is a liquidation like any other and must not drop the trade.
  readonly tradeType:
    'fill' | 'liquidation' | 'partial liquidation' | 'termination' | 'block'
  readonly quantityBtc: string
  readonly priceUsd: string
  readonly recovered: boolean
  readonly rawJson?: string
  readonly sequenceIntegrity?: 'monotonic_only_unproven'
}

export interface BookLevel {
  readonly price: string
  readonly quantity: string
}
export interface BookEvent extends MarketEnvelope {
  readonly type: 'book'
  readonly snapshot: boolean
  readonly side?: 'bid' | 'ask'
  readonly price?: string
  readonly quantity?: string
  readonly bids?: readonly BookLevel[]
  readonly asks?: readonly BookLevel[]
  readonly rawJson?: string
  readonly sequenceIntegrity?: 'monotonic_only_unproven'
}

export interface TickerEvent extends MarketEnvelope {
  readonly type: 'ticker'
  readonly last?: string
  readonly bid?: string
  readonly ask?: string
  readonly mark?: string
  readonly index?: string
  readonly suspended: boolean
  readonly funding:
    | { readonly status: 'unknown' }
    | {
        readonly status: 'observed'
        readonly rate: string
        readonly unit: 'provider-unresolved'
      }
  readonly predictedFunding?: string
  readonly rawJson?: string
  readonly sequenceSource?: 'provider' | 'collector_arrival'
}

function checkProduct(
  item: JsonRecord,
  expected: string = FUTURES_PRODUCT,
): void {
  if (item.product_id !== expected)
    throw new TypeError('Unexpected futures product_id.')
}
function makeEnvelope(
  item: JsonRecord,
  context: FeedContext,
  seq: unknown,
  time: unknown,
): MarketEnvelope {
  const receivedAt = integer(context.receivedAt, 'receivedAt')
  const epoch = integer(context.epoch, 'epoch')
  return {
    productId: context.productId ?? FUTURES_PRODUCT,
    seq: integer(seq, 'seq'),
    eventTime: integer(time, 'event time'),
    receivedAt,
    persistedAt: integer(
      context.persistedAt ?? context.receivedAt,
      'persistedAt',
    ),
    epoch,
    raw: item,
  }
}

export function parseTradeMessage(
  value: unknown,
  context: FeedContext,
): TradeEvent {
  const item = record(value, 'trade')
  if (item.feed !== 'trade')
    throw new TypeError(
      'Expected a trade delta, not a snapshot/control message.',
    )
  checkProduct(item, context.productId)
  if (
    typeof item.uid !== 'string' ||
    item.uid.length < 1 ||
    item.uid.length > 128
  )
    throw new TypeError('Trade UID is missing or invalid.')
  if (item.side !== 'buy' && item.side !== 'sell')
    throw new TypeError('Trade aggressor side is invalid.')
  if (
    ![
      'fill',
      'liquidation',
      'partial liquidation',
      'termination',
      'block',
    ].includes(String(item.type))
  )
    throw new TypeError('Trade classification is invalid.')
  return {
    ...makeEnvelope(item, context, item.seq, item.time),
    type: 'trade',
    uid: item.uid,
    side: item.side,
    tradeType: item.type as TradeEvent['tradeType'],
    quantityBtc: decimal(item.qty, 'trade quantity'),
    priceUsd: decimal(item.price, 'trade price'),
    recovered: false,
  }
}

export function parseTradeSnapshot(
  value: unknown,
  context: FeedContext,
): TradeEvent[] {
  const snapshot = record(value, 'trade snapshot')
  if (
    snapshot.feed !== 'trade_snapshot' ||
    snapshot.product_id !== (context.productId ?? FUTURES_PRODUCT) ||
    !Array.isArray(snapshot.trades) ||
    snapshot.trades.length > 10_000
  )
    throw new TypeError(
      'Trade snapshot is invalid or exceeds the warm-up bound.',
    )
  return snapshot.trades.map((item) => ({
    ...parseTradeMessage(item, context),
    recovered: true,
    raw: item,
  }))
}

function level(value: unknown): BookLevel {
  const item = record(value, 'book level')
  return {
    price: decimal(item.price, 'book price'),
    quantity: decimal(item.qty, 'book quantity'),
  }
}
function compareDecimals(a: string, b: string): number {
  const aPoint = a.indexOf('.')
  const bPoint = b.indexOf('.')
  const aWholeEnd = aPoint === -1 ? a.length : aPoint
  const bWholeEnd = bPoint === -1 ? b.length : bPoint
  const aWhole = a.slice(0, aWholeEnd)
  const bWhole = b.slice(0, bWholeEnd)
  if (aWhole.length !== bWhole.length)
    return aWhole.length < bWhole.length ? -1 : 1
  if (aWhole !== bWhole) return aWhole < bWhole ? -1 : 1

  const aFractionStart = aPoint === -1 ? a.length : aPoint + 1
  const bFractionStart = bPoint === -1 ? b.length : bPoint + 1
  const width = Math.max(a.length - aFractionStart, b.length - bFractionStart)
  for (let i = 0; i < width; i += 1) {
    const aDigit = a.charCodeAt(aFractionStart + i) || 48
    const bDigit = b.charCodeAt(bFractionStart + i) || 48
    if (aDigit !== bDigit) return aDigit < bDigit ? -1 : 1
  }
  return 0
}

/** Best price of one book side in O(n) without sorting (1 = highest, -1 = lowest). */
function scanBest(
  levels: ReadonlyMap<string, string>,
  direction: 1 | -1,
): string | undefined {
  let best: string | undefined
  for (const price of levels.keys())
    if (best === undefined || compareDecimals(price, best) * direction > 0)
      best = price
  return best
}

export function parseBookMessage(
  value: unknown,
  context: FeedContext,
): BookEvent {
  const item = record(value, 'book')
  checkProduct(item, context.productId)
  if (item.feed === 'book_snapshot') {
    if (
      !Array.isArray(item.bids) ||
      !Array.isArray(item.asks) ||
      item.bids.length > MAX_BOOK_LEVELS ||
      item.asks.length > MAX_BOOK_LEVELS
    )
      throw new TypeError(
        'Book snapshot levels are invalid or exceed the bound.',
      )
    const bids = item.bids
      .map(level)
      .sort((a, b) => -compareDecimals(a.price, b.price))
    const asks = item.asks
      .map(level)
      .sort((a, b) => compareDecimals(a.price, b.price))
    if (
      bids.some(
        (x, i) => i > 0 && compareDecimals(bids[i - 1]!.price, x.price) === 0,
      ) ||
      asks.some(
        (x, i) => i > 0 && compareDecimals(asks[i - 1]!.price, x.price) === 0,
      )
    )
      throw new TypeError('Book snapshot contains duplicate price levels.')
    if (
      bids.length &&
      asks.length &&
      compareDecimals(bids[0]!.price, asks[0]!.price) >= 0
    )
      throw new TypeError('Book snapshot is crossed or locked.')
    return {
      ...makeEnvelope(item, context, item.seq, item.timestamp),
      type: 'book',
      snapshot: true,
      bids,
      asks,
    }
  }
  if (item.feed !== 'book')
    throw new TypeError('Expected a book snapshot or delta.')
  if (
    item.side !== 'buy' &&
    item.side !== 'sell' &&
    item.side !== 'bid' &&
    item.side !== 'ask'
  )
    throw new TypeError('Book delta side is invalid.')
  return {
    ...makeEnvelope(item, context, item.seq, item.timestamp),
    type: 'book',
    snapshot: false,
    side: item.side === 'buy' || item.side === 'bid' ? 'bid' : 'ask',
    price: decimal(item.price, 'book price'),
    quantity: decimal(item.qty, 'book quantity', true),
  }
}

export function parseTickerMessage(
  value: unknown,
  context: FeedContext,
): TickerEvent {
  const item = record(value, 'ticker')
  if (item.feed !== 'ticker')
    throw new TypeError('Expected ticker feed message.')
  checkProduct(item, context.productId)
  if (typeof item.suspended !== 'boolean')
    throw new TypeError('Ticker suspended status is required.')
  const optional = (name: string): string | undefined =>
    item[name] === undefined ? undefined : decimal(item[name], `ticker ${name}`)
  const fundingValue = item.funding_rate
  const funding =
    fundingValue === undefined
      ? { status: 'unknown' as const }
      : {
          status: 'observed' as const,
          rate: decimal(fundingValue, 'funding_rate', true),
          unit: 'provider-unresolved' as const,
        }
  return {
    ...makeEnvelope(item, context, item.seq ?? 0, item.time),
    type: 'ticker',
    last: optional('last'),
    bid: optional('bid'),
    ask: optional('ask'),
    mark: optional('markPrice'),
    index: optional('index'),
    suspended: item.suspended === true,
    funding,
    ...(item.funding_rate_prediction === undefined
      ? {}
      : {
          predictedFunding: decimal(
            item.funding_rate_prediction,
            'funding prediction',
            true,
          ),
        }),
  }
}

export interface FuturesSocket {
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: (() => void) | null
  send(message: string): void
  close(): void
}

export interface FuturesCollectorOptions {
  /**
   * Perpetual this collector follows (trade, book and ticker WebSocket feeds).
   * Default PF_XBTUSD. Another product runs its own collector on its own
   * socket; the funding callbacks below are only meaningful for PF_XBTUSD.
   */
  readonly productId?: string
  readonly url?: string
  readonly clock: () => number
  readonly random: () => number
  readonly makeSocket: (url: string) => FuturesSocket
  readonly setTimeout: (
    callback: () => void,
    delay: number,
  ) => ReturnType<typeof setTimeout>
  readonly clearTimeout: (timer: ReturnType<typeof setTimeout>) => void
  readonly persist: (
    event: TradeEvent | BookEvent | TickerEvent,
  ) => void | 'inserted' | 'duplicate'
  readonly persistGap: (gap: {
    feed: MarketFeed
    productId: string
    epoch: number
    expectedSeq?: number
    actualSeq: number
    detectedAt: number
    reason: string
    policyVersion: string
  }) => void
  readonly onTrade?: (event: TradeEvent) => void
  /**
   * Real-time funding capture (docs/funding-ws-btc.md): called for the first
   * ticker after every (re)connect and whenever one of the five funding
   * values changes. A failure never stops capture; the next ticker retries.
   */
  readonly persistFundingObservation?: (o: FundingWsObservation) => void
  /** `alive` at most every 30 s while tickers arrive; `closed` when the socket goes away. */
  readonly persistFundingMark?: (m: FundingWsMark) => void
  /**
   * Subscribe to and reconstruct the order book (default true). When false the
   * collector only follows trade and ticker: freshness is driven by the ticker
   * alone, no book snapshot is ever requested, and event attestations report
   * the book as not observed.
   */
  readonly bookFeed?: boolean
  readonly staleAfterMs?: number
  readonly reconnectMinMs?: number
  readonly reconnectMaxMs?: number
  /** No frame of any kind (heartbeats included) for this long on an open socket: drop it and reconnect. */
  readonly silenceMs?: number
  /**
   * Heartbeats prove the link, not the subscription: no ticker (or book) data for this long on an open
   * socket also drops it (default 45 s). Trades are not used, they have legitimate quiet periods.
   */
  readonly dataSilenceMs?: number
  /** The socket did not open within this long: abandon it and reconnect. */
  readonly connectTimeoutMs?: number
  /** How often the watchdog looks; it runs on its own timer, so total silence is still caught. */
  readonly watchdogIntervalMs?: number
  readonly onResilience?: (event: {
    readonly reason: string
    readonly action: string
    readonly result: 'recovering' | 'recovered' | 'info'
    readonly detail?: string
  }) => void
  readonly onState?: (state: MarketStatus, reason?: string) => void
}

/** A bounded, single-product public-feed lifecycle with fail-closed book recovery. */
export class KrakenFuturesMarketCollector {
  private readonly options: FuturesCollectorOptions
  private socket: FuturesSocket | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private freshnessTimer: ReturnType<typeof setTimeout> | null = null
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  private connectStartedAt = 0
  private lastActivityAt = 0
  private lastDataAt = 0
  private watchdogArmedAt = 0
  private opened = false
  private pendingRecovery: { reason: string; at: number } | null = null
  private state: MarketStatus = 'stopped'
  private epoch = 0
  private reconnectAttempt = 0
  private stopped = true
  private bookValid = false
  private bookSequenceContiguous = false
  private bookResnapshotRequested = false
  private readonly bids = new Map<string, string>()
  private readonly asks = new Map<string, string>()
  // Best levels are tracked incrementally so a delta never sorts or scans the
  // book unless the best level itself was removed.
  private bestBid: string | undefined
  private bestAsk: string | undefined
  private lastBookSeq: number | null = null
  private lastBookAt: number | null = null
  private lastTickerAt: number | null = null
  private lastTickerSuspended = true
  private lastTickerMarkAvailable = false
  private lastReceivedAt: number | null = null
  private fundingConnectedAt: number | null = null
  private fundingKey: string | null = null
  private fundingAliveAt: number | null = null
  private lastClockSkewMs: number | null = null
  private gapCount = 0
  private rejectedCount = 0
  private persistenceErrorCount = 0
  private sequenceDiscontinuityCount = 0
  private stateReason: string | undefined
  private readonly seqs = new Map<MarketFeed, number>()
  private readonly tradeIds = new Set<string>()
  private readonly limits: {
    stale: number
    min: number
    max: number
    silence: number
    dataSilence: number
    connect: number
    watchdog: number
  }

  constructor(options: FuturesCollectorOptions) {
    this.options = options
    this.limits = {
      stale: options.staleAfterMs ?? 3_000,
      min: options.reconnectMinMs ?? 500,
      max: Math.min(options.reconnectMaxMs ?? 30_000, 30_000),
      silence: options.silenceMs ?? 30_000,
      dataSilence: options.dataSilenceMs ?? 45_000,
      connect: options.connectTimeoutMs ?? 15_000,
      watchdog: options.watchdogIntervalMs ?? 5_000,
    }
    if (
      this.limits.min < 1 ||
      this.limits.max < this.limits.min ||
      this.limits.stale < 1 ||
      this.limits.silence < 1 ||
      this.limits.dataSilence < 1 ||
      this.limits.connect < 1 ||
      this.limits.watchdog < 1
    )
      throw new RangeError('Invalid futures collector timing bounds.')
  }

  private get productId(): string {
    return this.options.productId ?? FUTURES_PRODUCT
  }

  private get bookEnabled(): boolean {
    return this.options.bookFeed !== false
  }

  get status(): MarketStatus {
    return this.state
  }
  /** O(1) scalar book-quality view; never copies or sorts book levels. */
  get bookQuality(): {
    readonly valid: boolean
    readonly executableEligible: boolean
    readonly sequenceIntegrity: 'observed_contiguous' | 'invalid_or_unproven'
    readonly qualityPolicy: 'snapshot-contiguous-observed.v1'
    readonly sourceGuarantee: 'undocumented'
    readonly sequence: number | null
    readonly epoch: number
  } {
    return {
      valid: this.bookValid,
      executableEligible:
        this.state === 'live' &&
        this.bookValid &&
        this.bookSequenceContiguous &&
        this.bids.size > 0 &&
        this.asks.size > 0 &&
        !this.lastTickerSuspended &&
        this.lastTickerMarkAvailable &&
        this.lastBookAt !== null &&
        this.lastTickerAt !== null &&
        this.options.clock() - this.lastBookAt <= this.limits.stale &&
        this.options.clock() - this.lastTickerAt <= this.limits.stale,
      sequenceIntegrity:
        this.bookValid && this.bookSequenceContiguous
          ? 'observed_contiguous'
          : 'invalid_or_unproven',
      qualityPolicy: 'snapshot-contiguous-observed.v1',
      sourceGuarantee: 'undocumented',
      sequence: this.lastBookSeq,
      epoch: this.epoch,
    }
  }
  get book(): {
    readonly valid: boolean
    readonly executableEligible: boolean
    readonly sequenceIntegrity: 'observed_contiguous' | 'invalid_or_unproven'
    readonly qualityPolicy: 'snapshot-contiguous-observed.v1'
    readonly sourceGuarantee: 'undocumented'
    readonly bids: readonly BookLevel[]
    readonly asks: readonly BookLevel[]
    readonly sequence: number | null
    readonly epoch: number
  } {
    return {
      ...this.bookQuality,
      bids: [...this.bids]
        .map(([price, quantity]) => ({ price, quantity }))
        .sort((a, b) => -compareDecimals(a.price, b.price)),
      asks: [...this.asks]
        .map(([price, quantity]) => ({ price, quantity }))
        .sort((a, b) => compareDecimals(a.price, b.price)),
    }
  }
  get metrics(): {
    readonly epoch: number
    readonly reconnectAttempt: number
    readonly lastReceivedAt: number | null
    readonly bookValid: boolean
    readonly tradeUids: number
    readonly bookAgeMs: number | null
    readonly tickerAgeMs: number | null
    readonly clockSkewMs: number | null
    readonly gapCount: number
    readonly rejectedCount: number
    readonly persistenceErrorCount: number
    readonly sequenceDiscontinuityCount: number
  } {
    const now = this.options.clock()
    return {
      epoch: this.epoch,
      reconnectAttempt: this.reconnectAttempt,
      lastReceivedAt: this.lastReceivedAt,
      bookValid: this.bookValid,
      tradeUids: this.tradeIds.size,
      bookAgeMs:
        this.lastBookSeq === null || this.lastBookAt === null
          ? null
          : now - this.lastBookAt,
      tickerAgeMs: this.lastTickerAt === null ? null : now - this.lastTickerAt,
      clockSkewMs: this.lastClockSkewMs,
      gapCount: this.gapCount,
      rejectedCount: this.rejectedCount,
      persistenceErrorCount: this.persistenceErrorCount,
      sequenceDiscontinuityCount: this.sequenceDiscontinuityCount,
    }
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.options.clearTimeout(this.timer)
    if (this.freshnessTimer !== null)
      this.options.clearTimeout(this.freshnessTimer)
    this.clearWatchdog()
    this.timer = null
    this.freshnessTimer = null
    const socket = this.socket
    this.socket = null
    this.bookValid = false
    this.closeFundingConnection()
    socket?.close()
    this.setState('stopped')
  }

  /** Invoke from an injected clock/timer; heartbeats never refresh market evidence. */
  tick(): MarketStatus {
    if (this.stopped) return this.state
    const now = this.options.clock()
    const tickerStale =
      this.lastTickerAt === null || now - this.lastTickerAt > this.limits.stale
    if (!this.bookEnabled) {
      if (tickerStale) this.setState('stale', 'ticker_stale')
      else {
        this.reconnectAttempt = 0
        this.setState('live')
      }
      return this.state
    }
    const bookStale =
      this.lastBookAt === null || now - this.lastBookAt > this.limits.stale
    if (bookStale || tickerStale || !this.bookValid) {
      if (bookStale) {
        this.bookValid = false
        this.requestBookSnapshot()
      }
      this.setState('stale', 'book_or_ticker_stale')
    } else {
      this.reconnectAttempt = 0
      this.setState('live')
    }
    return this.state
  }

  /**
   * Drops the current socket and opens a new one with the usual backoff. Used by the watchdog and by
   * the capture when several sources fail together. Safe on a dead socket: it never waits for a close
   * event. A no-op when stopped or when a reconnect is already scheduled.
   */
  reconnect(reason: string): void {
    if (this.stopped || this.timer !== null) return
    const socket = this.socket
    this.socket = null
    this.bookValid = false
    this.clearWatchdog()
    this.closeFundingConnection()
    this.pendingRecovery = { reason, at: this.options.clock() }
    try {
      socket?.close()
    } catch {
      // Already dead: that is the reason we are here.
    }
    this.setState('disconnected', reason)
    this.options.onResilience?.({
      reason,
      action: 'reconnect_websocket',
      result: 'recovering',
    })
    this.scheduleReconnect()
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null)
      this.options.clearTimeout(this.watchdogTimer)
    this.watchdogTimer = null
  }

  private armWatchdog(): void {
    this.clearWatchdog()
    if (this.stopped) return
    this.watchdogArmedAt = this.options.clock()
    this.watchdogTimer = this.options.setTimeout(() => {
      this.watchdogTimer = null
      this.watchdog()
    }, this.limits.watchdog)
  }

  private watchdog(): void {
    if (this.stopped || this.socket === null) return
    const now = this.options.clock()
    // The check itself ran far later than asked: this process was blocked or the machine slept. Frames
    // that arrived meanwhile are still queued, so judging silence now would reconnect a healthy socket.
    // Skip this one check and look again after the queue has been delivered.
    const lateBy = now - this.watchdogArmedAt - this.limits.watchdog
    if (lateBy > 2_000) {
      this.options.onResilience?.({
        reason: 'process_blocked',
        action: 'skip_watchdog_check',
        result: 'info',
        detail: `${lateBy} ms late`,
      })
      return this.armWatchdog()
    }
    if (!this.opened && now - this.connectStartedAt > this.limits.connect)
      return this.reconnect('connect_timeout')
    if (this.opened && now - this.lastActivityAt > this.limits.silence)
      return this.reconnect('silent_socket')
    if (this.opened && now - this.lastDataAt > this.limits.dataSilence)
      return this.reconnect('feed_silent')
    this.armWatchdog()
  }

  private setState(state: MarketStatus, reason?: string): void {
    if (this.state === state && this.stateReason === reason) return
    this.state = state
    this.stateReason = reason
    this.options.onState?.(state, reason)
  }

  private connect(): void {
    if (this.stopped) return
    this.epoch += 1
    this.bookValid = false
    this.bookResnapshotRequested = false
    this.lastBookSeq = null
    this.bids.clear()
    this.asks.clear()
    this.bestBid = this.bestAsk = undefined
    this.seqs.clear()
    this.lastTickerAt = null
    this.lastTickerSuspended = true
    this.lastTickerMarkAvailable = false
    this.closeFundingConnection()
    this.setState('connecting')
    this.opened = false
    this.connectStartedAt =
      this.lastActivityAt =
      this.lastDataAt =
        this.options.clock()
    this.armWatchdog()
    try {
      const socket = this.options.makeSocket(this.options.url ?? FUTURES_WS_URL)
      this.socket = socket
      socket.onopen = () => {
        if (this.stopped || this.socket !== socket) return
        this.opened = true
        this.lastActivityAt = this.lastDataAt = this.options.clock()
        this.fundingConnectedAt = this.lastActivityAt
        this.fundingKey = this.fundingAliveAt = null
        this.setState('syncing')
        for (const message of marketSubscriptions(
          this.bookEnabled ? undefined : ['trade', 'ticker'],
          this.productId,
        ))
          socket.send(message)
      }
      socket.onmessage = ({ data }) => {
        if (this.stopped || this.socket !== socket) return
        // Any frame proves the link is alive, heartbeats and info included.
        this.lastActivityAt = this.options.clock()
        if (this.pendingRecovery !== null) {
          const { reason, at } = this.pendingRecovery
          this.pendingRecovery = null
          this.options.onResilience?.({
            reason,
            action: 'reconnect_websocket',
            result: 'recovered',
            detail: `${this.lastActivityAt - at} ms`,
          })
        }
        try {
          this.accept(data)
        } catch (error) {
          if (this.stopped) return
          this.rejectedCount += 1
          this.bookValid = false
          this.requestBookSnapshot()
          this.setState(
            'degraded',
            error instanceof Error ? error.message : 'invalid_feed_message',
          )
        }
      }
      socket.onerror = () => this.setState('degraded', 'websocket_error')
      socket.onclose = () => {
        if (this.socket !== socket) return
        this.socket = null
        this.bookValid = false
        this.closeFundingConnection()
        this.setState('disconnected', 'connection_closed')
        this.scheduleReconnect()
      }
    } catch (error) {
      this.socket = null
      this.bookValid = false
      this.setState(
        'degraded',
        error instanceof Error ? error.message : 'socket_creation_failed',
      )
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer !== null) return
    const base = Math.min(
      this.limits.max,
      this.limits.min * 2 ** Math.min(this.reconnectAttempt, 16),
    )
    const random = this.options.random()
    if (!Number.isFinite(random) || random < 0 || random > 1)
      throw new RangeError('Jitter source must be between zero and one.')
    const delay = Math.min(this.limits.max, Math.round(base * (0.5 + random)))
    this.reconnectAttempt += 1
    this.timer = this.options.setTimeout(() => {
      this.timer = null
      this.connect()
    }, delay)
  }

  private accept(data: unknown): void {
    const text =
      typeof data === 'string'
        ? data
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : ''
    if (!text) throw new TypeError('Unsupported or empty websocket frame.')
    const value = decodeProviderJson(text)
    const item = record(value, 'websocket message')
    if (item.event === 'error' || String(item.event ?? '').endsWith('_failed'))
      throw new Error(
        `Kraken Futures subscription error: ${String(item.message ?? item.event)}`,
      )
    if (
      item.event === 'subscribed' ||
      item.event === 'info' ||
      item.event === 'pong' ||
      item.feed === 'heartbeat'
    )
      return
    const receivedAt = integer(this.options.clock(), 'receivedAt')
    const context = {
      productId: this.productId,
      receivedAt,
      persistedAt: receivedAt,
      epoch: this.epoch,
    }
    if (item.feed === 'trade_snapshot') {
      for (const trade of parseTradeSnapshot(value, context)) {
        const outcome = this.persistRaw(trade, text)
        if (outcome !== 'duplicate') this.lastReceivedAt = receivedAt
      }
      return
    }
    let event: TradeEvent | BookEvent | TickerEvent
    if (item.feed === 'trade')
      event = { ...parseTradeMessage(value, context), rawJson: text }
    else if (item.feed === 'book' || item.feed === 'book_snapshot')
      event = { ...parseBookMessage(value, context), rawJson: text }
    else if (item.feed === 'ticker') {
      const parsed = parseTickerMessage(value, context)
      const previousTicker = this.seqs.get('ticker')
      event = {
        ...parsed,
        seq: item.seq === undefined ? (previousTicker ?? 0) + 1 : parsed.seq,
        sequenceSource:
          item.seq === undefined ? 'collector_arrival' : 'provider',
        rawJson: text,
      }
      this.recordFunding(item, receivedAt)
    } else throw new TypeError('Unsupported futures feed message.')
    const previous = this.seqs.get(event.type)
    if (event.type === 'book' && event.snapshot) {
      this.bids.clear()
      this.asks.clear()
      for (const entry of event.bids ?? [])
        this.bids.set(entry.price, entry.quantity)
      for (const entry of event.asks ?? [])
        this.asks.set(entry.price, entry.quantity)
      this.bestBid = scanBest(this.bids, 1)
      this.bestAsk = scanBest(this.asks, -1)
      this.bookValid = this.bids.size > 0 && this.asks.size > 0
      this.bookSequenceContiguous = this.bookValid
      this.bookResnapshotRequested = false
      this.lastBookSeq = event.seq
      this.lastBookAt = receivedAt
      if (!this.bookValid) {
        this.gapCount += 1
        this.setState('degraded', 'invalid_book_depth_requires_snapshot')
        this.requestBookSnapshot()
      }
      if (!this.bookValid) {
        this.gapCount += 1
        this.setState('degraded', 'invalid_book_depth_requires_snapshot')
        this.requestBookSnapshot()
      }
    } else if (event.type === 'book') {
      const expectedSeq = previous === undefined ? undefined : previous + 1
      if (!this.bookValid) return
      if (expectedSeq === undefined || event.seq <= previous!) {
        this.bookValid = false
        this.gapCount += 1
        this.options.persistGap({
          feed: 'book',
          productId: this.productId,
          epoch: this.epoch,
          ...(expectedSeq === undefined ? {} : { expectedSeq }),
          actualSeq: event.seq,
          detectedAt: receivedAt,
          reason: 'book_sequence_regression_requires_fresh_snapshot',
          policyVersion: MARKET_POLICY_VERSION,
        })
        this.setState('degraded', 'book_sequence_gap_requires_snapshot')
        this.requestBookSnapshot()
        return
      }
      if (event.seq > expectedSeq) {
        this.sequenceDiscontinuityCount += 1
        this.bookValid = false
        this.bookSequenceContiguous = false
        this.gapCount += 1
        this.options.persistGap({
          feed: 'book',
          productId: this.productId,
          epoch: this.epoch,
          expectedSeq,
          actualSeq: event.seq,
          detectedAt: receivedAt,
          reason: 'book_sequence_gap_requires_fresh_snapshot',
          policyVersion: MARKET_POLICY_VERSION,
        })
        this.setState('degraded', 'book_sequence_gap_requires_snapshot')
        this.requestBookSnapshot()
        return
      }
      const levels = event.side === 'bid' ? this.bids : this.asks
      const isBid = event.side === 'bid'
      const price = event.price!
      if (event.quantity === '0') {
        levels.delete(price)
        if (price === (isBid ? this.bestBid : this.bestAsk)) {
          if (isBid) this.bestBid = scanBest(this.bids, 1)
          else this.bestAsk = scanBest(this.asks, -1)
        }
      } else {
        levels.set(price, event.quantity!)
        const best = isBid ? this.bestBid : this.bestAsk
        if (
          best === undefined ||
          compareDecimals(price, best) * (isBid ? 1 : -1) > 0
        ) {
          if (isBid) this.bestBid = price
          else this.bestAsk = price
        }
      }
      const bestBid = this.bestBid
      const bestAsk = this.bestAsk
      if (
        this.bids.size === 0 ||
        this.asks.size === 0 ||
        (bestBid !== undefined &&
          bestAsk !== undefined &&
          compareDecimals(bestBid, bestAsk) >= 0)
      ) {
        this.bookValid = false
        this.gapCount += 1
        this.options.persistGap({
          feed: 'book',
          productId: this.productId,
          epoch: this.epoch,
          expectedSeq: expectedSeq!,
          actualSeq: event.seq,
          detectedAt: receivedAt,
          reason: 'book_delta_would_cross_the_reconstructed_book',
          policyVersion: MARKET_POLICY_VERSION,
        })
        this.setState('degraded', 'invalid_book_depth_requires_snapshot')
        this.requestBookSnapshot()
        return
      }
      if (
        this.bids.size > MAX_BOOK_LEVELS ||
        this.asks.size > MAX_BOOK_LEVELS
      ) {
        this.bookValid = false
        this.gapCount += 1
        this.options.persistGap({
          feed: 'book',
          productId: this.productId,
          epoch: this.epoch,
          expectedSeq: expectedSeq!,
          actualSeq: event.seq,
          detectedAt: receivedAt,
          reason: 'reconstructed_book_exceeds_level_bound',
          policyVersion: MARKET_POLICY_VERSION,
        })
        this.setState('degraded', 'book_level_limit_requires_snapshot')
        this.requestBookSnapshot()
        return
      }
      this.lastBookSeq = event.seq
      this.lastBookAt = receivedAt
    } else if (
      event.type === 'trade' &&
      previous !== undefined &&
      event.seq > previous + 1
    ) {
      this.sequenceDiscontinuityCount += 1
    }
    if (
      previous !== undefined &&
      event.seq <= previous &&
      !(event.type === 'book' && event.snapshot)
    ) {
      if (event.type === 'trade' && this.tradeIds.has(event.uid)) return
      throw new Error(`${event.type} sequence is duplicate or out of order.`)
    }
    if (event.type === 'trade') {
      if (this.tradeIds.has(event.uid)) return
      this.tradeIds.add(event.uid)
      if (this.tradeIds.size > 250_000)
        this.tradeIds.delete(this.tradeIds.values().next().value!)
    }
    this.seqs.set(event.type, event.seq)
    this.lastReceivedAt = receivedAt
    if (event.type !== 'trade') this.lastDataAt = receivedAt
    this.lastClockSkewMs = receivedAt - event.eventTime
    if (event.type === 'ticker') {
      this.lastTickerAt = receivedAt
      this.lastTickerSuspended = event.suspended
      this.lastTickerMarkAvailable = event.mark !== undefined
    }
    this.scheduleFreshnessCheck()
    try {
      const quality = this.bookQuality
      const integrityEvent = {
        ...event,
        ...(event.type === 'book' || event.type === 'trade'
          ? { sequenceIntegrity: 'monotonic_only_unproven' as const }
          : {}),
        marketQuality: {
          schema_version: 'futures-market-quality-attestation.v1' as const,
          policy_version: quality.qualityPolicy,
          source_guarantee: quality.sourceGuarantee,
          epoch: this.epoch,
          feed_sequence: event.seq,
          received_at: receivedAt,
          book_valid: this.bookEnabled ? quality.valid : null,
          book_sequence_integrity: this.bookEnabled
            ? quality.sequenceIntegrity
            : ('not_observed' as const),
        },
      }
      const outcome = this.persistRaw(integrityEvent, text)
      if (event.type === 'trade' && outcome !== 'duplicate' && !event.recovered)
        this.options.onTrade?.(event)
    } catch (error) {
      this.bookValid = false
      this.persistenceErrorCount += 1
      this.stopped = true
      if (this.timer !== null) this.options.clearTimeout(this.timer)
      if (this.freshnessTimer !== null)
        this.options.clearTimeout(this.freshnessTimer)
      this.clearWatchdog()
      this.timer = null
      this.freshnessTimer = null
      this.socket?.close()
      this.socket = null
      this.setState(
        'degraded',
        `market_persistence_failed:${error instanceof Error ? error.message : 'unknown'}`,
      )
      throw error
    }
    this.tick()
  }

  /** Never throws: funding capture must not stop market capture. */
  private recordFunding(
    item: Record<string, unknown>,
    receivedAt: number,
  ): void {
    const { persistFundingObservation, persistFundingMark } = this.options
    const connectedAt = this.fundingConnectedAt
    if (!persistFundingObservation || connectedAt === null) return
    try {
      const observation = fundingObservationFromTicker(item, {
        productId: this.productId,
        receivedAt,
        connectedAt,
        firstAfterConnect: this.fundingKey === null,
      })
      const key = fundingChangeKey(observation)
      if (key !== this.fundingKey) {
        persistFundingObservation(observation)
        this.fundingKey = key
      }
      // After the observation, so an `alive` mark always has one behind it.
      if (
        persistFundingMark &&
        (this.fundingAliveAt === null ||
          receivedAt - this.fundingAliveAt >= FUNDING_WS_ALIVE_MARK_INTERVAL_MS)
      ) {
        persistFundingMark({
          productId: this.productId,
          at: receivedAt,
          connectedAt,
          kind: 'alive',
        })
        this.fundingAliveAt = receivedAt
      }
    } catch (error) {
      this.options.onResilience?.({
        reason: 'funding_ws_capture_failed',
        action: 'retry_next_ticker',
        result: 'info',
        detail: error instanceof Error ? error.message : 'unknown',
      })
    }
  }

  private closeFundingConnection(): void {
    const connectedAt = this.fundingConnectedAt
    this.fundingConnectedAt = null
    this.fundingKey = this.fundingAliveAt = null
    if (connectedAt === null || !this.options.persistFundingMark) return
    try {
      this.options.persistFundingMark({
        productId: this.productId,
        at: this.options.clock(),
        connectedAt,
        kind: 'closed',
      })
    } catch (error) {
      this.options.onResilience?.({
        reason: 'funding_ws_capture_failed',
        action: 'continue',
        result: 'info',
        detail: error instanceof Error ? error.message : 'unknown',
      })
    }
  }

  private persistRaw(
    event: TradeEvent | BookEvent | TickerEvent,
    text: string,
  ): void | 'inserted' | 'duplicate' {
    return this.options.persist({
      ...event,
      persistedAt: integer(this.options.clock(), 'persistedAt'),
      rawJson: text,
    })
  }

  private requestBookSnapshot(): void {
    if (!this.bookEnabled || !this.socket || this.bookResnapshotRequested)
      return
    this.bookResnapshotRequested = true
    this.socket.send(
      JSON.stringify({
        event: 'unsubscribe',
        feed: 'book',
        product_ids: [this.productId],
      }),
    )
    this.socket.send(
      JSON.stringify({
        event: 'subscribe',
        feed: 'book',
        product_ids: [this.productId],
      }),
    )
  }

  private scheduleFreshnessCheck(): void {
    if (this.freshnessTimer !== null)
      this.options.clearTimeout(this.freshnessTimer)
    this.freshnessTimer = this.options.setTimeout(() => {
      this.freshnessTimer = null
      if (!this.stopped) this.tick()
    }, this.limits.stale + 1)
  }
}

/** Trade-derived revisions only; no empty-candle or zero-volume inference. */
