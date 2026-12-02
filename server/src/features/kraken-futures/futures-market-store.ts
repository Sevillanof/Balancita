import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import {
  FUNDING_SLIM_MARK,
  fundingLiteralExtract,
  fundingSlimBody,
  isFundingSlimBody,
  type HistoricalFundingResponse,
} from './historical-funding.ts'
import type { CaptureSavings } from './capture-savings.ts'
import {
  FUNDING_RECOVERY_LOOKBACK_MS,
  needsFundingSighting,
  recoveryFrom,
} from './recovery-cursor.ts'
import type { OfficialCandleResponse } from './official-candles.ts'
import type { AnalyticsResponse } from './market-analytics.ts'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson } from '../paper-futures/futures-canonical.ts'
import { FUTURES_PRODUCT } from './futures-market.ts'
import {
  FUNDING_PERIOD_MS,
  FUNDING_WS_COVERAGE_MAX_SILENCE_MS,
  type FundingWsComparison,
  type FundingWsMark,
  type FundingWsObservation,
  type FundingWsRateResult,
} from './funding-ws.ts'

type RecordValue = Record<string, unknown>
type StoredRow = { normalized_json: string; received_sequence: number }

function withReceivedSequence(row: StoredRow): unknown {
  return {
    ...JSON.parse(row.normalized_json),
    receivedSequence: Number(row.received_sequence),
  }
}

function asRecord(value: unknown): RecordValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Market event must be an object.')
  return value as RecordValue
}

/** Latest stored state of a candle, used to resume it after a restart. */
export interface StoredCandleHead {
  readonly id: string
  readonly intervalMs: number
  readonly bucketStart: number
  readonly revision: number
  readonly knownAt: number
  readonly closed: boolean
  readonly open: string
  readonly high: string
  readonly low: string
  readonly close: string
  readonly volumeBtc: string
  readonly tradeCount: number
  readonly sourceHash: string
}

/** First-known revision of an official Kraken candle. */
export interface OfficialStoredCandle {
  readonly intervalMs: number
  readonly bucketStart: number
  readonly closeAt: number
  readonly knownAt: number
  readonly open: string
  readonly high: string
  readonly low: string
  readonly close: string
  readonly volumeBtc: string
  readonly responseSha256: string
  readonly revisionHash: string
}

export interface OfficialCandleQuality {
  readonly intervalMs: number
  readonly sinceBucketStart: number
  compared: number
  matched: number
  readonly closeMismatches: number[]
  readonly volumeMismatches: number[]
  /** Official buckets with no closed observed candle (capture down or quiet). */
  readonly observedMissing: number[]
  /** Buckets whose official values changed between fetches. */
  readonly officialRevisionConflicts: number[]
}

function sameDecimal(left: string, right: string): boolean {
  const normal = (value: string) => {
    let text = value.replace(/^0+(?=\d)/, '')
    if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '')
    return text
  }
  return normal(left) === normal(right)
}

function candleHead(row: RecordValue): StoredCandleHead {
  return {
    id: String(row.candle_id),
    intervalMs: Number(row.interval_ms),
    bucketStart: Number(row.bucket_start),
    revision: Number(row.revision),
    knownAt: Number(row.known_at),
    closed: Number(row.is_closed) === 1,
    open: String(row.open_price),
    high: String(row.high_price),
    low: String(row.low_price),
    close: String(row.close_price),
    volumeBtc: String(row.volume_btc),
    tradeCount: Number(row.trade_count),
    sourceHash: String(row.source_hash),
  }
}

function digest(value: unknown): string {
  return sha256(canonicalJson(value))
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Products whose trades and order book the capture may store (every pinned product gets REST tickers). */
const TRADE_BOOK_PRODUCTS: ReadonlySet<string> = new Set([
  FUTURES_PRODUCT,
  'PF_ETHUSD',
])

function time(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new TypeError(`${name} must be a non-negative safe integer.`)
  return value
}

/**
 * Periods that closed up to this long before a response are always sighted
 * again (a rate revision shows as another sighting); older ones only when they
 * have no post-close sighting yet.
 */
const FUNDING_RESIGHT_WINDOW_MS = 2 * 3_600_000
export type FundingPollPurpose = 'startup' | 'hourly' | 'retry' | 'settle'
export type FundingPollOutcome =
  'ok' | 'http_error' | 'timeout' | 'parse_error' | 'network_error' | 'aborted'
export type FundingPollRecord = Readonly<{
  productId: string
  purpose: FundingPollPurpose
  scheduledAt: number
  startedAt: number
  finishedAt: number
  outcome: FundingPollOutcome
  httpStatus?: number
  detail?: string
  response?: HistoricalFundingResponse
}>
const OFFICIAL_PRODUCT = /^PF_[A-Z0-9]{2,20}$/

function product(value: unknown): string {
  if (typeof value !== 'string' || !OFFICIAL_PRODUCT.test(value))
    throw new TypeError('Official candle product is invalid.')
  return value
}

function officialRow(row: RecordValue): OfficialStoredCandle {
  return {
    intervalMs: Number(row.interval_ms),
    closeAt: Number(row.bucket_start) + Number(row.interval_ms),
    bucketStart: Number(row.bucket_start),
    knownAt: Number(row.known_at),
    open: String(row.open_price),
    high: String(row.high_price),
    low: String(row.low_price),
    close: String(row.close_price),
    volumeBtc: String(row.volume_btc),
    responseSha256: String(row.response_sha256),
    revisionHash: String(row.revision_hash),
  }
}

// The tails below walk the rowid range after a cursor. The unary `+` keeps
// SQLite from choosing the product_id / interval_ms index instead: that plan
// reads every row of the product or interval and sorts them on each poll.

/** Exported so a test can check its query plan. */
export const TICKER_TRADE_EVENTS_AFTER_SQL = `SELECT rowid AS id, normalized_json FROM paper_futures_market_events
           WHERE rowid>? AND feed IN ('ticker','trade') AND +product_id=?
           ORDER BY rowid LIMIT ?`

/** Exported so a test can check its query plan. */
export const CANDLE_REVISIONS_AFTER_SQL = `SELECT rowid AS id, candle_id,interval_ms,bucket_start,revision,known_at,
             close_at,is_closed,coverage,open_price,high_price,low_price,
             close_price,volume_btc,trade_count
           FROM paper_futures_candle_revisions
           WHERE rowid>? AND +interval_ms=?
           ORDER BY rowid LIMIT ?`

/** Append-only public futures evidence store; callers must supply an isolated path. */
export class FuturesMarketStore {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  readonly readOnly: boolean
  private readonly savings: Partial<CaptureSavings>

  constructor(
    path: string,
    options: {
      readOnly?: boolean
      /** `FULL` fsyncs every commit (see docs/operacion-base-de-datos.md); default `NORMAL`. */
      synchronous?: 'NORMAL' | 'FULL'
      /** "Save less" switches of the capture (capture-savings.ts); all off by default. */
      savings?: Partial<CaptureSavings>
    } = {},
  ) {
    this.savings = options.savings ?? {}
    this.readOnly = options.readOnly ?? false
    if (!path || path === ':memory:') {
      if (path !== ':memory:')
        throw new TypeError('An explicit database path is required.')
      if (this.readOnly)
        throw new TypeError(
          'A read-only market source must be a database file.',
        )
    } else {
      if (this.readOnly && !existsSync(path))
        throw new Error('Read-only futures market source does not exist.')
      if (!this.readOnly) mkdirSync(dirname(path), { recursive: true })
    }
    this.db = new DatabaseSync(path, { readOnly: this.readOnly })
    if (!this.readOnly)
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
    if (path !== ':memory:' && !this.readOnly)
      // Every event keeps its own committed transaction; NORMAL in WAL mode
      // avoids an fsync per commit (durable against app crashes).
      this.db.exec(
        `PRAGMA journal_mode=WAL; PRAGMA synchronous=${options.synchronous === 'FULL' ? 'FULL' : 'NORMAL'}; PRAGMA wal_autocheckpoint=1000;`,
      )
    if (this.readOnly) {
      // Tolerate the single writer holding a commit lock; never writes.
      this.db.exec('PRAGMA busy_timeout=2000;')
      const version = this.schemaVersion()
      if (version < 3 || version > 7)
        throw new Error(
          'Read-only futures market source schema is unsupported.',
        )
      return
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_futures_market_migrations (
        version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(1, unixepoch('subsec') * 1000);
      CREATE TABLE IF NOT EXISTS paper_futures_instrument_versions (
        metadata_hash TEXT PRIMARY KEY, instrument_id TEXT NOT NULL, retrieved_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL, raw_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paper_futures_market_events (
        event_id TEXT PRIMARY KEY, feed TEXT NOT NULL, product_id TEXT NOT NULL,
        epoch INTEGER NOT NULL, seq INTEGER NOT NULL, event_time INTEGER NOT NULL,
        received_at INTEGER NOT NULL, persisted_at INTEGER NOT NULL, uid TEXT,
        raw_json TEXT NOT NULL, normalized_json TEXT NOT NULL, content_hash TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS paper_futures_market_trade_uid
        ON paper_futures_market_events(feed, product_id, uid) WHERE uid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS paper_futures_market_received
        ON paper_futures_market_events(product_id, received_at, seq);
      CREATE TABLE IF NOT EXISTS paper_futures_book_snapshots (
        event_id TEXT PRIMARY KEY REFERENCES paper_futures_market_events(event_id),
        product_id TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL,
        event_time INTEGER NOT NULL, received_at INTEGER NOT NULL, bids_json TEXT NOT NULL, asks_json TEXT NOT NULL
      ) STRICT;
      -- paper_futures_ticker_snapshots (legacy, never read, no longer written) is not created any more; old databases keep it.
      CREATE TABLE IF NOT EXISTS paper_futures_data_gaps (
        gap_id TEXT PRIMARY KEY, feed TEXT NOT NULL, product_id TEXT NOT NULL,
        epoch INTEGER NOT NULL, expected_seq INTEGER, actual_seq INTEGER,
        detected_at INTEGER NOT NULL, reason TEXT NOT NULL, policy_version TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS paper_futures_data_gaps_detected_at
        ON paper_futures_data_gaps(detected_at);
      CREATE TABLE IF NOT EXISTS paper_futures_candle_revisions (
        candle_id TEXT NOT NULL, interval_ms INTEGER NOT NULL, bucket_start INTEGER NOT NULL,
        revision INTEGER NOT NULL, known_at INTEGER NOT NULL, close_at INTEGER,
        is_closed INTEGER NOT NULL, coverage TEXT NOT NULL, open_price TEXT NOT NULL,
        high_price TEXT NOT NULL, low_price TEXT NOT NULL, close_price TEXT NOT NULL,
        volume_btc TEXT NOT NULL, trade_count INTEGER NOT NULL, source_hash TEXT NOT NULL,
        PRIMARY KEY(candle_id, revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS paper_futures_candle_revisions_bucket
        ON paper_futures_candle_revisions(interval_ms, bucket_start);
      INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(2, unixepoch('subsec') * 1000);
      CREATE TABLE IF NOT EXISTS paper_futures_market_quality_policies (
        policy_version TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(3, unixepoch('subsec') * 1000);
      CREATE TABLE IF NOT EXISTS paper_futures_funding_responses(
        sha256 TEXT PRIMARY KEY, received_at INTEGER NOT NULL, server_time TEXT NOT NULL, raw_response TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paper_futures_funding_periods(
        response_sha256 TEXT NOT NULL REFERENCES paper_futures_funding_responses(sha256),
        start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, funding_rate TEXT NOT NULL,
        known_at INTEGER NOT NULL, unit TEXT NOT NULL, PRIMARY KEY(response_sha256,start_ms)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_responses_no_update
        BEFORE UPDATE ON paper_futures_funding_responses BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_responses_no_delete
        BEFORE DELETE ON paper_futures_funding_responses BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_periods_no_update
        BEFORE UPDATE ON paper_futures_funding_periods BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_periods_no_delete
        BEFORE DELETE ON paper_futures_funding_periods BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_market_quality_policies_no_update
        BEFORE UPDATE ON paper_futures_market_quality_policies BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_market_quality_policies_no_delete
        BEFORE DELETE ON paper_futures_market_quality_policies BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_market_events_no_update
        BEFORE UPDATE ON paper_futures_market_events BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_market_events_no_delete
        BEFORE DELETE ON paper_futures_market_events BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_instrument_versions_no_update
        BEFORE UPDATE ON paper_futures_instrument_versions BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_instrument_versions_no_delete
        BEFORE DELETE ON paper_futures_instrument_versions BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_book_snapshots_no_update
        BEFORE UPDATE ON paper_futures_book_snapshots BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_book_snapshots_no_delete
        BEFORE DELETE ON paper_futures_book_snapshots BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_data_gaps_no_update
        BEFORE UPDATE ON paper_futures_data_gaps BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_data_gaps_no_delete
        BEFORE DELETE ON paper_futures_data_gaps BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_candle_revisions_no_update
        BEFORE UPDATE ON paper_futures_candle_revisions BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_candle_revisions_no_delete
        BEFORE DELETE ON paper_futures_candle_revisions BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TABLE IF NOT EXISTS paper_futures_official_candle_responses(
        sha256 TEXT PRIMARY KEY, interval_ms INTEGER NOT NULL, from_ms INTEGER NOT NULL,
        to_ms INTEGER NOT NULL, received_at INTEGER NOT NULL, raw_response TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paper_futures_official_candles(
        interval_ms INTEGER NOT NULL, bucket_start INTEGER NOT NULL, revision_hash TEXT NOT NULL,
        known_at INTEGER NOT NULL, open_price TEXT NOT NULL, high_price TEXT NOT NULL,
        low_price TEXT NOT NULL, close_price TEXT NOT NULL, volume_btc TEXT NOT NULL,
        response_sha256 TEXT NOT NULL REFERENCES paper_futures_official_candle_responses(sha256),
        PRIMARY KEY(interval_ms, bucket_start, revision_hash)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS paper_futures_official_candle_responses_no_update
        BEFORE UPDATE ON paper_futures_official_candle_responses BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_official_candle_responses_no_delete
        BEFORE DELETE ON paper_futures_official_candle_responses BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_official_candles_no_update
        BEFORE UPDATE ON paper_futures_official_candles BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_official_candles_no_delete
        BEFORE DELETE ON paper_futures_official_candles BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(4, unixepoch('subsec') * 1000);
    `)
    this.migrateOfficialCandlesToProducts()
    // Migration 6: public Kraken analytics (flow, open interest, positioning, depth).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_futures_analytics_responses(
        product_id TEXT NOT NULL, sha256 TEXT NOT NULL, metric TEXT NOT NULL,
        interval_ms INTEGER NOT NULL, from_ms INTEGER NOT NULL, received_at INTEGER NOT NULL,
        raw_response TEXT NOT NULL, PRIMARY KEY(product_id, sha256)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paper_futures_analytics_points(
        product_id TEXT NOT NULL, metric TEXT NOT NULL, interval_ms INTEGER NOT NULL,
        bucket_start INTEGER NOT NULL, revision_hash TEXT NOT NULL, known_at INTEGER NOT NULL,
        values_json TEXT NOT NULL, response_sha256 TEXT NOT NULL,
        PRIMARY KEY(product_id, metric, interval_ms, bucket_start, revision_hash),
        FOREIGN KEY(product_id, response_sha256) REFERENCES paper_futures_analytics_responses(product_id, sha256)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS paper_futures_analytics_responses_no_update
        BEFORE UPDATE ON paper_futures_analytics_responses BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_analytics_responses_no_delete
        BEFORE DELETE ON paper_futures_analytics_responses BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_analytics_points_no_update
        BEFORE UPDATE ON paper_futures_analytics_points BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_analytics_points_no_delete
        BEFORE DELETE ON paper_futures_analytics_points BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
      INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(6, unixepoch('subsec') * 1000);
    `)
    // Migration 7: funding history per product (existing rows are PF_XBTUSD).
    const fundingColumns = this.db
      .prepare('PRAGMA table_info(paper_futures_funding_periods)')
      .all() as Array<{ name: string }>
    if (!fundingColumns.some((column) => column.name === 'product_id'))
      this.db.exec(
        "ALTER TABLE paper_futures_funding_periods ADD COLUMN product_id TEXT NOT NULL DEFAULT 'PF_XBTUSD'",
      )
    this.db.exec(
      "INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(7, unixepoch('subsec') * 1000)",
    )
    // Additive funding evidence (#184). Deliberately not a numbered migration:
    // readers of schema versions 3-7 keep working; readers detect these tables
    // in sqlite_master.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_futures_funding_polls(
        product_id TEXT NOT NULL, started_at INTEGER NOT NULL, purpose TEXT NOT NULL,
        scheduled_at INTEGER NOT NULL, finished_at INTEGER NOT NULL, outcome TEXT NOT NULL,
        http_status INTEGER, detail TEXT, response_sha256 TEXT,
        extract_text TEXT, extract_sha256 TEXT, extract_periods INTEGER,
        PRIMARY KEY(product_id, started_at, purpose)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paper_futures_funding_sightings(
        product_id TEXT NOT NULL, start_ms INTEGER NOT NULL, received_at INTEGER NOT NULL,
        funding_rate TEXT NOT NULL, end_ms INTEGER NOT NULL, server_time TEXT NOT NULL,
        response_sha256 TEXT NOT NULL,
        PRIMARY KEY(product_id, start_ms, received_at)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS paper_futures_funding_backlog(
        product_id TEXT PRIMARY KEY, done_at INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_backlog_no_update
        BEFORE UPDATE ON paper_futures_funding_backlog BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_backlog_no_delete
        BEFORE DELETE ON paper_futures_funding_backlog BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_polls_no_update
        BEFORE UPDATE ON paper_futures_funding_polls BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_polls_no_delete
        BEFORE DELETE ON paper_futures_funding_polls BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_sightings_no_update
        BEFORE UPDATE ON paper_futures_funding_sightings BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_sightings_no_delete
        BEFORE DELETE ON paper_futures_funding_sightings BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
    `)
    // Real-time funding from the WebSocket ticker (docs/funding-ws-btc.md).
    // Additive as well: older readers ignore these tables.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS paper_futures_funding_ws_observations(
        product_id TEXT NOT NULL, received_at INTEGER NOT NULL, event_time INTEGER NOT NULL,
        connected_at INTEGER NOT NULL, first_after_connect INTEGER NOT NULL,
        funding_rate TEXT NOT NULL, relative_funding_rate TEXT NOT NULL,
        funding_rate_prediction TEXT NOT NULL, relative_funding_rate_prediction TEXT NOT NULL,
        next_funding_rate_time INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS paper_futures_funding_ws_observations_at
        ON paper_futures_funding_ws_observations(product_id, received_at);
      CREATE TABLE IF NOT EXISTS paper_futures_funding_ws_marks(
        product_id TEXT NOT NULL, at INTEGER NOT NULL, connected_at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('alive','closed'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS paper_futures_funding_ws_marks_at
        ON paper_futures_funding_ws_marks(product_id, at);
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_ws_observations_no_update
        BEFORE UPDATE ON paper_futures_funding_ws_observations BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_ws_observations_no_delete
        BEFORE DELETE ON paper_futures_funding_ws_observations BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_ws_marks_no_update
        BEFORE UPDATE ON paper_futures_funding_ws_marks BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS paper_futures_funding_ws_marks_no_delete
        BEFORE DELETE ON paper_futures_funding_ws_marks BEGIN SELECT RAISE(ABORT, 'funding evidence is immutable'); END;
    `)
  }

  /**
   * Migration 5: `product_id` joins the official candle tables and their keys.
   *
   * Schema 4 held PF_XBTUSD only. A primary key cannot be altered and the
   * append-only triggers forbid UPDATE/DELETE, so the tables are rebuilt:
   * copy every row, with its rowid and every value untouched, into new tables
   * (existing rows become PF_XBTUSD), drop the old ones (DROP TABLE does not
   * fire DELETE triggers; their triggers go with them), rename the new ones
   * into place and recreate the triggers. It all runs in one IMMEDIATE
   * transaction, so a crash leaves the old shape and readers see old or new,
   * never a mix. Foreign keys are off only while rebuilding (the SQLite
   * recommendation for table rebuilds) and `foreign_key_check` must be clean
   * before it commits. Rowids are preserved because the gateway tails official
   * candles by rowid. A file that already has `product_id` is not touched.
   */
  private migrateOfficialCandlesToProducts(): void {
    const hasProduct = (this.db
      .prepare(
        "SELECT 1 FROM pragma_table_info('paper_futures_official_candles') WHERE name='product_id'",
      )
      .get() ?? undefined) as unknown
    if (hasProduct === undefined) {
      this.db.exec('PRAGMA foreign_keys=OFF')
      try {
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE paper_futures_official_candle_responses_v5(
            product_id TEXT NOT NULL, sha256 TEXT NOT NULL, interval_ms INTEGER NOT NULL,
            from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL, received_at INTEGER NOT NULL,
            raw_response TEXT NOT NULL, PRIMARY KEY(product_id, sha256)
          ) STRICT;
          INSERT INTO paper_futures_official_candle_responses_v5(rowid, product_id, sha256, interval_ms, from_ms, to_ms, received_at, raw_response)
            SELECT rowid, '${FUTURES_PRODUCT}', sha256, interval_ms, from_ms, to_ms, received_at, raw_response
            FROM paper_futures_official_candle_responses ORDER BY rowid;
          CREATE TABLE paper_futures_official_candles_v5(
            product_id TEXT NOT NULL, interval_ms INTEGER NOT NULL, bucket_start INTEGER NOT NULL,
            revision_hash TEXT NOT NULL, known_at INTEGER NOT NULL, open_price TEXT NOT NULL,
            high_price TEXT NOT NULL, low_price TEXT NOT NULL, close_price TEXT NOT NULL,
            volume_btc TEXT NOT NULL, response_sha256 TEXT NOT NULL,
            PRIMARY KEY(product_id, interval_ms, bucket_start, revision_hash),
            FOREIGN KEY(product_id, response_sha256) REFERENCES paper_futures_official_candle_responses_v5(product_id, sha256)
          ) STRICT;
          INSERT INTO paper_futures_official_candles_v5(rowid, product_id, interval_ms, bucket_start, revision_hash, known_at,
              open_price, high_price, low_price, close_price, volume_btc, response_sha256)
            SELECT rowid, '${FUTURES_PRODUCT}', interval_ms, bucket_start, revision_hash, known_at,
              open_price, high_price, low_price, close_price, volume_btc, response_sha256
            FROM paper_futures_official_candles ORDER BY rowid;
          DROP TABLE paper_futures_official_candles;
          DROP TABLE paper_futures_official_candle_responses;
          ALTER TABLE paper_futures_official_candle_responses_v5 RENAME TO paper_futures_official_candle_responses;
          ALTER TABLE paper_futures_official_candles_v5 RENAME TO paper_futures_official_candles;
          CREATE TRIGGER paper_futures_official_candle_responses_no_update
            BEFORE UPDATE ON paper_futures_official_candle_responses BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
          CREATE TRIGGER paper_futures_official_candle_responses_no_delete
            BEFORE DELETE ON paper_futures_official_candle_responses BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
          CREATE TRIGGER paper_futures_official_candles_no_update
            BEFORE UPDATE ON paper_futures_official_candles BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
          CREATE TRIGGER paper_futures_official_candles_no_delete
            BEFORE DELETE ON paper_futures_official_candles BEGIN SELECT RAISE(ABORT, 'market evidence is immutable'); END;
        `)
        const violations = this.db.prepare('PRAGMA foreign_key_check').all()
        if (violations.length > 0)
          throw new Error('Official candle migration broke a foreign key.')
        this.db.exec(
          "INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(5, unixepoch('subsec') * 1000); COMMIT",
        )
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // no transaction was open
        }
        throw error
      } finally {
        this.db.exec('PRAGMA foreign_keys=ON')
      }
      return
    }
    this.db.exec(
      "INSERT OR IGNORE INTO paper_futures_market_migrations VALUES(5, unixepoch('subsec') * 1000)",
    )
  }

  /** Read-only stores on a schema-3/4 file have no per-product official candles (schema 4 has no product column). */
  private hasOfficialCandles(): boolean {
    return this.schemaVersion() >= 5
  }

  /** Prepares each hot-path statement once per connection. */
  private prepared(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  /** Diagnostic: current connection `synchronous` level (1 = NORMAL). */
  synchronousLevel(): number {
    const row = this.db.prepare('PRAGMA synchronous').get() as {
      synchronous: number
    }
    return Number(row.synchronous)
  }

  /**
   * Folds the WAL back into the database file without blocking readers or the
   * writer (`PASSIVE`): a long-lived reader can hold part of it back, so the
   * result says how many WAL frames exist and how many were moved.
   */
  checkpoint(): { busy: boolean; walFrames: number; moved: number } {
    const row = this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as {
      busy: number
      log: number
      checkpointed: number
    }
    return {
      busy: row.busy !== 0,
      walFrames: Number(row.log),
      moved: Number(row.checkpointed),
    }
  }

  /**
   * `wal_checkpoint(TRUNCATE)`: folds the whole WAL into the file and empties
   * it. Used right after the machine wakes up, before heavy writes resume. It
   * waits for readers (up to the busy timeout) and reports `busy` if it could not.
   */
  checkpointTruncate(): { busy: boolean; walFrames: number; moved: number } {
    const row = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {
      busy: number
      log: number
      checkpointed: number
    }
    return {
      busy: row.busy !== 0,
      walFrames: Number(row.log),
      moved: Number(row.checkpointed),
    }
  }

  close(): void {
    this.statements.clear()
    this.db.close()
  }

  private slimCursor = 0
  /** Last rowid already examined by the ticker pass (0 = not started). */
  private tickerCursor = 0
  private boundsCache:
    | { at: number; key: string; ticker: number; event: number; raw: number }
    | undefined

  /**
   * Online retention for the capture process (the sole writer): tickers older
   * than `tickerRetentionMs` and trades/books older than `eventRetentionMs` are
   * deleted; once a trade/book is older than `rawKeepMs` the copies of the provider
   * message inside `normalized_json` (`raw`, `rawJson`) are dropped: the same bytes
   * stay whole in the `raw_json` column. Candles, funding, analytics
   * and gaps are never touched. Work is bounded per call (`maxBatches` of
   * `batchSize` rows, 5 000 by default) and `done` says whether it caught up. The
   * database is synchronous: the capture's event loop is blocked for as long as a
   * call runs, so the capture calls it with small batches and yields in between
   * (see retention-runner.ts). Each batch lifts the immutability
   * triggers only inside its own transaction and restores them before commit.
   * Freed pages are reused by new events, so the file stops growing; with
   * `auto_vacuum=INCREMENTAL` (set by `market:prune --vacuum`) they are also
   * returned to the OS.
   */
  trimRawEvents(
    policy: {
      now: number
      tickerRetentionMs: number
      eventRetentionMs: number
      rawKeepMs: number
    },
    maxBatches = 20,
    options: { batchSize?: number; vacuumPages?: number } = {},
  ): { deleted: number; slimmed: number; done: boolean; batches: number } {
    const BATCH = Math.max(1, Math.floor(options.batchSize ?? 5_000))
    const bound = (cutoff: number): number => {
      // Rowids grow with received_at: bisect instead of scanning.
      // Separate statements: MIN and MAX together force a full table scan.
      const first = this.db
        .prepare(
          'SELECT rowid AS id FROM paper_futures_market_events ORDER BY rowid LIMIT 1',
        )
        .get() as { id: number } | undefined
      const lastRow = this.db
        .prepare(
          'SELECT rowid AS id FROM paper_futures_market_events ORDER BY rowid DESC LIMIT 1',
        )
        .get() as { id: number } | undefined
      if (!first || !lastRow) return 0
      const range = { lo: first.id, hi: lastRow.id }
      let lo = Number(range.lo)
      let hi = Number(range.hi)
      const at = this.db.prepare(
        'SELECT rowid AS id, received_at AS t FROM paper_futures_market_events WHERE rowid>=? ORDER BY rowid LIMIT 1',
      )
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        const row = at.get(mid) as { id: number; t: number } | undefined
        if (!row || row.t >= cutoff) hi = mid
        else lo = mid + 1
      }
      // The loop leaves `lo` on the last row when every row is expired.
      const last = at.get(lo) as { id: number; t: number } | undefined
      return last && last.t < cutoff ? lo : lo - 1
    }
    // Cutoffs only move forward, so a bound computed a few seconds ago is a safe
    // (smaller) one: reuse it instead of re-bisecting on every small step.
    const key = `${policy.tickerRetentionMs}:${policy.eventRetentionMs}:${policy.rawKeepMs}`
    let cached = this.boundsCache
    if (!cached || cached.key !== key || policy.now - cached.at > 5_000) {
      cached = {
        at: policy.now,
        key,
        ticker: bound(policy.now - policy.tickerRetentionMs),
        event: bound(policy.now - policy.eventRetentionMs),
        raw: bound(policy.now - policy.rawKeepMs),
      }
      this.boundsCache = cached
    }
    const tickerBound = cached.ticker
    const eventBound = cached.event
    const rawBound = cached.raw
    const tables = [
      'paper_futures_market_events',
      'paper_futures_book_snapshots',
    ]
    const triggers = ['no_delete', 'no_update'].flatMap((kind) =>
      tables.map((table) => {
        const row = this.db
          .prepare(
            `SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?`,
          )
          .get(`${table}_${kind}`) as { sql: string } | undefined
        return { name: `${table}_${kind}`, sql: row?.sql }
      }),
    )
    let deleted = 0
    let slimmed = 0
    let done = true
    const inGuardlessTransaction = (work: () => void): void => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const { name, sql } of triggers)
          if (sql) this.db.exec(`DROP TRIGGER ${name}`)
        work()
        for (const { sql } of triggers) if (sql) this.db.exec(sql)
        this.db.exec('COMMIT')
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // No open transaction.
        }
        throw error
      }
    }
    let batches = 0
    const deleteWhere = (condition: string, ...args: number[]): boolean => {
      while (batches < maxBatches) {
        batches += 1
        let removed = 0
        inGuardlessTransaction(() => {
          const ids = `SELECT event_id FROM paper_futures_market_events WHERE ${condition} ORDER BY rowid LIMIT ${BATCH}`
          this.db
            .prepare(
              `DELETE FROM paper_futures_book_snapshots WHERE event_id IN (${ids})`,
            )
            .run(...args)
          removed = Number(
            this.db
              .prepare(
                `DELETE FROM paper_futures_market_events WHERE rowid IN (SELECT rowid FROM paper_futures_market_events WHERE ${condition} ORDER BY rowid LIMIT ${BATCH})`,
              )
              .run(...args).changes,
          )
        })
        deleted += removed
        if (removed < BATCH) return true
      }
      // Out of batches for this call: caught up only if nothing matching is left.
      return (
        this.db
          .prepare(
            `SELECT 1 FROM paper_futures_market_events WHERE ${condition} LIMIT 1`,
          )
          .get(...args) === undefined
      )
    }
    // Tickers are interleaved with the (longer-kept) trades. A `feed='ticker' ORDER BY
    // rowid LIMIT n` query rescans every trade before the first ticker on each call
    // (hundreds of thousands of rows, ~2 s), so walk the rowid range with a cursor
    // instead: each step touches at most BATCH rowids.
    const deleteTickers = (): boolean => {
      if (this.tickerCursor === 0) {
        const first = this.db
          .prepare('SELECT MIN(rowid) AS id FROM paper_futures_market_events')
          .get() as { id: number | null }
        this.tickerCursor = Math.max(0, Number(first.id ?? 1) - 1)
      }
      while (this.tickerCursor < tickerBound) {
        if (batches >= maxBatches) return false
        batches += 1
        // Jump over runs of deleted (empty) rowids in O(log n).
        const next = this.db
          .prepare(
            'SELECT rowid AS id FROM paper_futures_market_events WHERE rowid>? ORDER BY rowid LIMIT 1',
          )
          .get(this.tickerCursor) as { id: number } | undefined
        if (!next || next.id > tickerBound) {
          this.tickerCursor = tickerBound
          break
        }
        const from = Math.max(this.tickerCursor, next.id - 1)
        const upTo = Math.min(from + BATCH, tickerBound)
        const window = `feed='ticker' AND rowid>? AND rowid<=?`
        inGuardlessTransaction(() => {
          this.db
            .prepare(
              `DELETE FROM paper_futures_book_snapshots WHERE event_id IN (SELECT event_id FROM paper_futures_market_events WHERE ${window})`,
            )
            .run(from, upTo)
          deleted += Number(
            this.db
              .prepare(
                `DELETE FROM paper_futures_market_events WHERE ${window}`,
              )
              .run(from, upTo).changes,
          )
        })
        this.tickerCursor = upTo
      }
      return true
    }
    if (tickerBound > 0) done = deleteTickers() && done
    if (eventBound > 0 && done)
      done = deleteWhere(`rowid<=?`, eventBound) && done
    if (done && rawBound > 0) {
      if (this.slimCursor === 0) {
        const first = this.db
          .prepare('SELECT MIN(rowid) AS id FROM paper_futures_market_events')
          .get() as { id: number | null }
        this.slimCursor = Math.max(0, Number(first.id ?? 1) - 1)
      }
      while (this.slimCursor < rawBound) {
        if (batches >= maxBatches) {
          done = false
          break
        }
        batches += 1
        const upTo = Math.min(this.slimCursor + BATCH, rawBound)
        const from = this.slimCursor
        inGuardlessTransaction(() => {
          slimmed += Number(
            this.db
              .prepare(
                `UPDATE paper_futures_market_events
                 SET normalized_json=json_remove(normalized_json,'$.raw','$.rawJson')
                 WHERE rowid>? AND rowid<=? AND feed<>'ticker'
                   AND (json_type(normalized_json,'$.rawJson') IS NOT NULL
                     OR json_type(normalized_json,'$.raw') IS NOT NULL)`,
              )
              .run(from, upTo).changes,
          )
        })
        this.slimCursor = upTo
      }
    }
    const mode = this.db.prepare('PRAGMA auto_vacuum').get() as {
      auto_vacuum: number
    }
    const vacuumPages = Math.floor(options.vacuumPages ?? 4_000)
    if (mode.auto_vacuum === 2 && vacuumPages > 0)
      this.db.exec(`PRAGMA incremental_vacuum(${vacuumPages})`)
    return { deleted, slimmed, done, batches }
  }

  /** Stores every period of the response, even those already known. */
  appendFundingResponse(response: HistoricalFundingResponse): void {
    this.writeFundingResponse(response, response.records, 'PF_XBTUSD')
  }

  /**
   * Stores the response (raw bytes and hash kept as provenance) only when it
   * adds knowledge: at least one `start_ms` not yet stored with the same rate.
   * Only those periods get rows, so a re-fetch of known history writes nothing.
   * A known period whose rate changed is new, conflicting evidence and is kept
   * with its own `known_at`. Readers still pick the first-known row per
   * `start_ms`, and new rows always get a higher rowid than every older one.
   */
  appendNewFundingKnowledge(
    response: HistoricalFundingResponse,
    productId: string = 'PF_XBTUSD',
  ): {
    stored: boolean
    newPeriods: number
  } {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    const known = new Set<string>()
    try {
      const rows = this.db
        .prepare(
          'SELECT DISTINCT start_ms, funding_rate FROM paper_futures_funding_periods WHERE product_id=?',
        )
        .all(productId) as Array<{ start_ms: number; funding_rate: string }>
      for (const row of rows) known.add(`${row.start_ms}:${row.funding_rate}`)
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('no such table')))
        throw error
    }
    const fresh = response.records.filter(
      (record) => !known.has(`${record.startMs}:${record.fundingRate}`),
    )
    if (fresh.length === 0) return { stored: false, newPeriods: 0 }
    // Switch FUTURES_FUNDING_BODY: `none` never keeps the full body; `daily` keeps the first new response of a
    // UTC day and product in full. Either way the others keep only the lines of their new periods
    // (see fundingSlimBody). If those lines cannot be isolated, the full body is kept: nothing is lost.
    const slim =
      this.savings.fundingBodyNone === true ||
      (this.savings.fundingBodyDaily === true &&
        this.fundingFullBodyOfDay(productId, response.receivedAtMs))
    let storedBody: string | undefined
    if (slim) {
      try {
        storedBody = fundingSlimBody(
          response,
          new Set(fresh.map((r) => r.startMs)),
        )
      } catch {
        storedBody = undefined
      }
    }
    this.writeFundingResponse(response, fresh, productId, storedBody)
    return { stored: true, newPeriods: fresh.length }
  }

  /**
   * Appends one funding attempt (any outcome, no body) and, when it got a
   * response, one sighting per closed period that has none after its close yet
   * (recovery from the last sighted hour, capped; see recovery-cursor.ts). A sighting is the rate Kraken showed at `received_at`; a rate change
   * shows up as two sightings of one period with different rates. The store
   * does not say when a period is "definitive": Kraken sends no such signal.
   * `extract_text` is the literal text of those periods from the response
   * (verifiable with `extract_sha256`); the full body is not kept.
   */
  recordFundingPoll(poll: FundingPollRecord): { sightings: number } {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    const response = poll.response
    const startedAt = time(poll.startedAt, 'startedAt')
    // Recovery rule (docs/captura-recuperacion.md): the cursor is the last
    // period of the product with a sighting after its close; a poll sights what
    // closed after it (the hours off included, the one open at shutdown among
    // them) plus the last two hours again. Only the first poll of a product on
    // a database also fills old holes, once, inside the lookback.
    const backlog =
      response !== undefined && !this.fundingBacklogDone(poll.productId)
    const cursor =
      response === undefined || backlog
        ? undefined
        : this.fundingCursor(poll.productId)
    const floor =
      response === undefined
        ? 0
        : recoveryFrom(
            undefined,
            response.receivedAtMs,
            FUNDING_RECOVERY_LOOKBACK_MS,
          )
    const sighted =
      response !== undefined && backlog
        ? this.sightedAfterClose(poll.productId, floor)
        : new Set<number>()
    const closed =
      response === undefined
        ? []
        : response.records.filter((record) =>
            needsFundingSighting({
              startMs: record.startMs,
              endMs: record.endMs,
              receivedAtMs: response.receivedAtMs,
              floorMs: floor,
              resightMs: FUNDING_RESIGHT_WINDOW_MS,
              cursorMs: cursor,
              sighted: backlog ? sighted : undefined,
            }),
          )
    if (
      response !== undefined &&
      sha256(response.rawResponse) !== response.sha256
    )
      throw new Error('Funding response hash mismatch.')
    const extract =
      response === undefined
        ? undefined
        : fundingLiteralExtract(
            response,
            new Set(closed.map((record) => record.startMs)),
          )
    // A sighted period missing from the extract is noted, never silent.
    const detail =
      [
        poll.detail,
        extract !== undefined && extract.periods !== closed.length
          ? `extract_mismatch: ${extract.periods} of ${closed.length} periods`
          : undefined,
      ]
        .filter((part) => part !== undefined)
        .join('; ')
        .slice(0, 200) || null
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO paper_futures_funding_polls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          poll.productId,
          startedAt,
          poll.purpose,
          time(poll.scheduledAt, 'scheduledAt'),
          time(poll.finishedAt, 'finishedAt'),
          poll.outcome,
          poll.httpStatus ?? null,
          detail,
          response?.sha256 ?? null,
          extract?.text ?? null,
          extract?.sha256 ?? null,
          extract?.periods ?? null,
        )
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO paper_futures_funding_sightings VALUES(?,?,?,?,?,?,?)',
      )
      if (backlog)
        this.db
          .prepare(
            'INSERT OR IGNORE INTO paper_futures_funding_backlog VALUES(?,?)',
          )
          .run(poll.productId, time(response!.receivedAtMs, 'receivedAtMs'))
      let sightings = 0
      for (const record of closed)
        sightings += Number(
          insert.run(
            poll.productId,
            time(record.startMs, 'funding start'),
            time(response!.receivedAtMs, 'receivedAtMs'),
            record.fundingRate,
            time(record.endMs, 'funding end'),
            response!.serverTime,
            response!.sha256,
          ).changes,
        )
      this.db.exec('COMMIT')
      return { sightings }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Whether this product already had its one-time catch-up on this database. */
  private fundingBacklogDone(productId: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT 1 AS done FROM paper_futures_funding_backlog WHERE product_id=?',
        )
        .get(productId) !== undefined
    )
  }

  /** Start of the last period of the product sighted after its close (index walk from the newest). */
  private fundingCursor(productId: string): number | undefined {
    const row = this.db
      .prepare(
        'SELECT start_ms AS startMs FROM paper_futures_funding_sightings WHERE product_id=? AND received_at>=end_ms ORDER BY start_ms DESC LIMIT 1',
      )
      .get(productId) as { startMs: number } | undefined
    return row?.startMs
  }

  /** Period starts of the product that already have a sighting at or after their close. */
  private sightedAfterClose(productId: string, sinceMs: number): Set<number> {
    const rows = this.db
      .prepare(
        'SELECT DISTINCT start_ms AS startMs FROM paper_futures_funding_sightings WHERE product_id=? AND start_ms>=? AND received_at>=end_ms',
      )
      .all(productId, sinceMs) as Array<{ startMs: number }>
    return new Set(rows.map((row) => row.startMs))
  }

  /** `null` when the table does not exist (older database), `[]` when it is empty. */
  fundingSightings(
    productId: string,
    knownAtCutoff: number,
  ): Record<string, unknown>[] | null {
    time(knownAtCutoff, 'knownAtCutoff')
    const exists = this.db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='paper_futures_funding_sightings'",
      )
      .get()
    if (exists === undefined) return null
    return this.db
      .prepare(
        `SELECT start_ms AS startMs,end_ms AS endMs,funding_rate AS fundingRate,received_at AS receivedAt,
      server_time AS serverTime,response_sha256 AS sha256
      FROM paper_futures_funding_sightings WHERE product_id=? AND received_at<=?
      ORDER BY start_ms,received_at`,
      )
      .all(productId, knownAtCutoff) as Record<string, unknown>[]
  }

  appendFundingWsObservation(o: FundingWsObservation): void {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    if (!/^PF_[A-Z0-9]{2,20}$/.test(o.productId))
      throw new TypeError('Funding observation product is invalid.')
    this.db
      .prepare(
        `INSERT INTO paper_futures_funding_ws_observations VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        o.productId,
        time(o.receivedAt, 'receivedAt'),
        time(o.eventTime, 'eventTime'),
        time(o.connectedAt, 'connectedAt'),
        o.firstAfterConnect ? 1 : 0,
        o.fundingRate,
        o.relativeFundingRate,
        o.fundingRatePrediction,
        o.relativeFundingRatePrediction,
        time(o.nextFundingRateTime, 'nextFundingRateTime'),
      )
  }

  appendFundingWsMark(m: FundingWsMark): void {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    this.db
      .prepare(`INSERT INTO paper_futures_funding_ws_marks VALUES(?,?,?,?)`)
      .run(
        m.productId,
        time(m.at, 'at'),
        time(m.connectedAt, 'connectedAt'),
        m.kind,
      )
  }

  /**
   * Causal WS rate of the hourly period that ends at `periodEndMs`: the last
   * `funding_rate` observed with `received_at < periodEndMs`. Nothing received
   * at or after the close is read, so the answer is the same at any later
   * time T. It exists only when the socket is proven up at the close: the
   * latest mark before the close is an `alive` one, at most
   * FUNDING_WS_COVERAGE_MAX_SILENCE_MS old, of the same connection as the
   * observation (the first ticker of a connection is always an observation),
   * and the observation names this very close in `next_funding_rate_time`.
   * Predictions are never read. Otherwise the result says why there is none.
   */
  fundingWsRate(productId: string, periodEndMs: number): FundingWsRateResult {
    time(periodEndMs, 'periodEndMs')
    if (periodEndMs % FUNDING_PERIOD_MS !== 0)
      throw new RangeError('Funding period end must be an hour boundary.')
    const exists = this.db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='paper_futures_funding_ws_marks'",
      )
      .get()
    if (exists === undefined)
      return { status: 'unavailable', reason: 'no_table' }
    const mark = this.db
      .prepare(
        `SELECT at,connected_at AS connectedAt,kind FROM paper_futures_funding_ws_marks
      WHERE product_id=? AND at<? ORDER BY at DESC,rowid DESC LIMIT 1`,
      )
      .get(productId, periodEndMs) as
      { at: number; connectedAt: number; kind: string } | undefined
    if (
      mark === undefined ||
      mark.kind !== 'alive' ||
      periodEndMs - mark.at > FUNDING_WS_COVERAGE_MAX_SILENCE_MS
    )
      return { status: 'unavailable', reason: 'no_coverage' }
    const obs = this.db
      .prepare(
        `SELECT received_at AS receivedAt,connected_at AS connectedAt,funding_rate AS fundingRate,
      relative_funding_rate AS relativeFundingRate,next_funding_rate_time AS nextFundingRateTime
      FROM paper_futures_funding_ws_observations
      WHERE product_id=? AND received_at<? ORDER BY received_at DESC,rowid DESC LIMIT 1`,
      )
      .get(productId, periodEndMs) as
      | {
          receivedAt: number
          connectedAt: number
          fundingRate: string
          relativeFundingRate: string
          nextFundingRateTime: number
        }
      | undefined
    if (obs === undefined)
      return { status: 'unavailable', reason: 'no_observation' }
    if (obs.connectedAt !== mark.connectedAt)
      return { status: 'unavailable', reason: 'connection_mismatch' }
    if (obs.nextFundingRateTime !== periodEndMs)
      return { status: 'unavailable', reason: 'period_mismatch' }
    return {
      status: 'ok',
      fundingRate: obs.fundingRate,
      relativeFundingRate: obs.relativeFundingRate,
      observedAt: obs.receivedAt,
      connectedAt: obs.connectedAt,
    }
  }

  /**
   * WS rate against the latest REST sighting of every period known at
   * `knownAtCutoff`. Exact numeric equality; every disagreement is counted and
   * listed, none is resolved or averaged. `null` when sightings do not exist.
   */
  compareFundingWsWithSightings(
    productId: string,
    knownAtCutoff: number,
  ): FundingWsComparison | null {
    const sightings = this.fundingSightings(productId, knownAtCutoff)
    if (sightings === null) return null
    const latest = new Map<number, { endMs: number; rate: string }>()
    for (const row of sightings)
      latest.set(row.startMs as number, {
        endMs: row.endMs as number,
        rate: String(row.fundingRate),
      })
    let matched = 0
    let onlyRest = 0
    const mismatches: { startMs: number; ws: string; rest: string }[] = []
    for (const [startMs, sighting] of latest) {
      const ws = this.fundingWsRate(productId, sighting.endMs)
      if (ws.status !== 'ok') onlyRest += 1
      else if (Number(ws.fundingRate) === Number(sighting.rate)) matched += 1
      else mismatches.push({ startMs, ws: ws.fundingRate, rest: sighting.rate })
    }
    const ends = this.db
      .prepare(
        `SELECT DISTINCT next_funding_rate_time AS endMs FROM paper_futures_funding_ws_observations
      WHERE product_id=? AND received_at<=? AND next_funding_rate_time<=? AND next_funding_rate_time>0`,
      )
      .all(productId, knownAtCutoff, knownAtCutoff) as { endMs: number }[]
    const restEnds = new Set([...latest.values()].map((s) => s.endMs))
    let onlyWs = 0
    for (const { endMs } of ends)
      if (
        endMs % FUNDING_PERIOD_MS === 0 &&
        !restEnds.has(endMs) &&
        this.fundingWsRate(productId, endMs).status === 'ok'
      )
        onlyWs += 1
    return {
      compared: matched + mismatches.length,
      matched,
      mismatched: mismatches.length,
      onlyWs,
      onlyRest,
      mismatches,
    }
  }

  /** UTC day (number) per product whose full funding body is already stored; avoids a query per response. */
  private readonly fundingFullDay = new Map<string, number>()

  private fundingFullBodyOfDay(productId: string, receivedAt: number): boolean {
    const day = Math.floor(receivedAt / 86_400_000)
    if (this.fundingFullDay.get(productId) === day) return true
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM paper_futures_funding_responses r
         JOIN paper_futures_funding_periods p ON p.response_sha256=r.sha256
         WHERE p.product_id=? AND r.received_at>=? AND r.received_at<?
           AND substr(r.raw_response,1,?)<>? LIMIT 1`,
      )
      .get(
        productId,
        day * 86_400_000,
        (day + 1) * 86_400_000,
        FUNDING_SLIM_MARK.length,
        FUNDING_SLIM_MARK,
      )
    if (row === undefined) return false
    this.fundingFullDay.set(productId, day)
    return true
  }

  private writeFundingResponse(
    response: HistoricalFundingResponse,
    records: HistoricalFundingResponse['records'],
    productId: string,
    storedBody?: string,
  ): void {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    const raw = response.rawResponse
    if (Buffer.byteLength(raw, 'utf8') > 2 * 1024 * 1024)
      throw new RangeError('Historical funding response exceeds 2 MiB.')
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex')
    if (hash !== response.sha256)
      throw new Error('Funding response hash mismatch.')
    const prior = this.db
      .prepare(
        'SELECT raw_response FROM paper_futures_funding_responses WHERE sha256=?',
      )
      .get(hash) as { raw_response: string } | undefined
    if (
      prior &&
      prior.raw_response !== raw &&
      !isFundingSlimBody(prior.raw_response)
    )
      throw new Error('Funding response hash identity conflict.')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO paper_futures_funding_responses VALUES(?,?,?,?)',
        )
        .run(
          hash,
          time(response.receivedAtMs, 'receivedAtMs'),
          response.serverTime,
          storedBody ?? raw,
        )
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO paper_futures_funding_periods(response_sha256,start_ms,end_ms,funding_rate,known_at,unit,product_id) VALUES(?,?,?,?,?,?,?)',
      )
      for (const record of records) {
        if (
          record.sha256 !== hash ||
          record.knownAtMs !== response.receivedAtMs ||
          !/^USD\/[A-Z0-9]+\/hour$/.test(record.unit)
        )
          throw new Error(
            'Funding period provenance does not match its response.',
          )
        insert.run(
          hash,
          time(record.startMs, 'funding start'),
          time(record.endMs, 'funding end'),
          record.fundingRate,
          time(record.knownAtMs, 'funding knownAt'),
          record.unit,
          productId,
        )
      }
      this.db.exec('COMMIT')
      if (
        storedBody === undefined &&
        this.savings.fundingBodyNone !== true &&
        this.savings.fundingBodyDaily
      )
        this.fundingFullDay.set(
          productId,
          Math.floor(response.receivedAtMs / 86_400_000),
        )
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Stores one official charts response and its settled closed candles.
   * A bucket whose values change later is kept as another revision; readers
   * use the first revision known by their cutoff.
   */
  appendOfficialCandles(response: OfficialCandleResponse): {
    inserted: number
  } {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    const raw = response.rawResponse
    if (sha256(raw) !== response.sha256)
      throw new Error('Official candle response hash mismatch.')
    const receivedAt = time(response.receivedAtMs, 'official receivedAt')
    const productId = product(response.productId)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.prepared(
        'INSERT OR IGNORE INTO paper_futures_official_candle_responses VALUES(?,?,?,?,?,?,?)',
      ).run(
        productId,
        response.sha256,
        time(response.intervalMs, 'official interval'),
        time(response.fromMs, 'official from'),
        time(response.toMs, 'official to'),
        receivedAt,
        raw,
      )
      const insert = this.prepared(
        'INSERT OR IGNORE INTO paper_futures_official_candles VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      )
      let inserted = 0
      for (const candle of response.candles) {
        if (candle.intervalMs !== response.intervalMs)
          throw new Error(
            'Official candle interval does not match its response.',
          )
        const values = {
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
          volumeBtc: candle.volumeBtc,
        }
        const result = insert.run(
          productId,
          candle.intervalMs,
          time(candle.bucketStart, 'official bucket'),
          digest(values),
          receivedAt,
          values.open,
          values.high,
          values.low,
          values.close,
          values.volumeBtc,
          response.sha256,
        )
        inserted += Number(result.changes)
      }
      this.db.exec('COMMIT')
      return { inserted }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Stores an analytics response only when it adds knowledge: a bucket not
   * stored yet, or a stored bucket whose values changed (kept as another
   * revision). A re-fetch of known history writes nothing.
   */
  appendAnalytics(response: AnalyticsResponse): { inserted: number } {
    if (this.readOnly)
      throw new Error('Cannot append to a read-only market store.')
    const raw = response.rawResponse
    if (sha256(raw) !== response.sha256)
      throw new Error('Analytics response hash mismatch.')
    const productId = product(response.productId)
    const receivedAt = time(response.receivedAtMs, 'analytics receivedAt')
    const intervalMs = time(response.intervalMs, 'analytics interval')
    if (!/^[a-z-]{1,40}$/.test(response.metric))
      throw new TypeError('Analytics metric is invalid.')
    const known = this.prepared(
      `SELECT 1 FROM paper_futures_analytics_points
       WHERE product_id=? AND metric=? AND interval_ms=? AND bucket_start=? AND revision_hash=?`,
    )
    const fresh = response.points.flatMap((point) => {
      const valuesJson = canonicalJson(point.values)
      const revision = sha256(valuesJson)
      const bucket = time(point.bucketStart, 'analytics bucket')
      return known.get(productId, response.metric, intervalMs, bucket, revision)
        ? []
        : [{ bucket, revision, valuesJson }]
    })
    if (fresh.length === 0) return { inserted: 0 }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.prepared(
        'INSERT OR IGNORE INTO paper_futures_analytics_responses VALUES(?,?,?,?,?,?,?)',
      ).run(
        productId,
        response.sha256,
        response.metric,
        intervalMs,
        time(response.fromMs, 'analytics from'),
        receivedAt,
        // Switch FUTURES_ANALYTICS_RAW_SLIM: nothing reads this body (the points hold the values); the
        // row stays because the points' foreign key points at it, and keeps the body's hash and size.
        this.savings.analyticsRawSlim
          ? JSON.stringify({
              balancitaSlim: true,
              sha256: response.sha256,
              bytes: Buffer.byteLength(raw, 'utf8'),
            })
          : raw,
      )
      const insert = this.prepared(
        'INSERT OR IGNORE INTO paper_futures_analytics_points VALUES(?,?,?,?,?,?,?,?)',
      )
      let inserted = 0
      for (const point of fresh)
        inserted += Number(
          insert.run(
            productId,
            response.metric,
            intervalMs,
            point.bucket,
            point.revision,
            receivedAt,
            point.valuesJson,
            response.sha256,
          ).changes,
        )
      this.db.exec('COMMIT')
      return { inserted }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Newest stored analytics bucket of a series, or undefined. */
  latestAnalyticsBucket(
    productId: string,
    metric: string,
    intervalMs: number,
  ): number | undefined {
    if (this.schemaVersion() < 6) return undefined
    const row = this.prepared(
      `SELECT MAX(bucket_start) AS bucket FROM paper_futures_analytics_points
       WHERE product_id=? AND metric=? AND interval_ms=?`,
    ).get(
      product(productId),
      metric,
      time(intervalMs, 'analytics interval'),
    ) as {
      bucket: number | null
    }
    return row.bucket ?? undefined
  }

  /**
   * Latest-known values per bucket of one series with `bucket_start >= fromMs`,
   * ascending, newest `limit` kept. Empty on a store without analytics.
   */
  analyticsSince(
    productId: string,
    metric: string,
    intervalMs: number,
    fromMs: number,
    limit: number,
  ): Array<{ bucketStart: number; values: Record<string, string> }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000)
      throw new RangeError('Analytics limit must be between 1 and 5000.')
    if (this.schemaVersion() < 6) return []
    const rows = this.prepared(
      `WITH ranked AS (
         SELECT bucket_start, values_json, ROW_NUMBER() OVER (
           PARTITION BY bucket_start ORDER BY known_at DESC, rowid DESC
         ) AS revision_rank
         FROM paper_futures_analytics_points
         WHERE product_id=? AND metric=? AND interval_ms=? AND bucket_start>=?
       )
       SELECT * FROM (
         SELECT bucket_start, values_json FROM ranked WHERE revision_rank=1
         ORDER BY bucket_start DESC LIMIT ?
       ) ORDER BY bucket_start`,
    ).all(
      product(productId),
      metric,
      time(intervalMs, 'analytics interval'),
      time(fromMs, 'analytics from'),
      limit,
    ) as Array<{ bucket_start: number; values_json: string }>
    return rows.map((row) => ({
      bucketStart: Number(row.bucket_start),
      values: JSON.parse(row.values_json) as Record<string, string>,
    }))
  }

  latestOfficialBucket(
    productId: string,
    intervalMs: number,
  ): number | undefined {
    if (!this.hasOfficialCandles()) return undefined
    const row = this.prepared(
      'SELECT MAX(bucket_start) AS bucket FROM paper_futures_official_candles WHERE product_id=? AND interval_ms=?',
    ).get(product(productId), time(intervalMs, 'official interval')) as {
      bucket: number | null
    }
    return row.bucket ?? undefined
  }

  /** Distinct stored buckets with `fromBucket <= bucket_start <= toBucket` (any revision). */
  countOfficialBuckets(
    productId: string,
    intervalMs: number,
    fromBucket: number,
    toBucket: number,
  ): number {
    if (!this.hasOfficialCandles()) return 0
    const row = this.prepared(
      'SELECT COUNT(DISTINCT bucket_start) AS n FROM paper_futures_official_candles WHERE product_id=? AND interval_ms=? AND bucket_start>=? AND bucket_start<=?',
    ).get(
      product(productId),
      time(intervalMs, 'official interval'),
      time(fromBucket, 'official from'),
      time(toBucket, 'official to'),
    ) as { n: number }
    return row.n
  }

  /** Latest `limit` official candles of a product known by the cutoff, ascending. */
  officialCandlesAsOf(
    productId: string,
    intervalMs: number,
    knownAtCutoff: number,
    limit: number,
  ): OfficialStoredCandle[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000)
      throw new RangeError('Official candle limit must be between 1 and 5000.')
    if (!this.hasOfficialCandles()) return []
    const rows = this.prepared(
      `WITH known AS (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY bucket_start ORDER BY known_at, rowid
         ) AS revision_rank
         FROM paper_futures_official_candles
         WHERE product_id=? AND interval_ms=? AND known_at<=?
           AND bucket_start>=COALESCE((
             SELECT MIN(bucket_start) FROM (
               SELECT DISTINCT bucket_start FROM paper_futures_official_candles
               WHERE product_id=? AND interval_ms=? AND known_at<=?
               ORDER BY bucket_start DESC LIMIT ?
             )
           ), 0)
       )
       SELECT * FROM (
         SELECT * FROM known WHERE revision_rank=1
         ORDER BY bucket_start DESC LIMIT ?
       ) ORDER BY bucket_start`,
    ).all(
      product(productId),
      time(intervalMs, 'official interval'),
      time(knownAtCutoff, 'knownAtCutoff'),
      product(productId),
      time(intervalMs, 'official interval'),
      time(knownAtCutoff, 'knownAtCutoff'),
      limit,
      limit,
    ) as RecordValue[]
    return rows.map(officialRow)
  }

  /**
   * Latest `limit` official candles of a product whose bucket starts before
   * `beforeBucket` (first-known revision), ascending. Pages the chart back in time.
   */
  officialCandlesBefore(
    productId: string,
    intervalMs: number,
    beforeBucket: number,
    limit: number,
  ): OfficialStoredCandle[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000)
      throw new RangeError('Official candle limit must be between 1 and 5000.')
    if (!this.hasOfficialCandles()) return []
    const rows = this.prepared(
      `WITH known AS (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY bucket_start ORDER BY known_at, rowid
         ) AS revision_rank
         FROM paper_futures_official_candles
         WHERE product_id=? AND interval_ms=? AND bucket_start<?
           AND bucket_start>=COALESCE((
             SELECT MIN(bucket_start) FROM (
               SELECT DISTINCT bucket_start FROM paper_futures_official_candles
               WHERE product_id=? AND interval_ms=? AND bucket_start<?
               ORDER BY bucket_start DESC LIMIT ?
             )
           ), 0)
       )
       SELECT * FROM (
         SELECT * FROM known WHERE revision_rank=1
         ORDER BY bucket_start DESC LIMIT ?
       ) ORDER BY bucket_start`,
    ).all(
      product(productId),
      time(intervalMs, 'official interval'),
      time(beforeBucket, 'official before'),
      product(productId),
      time(intervalMs, 'official interval'),
      time(beforeBucket, 'official before'),
      limit,
      limit,
    ) as RecordValue[]
    return rows.map(officialRow)
  }

  /** Highest official-candle rowid over all products (0 when none or on an old store). */
  maxOfficialRowid(): number {
    if (!this.hasOfficialCandles()) return 0
    const row = this.prepared(
      'SELECT MAX(rowid) AS id FROM paper_futures_official_candles',
    ).get() as { id: number | null }
    return Number(row.id ?? 0)
  }

  /**
   * First-known official candles of one product and interval appended after a
   * rowid cursor (global across products), ascending. A later changed revision
   * of a known bucket is skipped, like `officialCandlesAsOf`. Bounded by rowid
   * and the primary key.
   */
  officialCandlesAfter(
    productId: string,
    rowid: number,
    intervalMs: number,
    limit = 500,
  ): Array<{ rowid: number; candle: OfficialStoredCandle }> {
    time(rowid, 'rowid')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000)
      throw new RangeError('Official candle limit must be between 1 and 5000.')
    if (!this.hasOfficialCandles()) return []
    const rows = this.prepared(
      `SELECT o.rowid AS id, o.* FROM paper_futures_official_candles AS o
       WHERE o.rowid>? AND o.product_id=? AND o.interval_ms=?
         AND NOT EXISTS (
           SELECT 1 FROM paper_futures_official_candles AS earlier
           WHERE earlier.product_id=o.product_id
             AND earlier.interval_ms=o.interval_ms
             AND earlier.bucket_start=o.bucket_start
             AND earlier.rowid<o.rowid
         )
       ORDER BY o.rowid LIMIT ?`,
    ).all(
      rowid,
      product(productId),
      time(intervalMs, 'official interval'),
      limit,
    ) as RecordValue[]
    return rows.map((row) => ({
      rowid: Number(row.id),
      candle: officialRow(row),
    }))
  }

  /**
   * Quality check of the observed capture against official candles: close
   * and volume of the final closed observed revision. Open/high/low follow
   * different conventions (Kraken opens at the previous close) and are not
   * compared. Observed candles exist for PF_XBTUSD only (WebSocket capture).
   */
  officialCandleQuality(
    productId: string,
    intervalMs: number,
    sinceBucketStart = 0,
  ): OfficialCandleQuality {
    if (product(productId) !== FUTURES_PRODUCT)
      throw new RangeError(
        `Observed candles exist for ${FUTURES_PRODUCT} only.`,
      )
    const report: OfficialCandleQuality = {
      intervalMs,
      sinceBucketStart,
      compared: 0,
      matched: 0,
      closeMismatches: [],
      volumeMismatches: [],
      observedMissing: [],
      officialRevisionConflicts: [],
    }
    if (!this.hasOfficialCandles()) return report
    const rows = this.db
      .prepare(
        `WITH official AS (
           SELECT bucket_start, close_price, volume_btc,
             COUNT(*) OVER (PARTITION BY bucket_start) AS revisions,
             ROW_NUMBER() OVER (
               PARTITION BY bucket_start ORDER BY known_at, rowid
             ) AS revision_rank
           FROM paper_futures_official_candles
           WHERE product_id=? AND interval_ms=? AND bucket_start>=?
         ), observed AS (
           SELECT bucket_start, close_price, volume_btc,
             ROW_NUMBER() OVER (
               PARTITION BY candle_id ORDER BY revision DESC
             ) AS revision_rank
           FROM paper_futures_candle_revisions
           WHERE interval_ms=? AND bucket_start>=? AND is_closed=1
         )
         SELECT o.bucket_start, o.close_price AS official_close,
           o.volume_btc AS official_volume, o.revisions,
           b.close_price AS observed_close, b.volume_btc AS observed_volume
         FROM official AS o
         LEFT JOIN observed AS b
           ON b.bucket_start=o.bucket_start AND b.revision_rank=1
         WHERE o.revision_rank=1
         ORDER BY o.bucket_start`,
      )
      .all(
        productId,
        intervalMs,
        sinceBucketStart,
        intervalMs,
        sinceBucketStart,
      ) as RecordValue[]
    for (const row of rows) {
      const bucket = Number(row.bucket_start)
      if (Number(row.revisions) > 1)
        report.officialRevisionConflicts.push(bucket)
      if (row.observed_close === null) {
        report.observedMissing.push(bucket)
        continue
      }
      report.compared += 1
      const closeSame = sameDecimal(
        String(row.observed_close),
        String(row.official_close),
      )
      const volumeSame = sameDecimal(
        String(row.observed_volume),
        String(row.official_volume),
      )
      if (!closeSame) report.closeMismatches.push(bucket)
      if (!volumeSame) report.volumeMismatches.push(bucket)
      if (closeSame && volumeSame) report.matched += 1
    }
    return report
  }

  fundingRecordsAsOf(knownAtCutoff: number): Record<string, unknown>[] {
    time(knownAtCutoff, 'knownAtCutoff')
    try {
      return this.db
        .prepare(
          `SELECT p.start_ms AS startMs,p.end_ms AS endMs,p.funding_rate AS fundingRate,
      p.known_at AS knownAtMs,p.unit,r.server_time AS serverTime,r.sha256
      FROM paper_futures_funding_periods p JOIN paper_futures_funding_responses r ON r.sha256=p.response_sha256
      WHERE p.product_id='PF_XBTUSD' AND p.known_at<=? ORDER BY p.start_ms,p.known_at,r.sha256`,
        )
        .all(knownAtCutoff) as Record<string, unknown>[]
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('no such table') ||
          error.message.includes('no such column'))
      )
        return []
      throw error
    }
  }

  fundingSourceEvidence(): Record<string, unknown>[] {
    return this.fundingRecordsAsOf(Number.MAX_SAFE_INTEGER).map((record) => ({
      startMs: record.startMs,
      endMs: record.endMs,
      fundingRate: record.fundingRate,
      knownAtMs: record.knownAtMs,
      unit: record.unit,
      serverTime: record.serverTime,
      sha256: record.sha256,
    }))
  }

  fundingResponse(sha256: string): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        'SELECT sha256,received_at AS receivedAt,server_time AS serverTime,raw_response AS rawResponse FROM paper_futures_funding_responses WHERE sha256=?',
      )
      .get(sha256) as Record<string, unknown> | undefined
  }

  fundingForInterval(
    at: number,
    knownAtCutoff: number,
  ): Record<string, unknown>[] {
    time(at, 'funding decision time')
    time(knownAtCutoff, 'funding known cutoff')
    try {
      return this.db
        .prepare(
          `SELECT p.start_ms AS startMs,p.end_ms AS endMs,p.funding_rate AS fundingRate,
        p.known_at AS knownAtMs,p.unit,r.server_time AS serverTime,r.sha256
        FROM paper_futures_funding_periods p JOIN paper_futures_funding_responses r ON r.sha256=p.response_sha256
        WHERE p.product_id='PF_XBTUSD' AND p.start_ms<=? AND p.end_ms>? AND p.known_at<=? ORDER BY p.known_at,r.sha256`,
        )
        .all(at, at, knownAtCutoff) as Record<string, unknown>[]
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('no such table') ||
          error.message.includes('no such column'))
      )
        return []
      throw error
    }
  }

  schemaVersion(): number {
    const row = this.db
      .prepare(
        'SELECT MAX(version) AS version FROM paper_futures_market_migrations',
      )
      .get() as { version: number | null }
    return row.version ?? 0
  }

  saveInstrument(spec: unknown, rawCatalog: unknown): void {
    const instrument = asRecord(spec)
    const metadataHash = String(instrument.metadataHash ?? '')
    if (!/^[a-f0-9]{64}$/.test(metadataHash))
      throw new TypeError('Instrument metadata hash is invalid.')
    const retrievedAt = time(instrument.retrievedAt, 'retrievedAt')
    const rawJson =
      typeof rawCatalog === 'string' ? rawCatalog : JSON.stringify(rawCatalog)
    if (
      typeof rawJson !== 'string' ||
      Buffer.byteLength(rawJson, 'utf8') > 5_000_000
    )
      throw new RangeError(
        'Instrument catalog exceeds the 5 MB evidence bound.',
      )
    this.db
      .prepare(
        `INSERT OR IGNORE INTO paper_futures_instrument_versions
      (metadata_hash,instrument_id,retrieved_at,payload_json,raw_json) VALUES(?,?,?,?,?)`,
      )
      .run(
        metadataHash,
        String(instrument.instrumentId),
        retrievedAt,
        canonicalJson(spec),
        rawJson,
      )
  }

  saveQualityPolicy(policy: unknown, recordedAt: number): void {
    const value = asRecord(policy)
    const version = String(value.version ?? '')
    if (!/^[a-z0-9.-]{1,80}$/.test(version))
      throw new TypeError('Market quality policy version is invalid.')
    const payloadJson = canonicalJson(policy)
    const existing = this.db
      .prepare(
        'SELECT payload_json FROM paper_futures_market_quality_policies WHERE policy_version=?',
      )
      .get(version) as { payload_json: string } | undefined
    if (existing && existing.payload_json !== payloadJson)
      throw new Error('Market quality policy version payload conflict.')
    this.db
      .prepare(
        `INSERT OR IGNORE INTO paper_futures_market_quality_policies
        (policy_version,recorded_at,payload_json) VALUES(?,?,?)`,
      )
      .run(version, time(recordedAt, 'recordedAt'), payloadJson)
  }

  qualityPolicies(): unknown[] {
    return this.db
      .prepare(
        `SELECT policy_version AS version,recorded_at AS recordedAt,payload_json AS payloadJson
        FROM paper_futures_market_quality_policies ORDER BY policy_version`,
      )
      .all() as unknown[]
  }

  instrumentVersions(): unknown[] {
    return this.db
      .prepare(
        `SELECT metadata_hash,instrument_id,retrieved_at,payload_json,raw_json
         FROM paper_futures_instrument_versions ORDER BY retrieved_at,metadata_hash`,
      )
      .all() as unknown[]
  }

  frozenSnapshot(): Record<string, unknown> {
    const events = this.eventsAsOf(Number.MAX_SAFE_INTEGER)
    const candles = this.candleRevisions()
    const gaps = this.gapsAsOf(Number.MAX_SAFE_INTEGER)
    const funding = this.fundingSourceEvidence()
    return {
      schema_version:
        funding.length === 0
          ? 'futures-market-source-snapshot.v1'
          : 'futures-market-source-snapshot.v2',
      instruments: this.instrumentVersions(),
      quality_policies: this.qualityPolicies(),
      events,
      candles,
      gaps,
      ...(funding.length === 0 ? {} : { funding_observations: funding }),
    }
  }

  append(value: unknown): 'inserted' | 'duplicate' {
    const event = asRecord(value)
    const feed = event.type
    if (feed !== 'trade' && feed !== 'book' && feed !== 'ticker')
      throw new TypeError('Unknown futures market feed.')
    const product = event.productId
    // Trades and books are captured for the BTC and ETH perpetuals only; REST-polled
    // tickers cover every pinned product.
    if (
      !(typeof product === 'string' && TRADE_BOOK_PRODUCTS.has(product)) &&
      !(
        feed === 'ticker' &&
        typeof product === 'string' &&
        /^PF_[A-Z0-9]{2,20}$/.test(product)
      )
    )
      throw new TypeError('Unexpected futures product.')
    const epoch = time(event.epoch, 'epoch')
    const seq = time(event.seq, 'seq')
    const eventTime = time(event.eventTime, 'eventTime')
    const receivedAt = time(event.receivedAt, 'receivedAt')
    const persistedAt = time(event.persistedAt, 'persistedAt')
    const uid = feed === 'trade' ? String(event.uid ?? '') : null
    if (feed === 'trade' && (!uid || uid.length > 128))
      throw new TypeError('Trade UID is required.')
    const normalizedEvent = Object.fromEntries(
      Object.entries(event).filter(([, value]) => value !== undefined),
    )
    delete normalizedEvent.receivedSequence
    const content =
      feed === 'trade'
        ? {
            uid,
            eventTime,
            side: event.side,
            tradeType: event.tradeType,
            quantityBtc: event.quantityBtc,
            priceUsd: event.priceUsd,
          }
        : normalizedEvent
    // Non-trade content is the normalized event itself: canonicalise it once
    // and reuse the text for both the hash and the stored JSON.
    let normalizedJson: string | undefined
    let contentHash: string
    if (feed === 'trade') contentHash = sha256(canonicalJson(content))
    else {
      normalizedJson = canonicalJson(normalizedEvent)
      contentHash = sha256(normalizedJson)
    }
    if (uid !== null) {
      const existing = this.prepared(
        `SELECT content_hash FROM paper_futures_market_events
        WHERE feed=? AND product_id=? AND uid=?`,
      ).get(feed, product, uid) as { content_hash: string } | undefined
      if (existing) {
        if (existing.content_hash !== contentHash)
          throw new Error('Trade UID payload conflict.')
        return 'duplicate'
      }
    }
    const eventId =
      uid === null
        ? `${feed}:${product}:${epoch}:${seq}:${contentHash}`
        : `${feed}:${product}:${uid}`
    const existingEvent = this.prepared(
      'SELECT content_hash FROM paper_futures_market_events WHERE event_id=?',
    ).get(eventId) as { content_hash: string } | undefined
    if (existingEvent) {
      if (existingEvent.content_hash !== contentHash)
        throw new Error('Market event identity payload conflict.')
      return 'duplicate'
    }
    const rawJson =
      typeof event.rawJson === 'string'
        ? event.rawJson
        : canonicalJson(event.raw)
    if (Buffer.byteLength(rawJson, 'utf8') > 256_000)
      throw new RangeError(
        'Raw market evidence exceeds the configured size bound.',
      )
    normalizedJson ??= canonicalJson(normalizedEvent)
    this.prepared('BEGIN IMMEDIATE').run()
    try {
      this.prepared(
        `INSERT INTO paper_futures_market_events
        (event_id,feed,product_id,epoch,seq,event_time,received_at,persisted_at,uid,raw_json,normalized_json,content_hash)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        eventId,
        feed,
        product,
        epoch,
        seq,
        eventTime,
        receivedAt,
        persistedAt,
        uid,
        rawJson,
        normalizedJson,
        contentHash,
      )
      if (feed === 'book' && event.snapshot === true) {
        this.prepared(
          `INSERT INTO paper_futures_book_snapshots
          (event_id,product_id,epoch,seq,event_time,received_at,bids_json,asks_json) VALUES(?,?,?,?,?,?,?,?)`,
        ).run(
          eventId,
          product,
          epoch,
          seq,
          eventTime,
          receivedAt,
          canonicalJson(event.bids),
          canonicalJson(event.asks),
        )
      }
      this.prepared('COMMIT').run()
      return 'inserted'
    } catch (error) {
      this.db.exec('ROLLBACK')
      // Another writer committed the same event between our duplicate check
      // and our insert (two capture processes on one file): it is a duplicate.
      if (
        error instanceof Error &&
        /UNIQUE constraint failed: paper_futures_market_events/.test(
          error.message,
        )
      ) {
        const stored = this.prepared(
          `SELECT content_hash FROM paper_futures_market_events
          WHERE event_id=? OR (feed=? AND product_id=? AND uid=?)`,
        ).get(eventId, feed, product, uid) as
          { content_hash: string } | undefined
        if (stored?.content_hash === contentHash) return 'duplicate'
      }
      throw error
    }
  }

  appendGap(gap: {
    feed: string
    productId: string
    epoch: number
    expectedSeq?: number
    actualSeq: number
    detectedAt: number
    reason: string
    policyVersion: string
  }): void {
    const id = digest(gap)
    this.db
      .prepare(
        `INSERT OR IGNORE INTO paper_futures_data_gaps
      (gap_id,feed,product_id,epoch,expected_seq,actual_seq,detected_at,reason,policy_version)
      VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        gap.feed,
        gap.productId,
        time(gap.epoch, 'epoch'),
        gap.expectedSeq ?? null,
        time(gap.actualSeq, 'actualSeq'),
        time(gap.detectedAt, 'detectedAt'),
        gap.reason,
        gap.policyVersion,
      )
  }

  saveCandleRevision(candle: {
    id: string
    intervalMs: number
    bucketStart: number
    revision: number
    knownAt: number
    closeAt?: number
    isClosed: boolean
    coverage: string
    open: string
    high: string
    low: string
    close: string
    volumeBtc: string
    tradeCount: number
    sourceHash: string
  }): void {
    this.db
      .prepare(
        `INSERT INTO paper_futures_candle_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        candle.id,
        candle.intervalMs,
        candle.bucketStart,
        candle.revision,
        candle.knownAt,
        candle.closeAt ?? null,
        candle.isClosed ? 1 : 0,
        candle.coverage,
        candle.open,
        candle.high,
        candle.low,
        candle.close,
        candle.volumeBtc,
        candle.tradeCount,
        candle.sourceHash,
      )
  }

  /** Next bucket to look at, per candle interval, for `compactCandleRevisions`. */
  private readonly candleCompactCursor = new Map<number, number>()
  private candleIntervals: { at: number; list: number[] } | undefined

  /**
   * Switch FUTURES_CANDLE_REVISIONS_COMPACT. A candle is rewritten on every trade (about 175
   * revisions per 1-minute candle). Once a candle is settled (its bucket ended at least
   * `settleMs` ago) this deletes its intermediate OPEN revisions and keeps the first one, the
   * last one and every closed one. That is everything the readers use: the Terminal follower
   * tails the newest rowids (never a settled candle), `candleHeadById` and the closed-candle
   * queries read the highest or the closed revisions, and the first/last closed revision of a
   * minute (capture_minimal_read) stays. One call looks at 5 buckets of one interval, in a short
   * transaction that lifts the delete trigger and puts it back before commit.
   */
  compactCandleRevisions(policy: { now: number; settleMs: number }): {
    deleted: number
    done: boolean
  } {
    if (this.readOnly)
      throw new Error('Cannot compact a read-only market store.')
    // The list of intervals rarely changes: look it up every 10 minutes, not on every 30 s cycle.
    if (
      this.candleIntervals === undefined ||
      policy.now - this.candleIntervals.at > 600_000
    )
      this.candleIntervals = {
        at: policy.now,
        list: (
          this.db
            .prepare(
              'SELECT DISTINCT interval_ms AS i FROM paper_futures_candle_revisions',
            )
            .all() as Array<{ i: number }>
        ).map((row) => Number(row.i)),
      }
    for (const interval of this.candleIntervals.list) {
      const boundary =
        Math.floor((policy.now - policy.settleMs) / interval) * interval
      let cursor = this.candleCompactCursor.get(interval)
      if (cursor === undefined) {
        const first = this.db
          .prepare(
            'SELECT MIN(bucket_start) AS b FROM paper_futures_candle_revisions WHERE interval_ms=?',
          )
          .get(interval) as { b: number | null }
        cursor = Number(first.b ?? boundary)
      }
      if (cursor >= boundary) {
        this.candleCompactCursor.set(interval, cursor)
        continue
      }
      const to = Math.min(cursor + 5 * interval, boundary)
      const guard = this.db
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='paper_futures_candle_revisions_no_delete'`,
        )
        .get() as { sql: string } | undefined
      let deleted: number
      this.db.exec('BEGIN IMMEDIATE')
      try {
        if (guard)
          this.db.exec('DROP TRIGGER paper_futures_candle_revisions_no_delete')
        deleted = Number(
          this.db
            .prepare(
              `DELETE FROM paper_futures_candle_revisions
               WHERE interval_ms=? AND bucket_start>=? AND bucket_start<? AND is_closed=0
                 AND revision>(SELECT MIN(m.revision) FROM paper_futures_candle_revisions AS m
                               WHERE m.candle_id=paper_futures_candle_revisions.candle_id)
                 AND revision<(SELECT MAX(m.revision) FROM paper_futures_candle_revisions AS m
                               WHERE m.candle_id=paper_futures_candle_revisions.candle_id)`,
            )
            .run(interval, cursor, to).changes,
        )
        if (guard?.sql) this.db.exec(guard.sql)
        this.db.exec('COMMIT')
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // No open transaction.
        }
        throw error
      }
      this.candleCompactCursor.set(interval, to)
      return { deleted, done: false }
    }
    return { deleted: 0, done: true }
  }

  eventsAsOf(receivedCutoff: number): unknown[] {
    time(receivedCutoff, 'receivedCutoff')
    return (
      this.db
        .prepare(
          `SELECT normalized_json,rowid AS received_sequence FROM paper_futures_market_events
      WHERE received_at<=? ORDER BY rowid`,
        )
        .all(receivedCutoff) as StoredRow[]
    ).map(withReceivedSequence)
  }

  latestBookTickerAsOf(
    receivedCutoff: number,
    maximumReceivedSequence?: number,
  ): Record<string, unknown>[] {
    time(receivedCutoff, 'receivedCutoff')
    if (maximumReceivedSequence !== undefined)
      time(maximumReceivedSequence, 'maximumReceivedSequence')
    const latest = (feed: 'book' | 'ticker') =>
      this.db
        .prepare(
          `SELECT normalized_json,rowid AS received_sequence
           FROM paper_futures_market_events
           WHERE received_at<=? AND feed=?
             ${maximumReceivedSequence === undefined ? '' : 'AND rowid<=?'}
           ORDER BY rowid DESC LIMIT 1`,
        )
        .all(
          ...(maximumReceivedSequence === undefined
            ? [receivedCutoff, feed]
            : [receivedCutoff, feed, maximumReceivedSequence]),
        ) as StoredRow[]
    return latest('book')
      .concat(latest('ticker'))
      .map(withReceivedSequence) as Record<string, unknown>[]
  }

  eventsAfter(receivedSequence: number): unknown[] {
    time(receivedSequence, 'receivedSequence')
    return (
      this.db
        .prepare(
          `SELECT normalized_json,rowid AS received_sequence FROM paper_futures_market_events
           WHERE rowid>? ORDER BY rowid`,
        )
        .all(receivedSequence) as StoredRow[]
    ).map(withReceivedSequence)
  }

  eventCountAfter(receivedSequence: number): number {
    time(receivedSequence, 'receivedSequence')
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS count FROM paper_futures_market_events WHERE rowid>?',
      )
      .get(receivedSequence) as { count: number }
    return Number(row.count)
  }

  pendingEventsAfterAsOf(
    receivedSequence: number,
    receivedCutoff: number,
  ): {
    count: number
    firstSequence: number | null
    lastSequence: number | null
  } {
    time(receivedSequence, 'receivedSequence')
    time(receivedCutoff, 'receivedCutoff')
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(rowid) AS first_sequence,
                MAX(rowid) AS last_sequence
         FROM paper_futures_market_events
         WHERE rowid>? AND received_at<=?`,
      )
      .get(receivedSequence, receivedCutoff) as {
      count: number
      first_sequence: number | null
      last_sequence: number | null
    }
    return {
      count: Number(row.count),
      firstSequence:
        row.first_sequence === null ? null : Number(row.first_sequence),
      lastSequence:
        row.last_sequence === null ? null : Number(row.last_sequence),
    }
  }

  pendingSourceProgressAsOf(
    receivedSequence: number,
    receivedCutoff: number,
    sourceWatermark: number,
  ): {
    pendingCount: number
    firstPendingSequence: number | null
    oldestPendingReceivedAt: number | null
    watermarkSequence: number | null
    watermarkReceivedAt: number | null
    sourcePendingLagMs: number | null
    sourcePendingLagUnavailableReason: string | null
    clockDomain: 'source_received_time'
  } {
    time(receivedSequence, 'receivedSequence')
    time(receivedCutoff, 'receivedCutoff')
    time(sourceWatermark, 'sourceWatermark')
    this.db.exec('BEGIN')
    try {
      const pending = this.db
        .prepare(
          `SELECT COUNT(*) AS count, MIN(rowid) AS first_sequence,
                  MIN(received_at) FILTER (WHERE rowid=(
                    SELECT MIN(rowid) FROM paper_futures_market_events
                    WHERE product_id='PF_XBTUSD' AND rowid>? AND rowid<=? AND received_at<=?
                  )) AS first_received_at
           FROM paper_futures_market_events
           WHERE product_id='PF_XBTUSD' AND rowid>? AND rowid<=? AND received_at<=?`,
        )
        .get(
          receivedSequence,
          sourceWatermark,
          receivedCutoff,
          receivedSequence,
          sourceWatermark,
          receivedCutoff,
        ) as {
        count: number
        first_sequence: number | null
        first_received_at: number | null
      }
      const watermark = this.db
        .prepare(
          `SELECT rowid AS sequence, received_at
           FROM paper_futures_market_events
           WHERE product_id='PF_XBTUSD' AND rowid<=? AND received_at<=?
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(sourceWatermark, receivedCutoff) as
        { sequence: number; received_at: number } | undefined
      const pendingCount = Number(pending.count)
      const firstSequence =
        pending.first_sequence === null ? null : Number(pending.first_sequence)
      const firstReceivedAt =
        pending.first_received_at === null
          ? null
          : Number(pending.first_received_at)
      const watermarkSequence = watermark ? Number(watermark.sequence) : null
      const watermarkReceivedAt = watermark
        ? Number(watermark.received_at)
        : null
      let unavailableReason: string | null = null
      let lag: number | null = null
      if (pendingCount === 0) {
        unavailableReason = 'no_pending_source_rows'
      } else if (
        firstSequence === null ||
        firstReceivedAt === null ||
        watermarkSequence === null ||
        watermarkReceivedAt === null ||
        !Number.isSafeInteger(firstReceivedAt) ||
        !Number.isSafeInteger(watermarkReceivedAt)
      ) {
        unavailableReason = 'invalid_source_received_time'
      } else {
        const reversals = this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM (
               SELECT received_at,
                      LAG(received_at) OVER (ORDER BY rowid) AS prior_received_at
               FROM paper_futures_market_events
               WHERE product_id='PF_XBTUSD' AND rowid>=? AND rowid<=?
             ) WHERE prior_received_at IS NOT NULL
               AND received_at<prior_received_at`,
          )
          .get(firstSequence, watermarkSequence) as { count: number }
        if (Number(reversals.count) > 0) {
          unavailableReason = 'non_monotonic_source_received_time'
        } else if (watermarkReceivedAt < firstReceivedAt) {
          unavailableReason = 'non_comparable_source_received_time'
        } else {
          lag = watermarkReceivedAt - firstReceivedAt
        }
      }
      this.db.exec('COMMIT')
      return {
        pendingCount,
        firstPendingSequence: firstSequence,
        oldestPendingReceivedAt: firstReceivedAt,
        watermarkSequence,
        watermarkReceivedAt,
        sourcePendingLagMs: lag,
        sourcePendingLagUnavailableReason: unavailableReason,
        clockDomain: 'source_received_time',
      }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  latestTickerAsOf(
    receivedCutoff: number,
    productId: string = FUTURES_PRODUCT,
  ): Record<string, unknown> | undefined {
    time(receivedCutoff, 'receivedCutoff')
    const row = this.db
      .prepare(
        `SELECT normalized_json, rowid AS received_sequence
         FROM paper_futures_market_events
         WHERE feed='ticker' AND product_id=? AND received_at<=?
         ORDER BY received_at DESC,rowid DESC LIMIT 1`,
      )
      .get(product(productId), receivedCutoff) as StoredRow | undefined
    return row
      ? (withReceivedSequence(row) as Record<string, unknown>)
      : undefined
  }

  /** Highest event rowid, or 0 when empty. Tail cursor for read-only followers. */
  maxEventRowid(): number {
    const row = this.db
      .prepare('SELECT MAX(rowid) AS id FROM paper_futures_market_events')
      .get() as { id: number | null }
    return Number(row.id ?? 0)
  }

  /** Latest receipt time over every feed, or null when no event is stored. */
  latestEventReceivedAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT received_at FROM paper_futures_market_events
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get() as { received_at: number } | undefined
    return row ? Number(row.received_at) : null
  }

  /**
   * Ticker and trade events appended after a rowid cursor, ascending. Book
   * events are skipped on purpose: followers never need their payloads.
   */
  tickerTradeEventsAfter(
    rowid: number,
    limit = 500,
    productId: string = FUTURES_PRODUCT,
  ): Array<{ rowid: number; event: Record<string, unknown> }> {
    time(rowid, 'rowid')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000)
      throw new RangeError('Tail limit must be between 1 and 5000.')
    return (
      this.db
        .prepare(TICKER_TRADE_EVENTS_AFTER_SQL)
        .all(rowid, product(productId), limit) as Array<{
        id: number
        normalized_json: string
      }>
    ).map((row) => ({
      rowid: Number(row.id),
      event: JSON.parse(row.normalized_json) as Record<string, unknown>,
    }))
  }

  /** Highest candle revision rowid, or 0 when empty. */
  maxCandleRevisionRowid(): number {
    const row = this.db
      .prepare('SELECT MAX(rowid) AS id FROM paper_futures_candle_revisions')
      .get() as { id: number | null }
    return Number(row.id ?? 0)
  }

  /** Candle revisions of one interval appended after a rowid cursor, ascending. */
  candleRevisionsAfter(
    rowid: number,
    intervalMs: number,
    limit = 500,
  ): Array<{ rowid: number; revision: Record<string, unknown> }> {
    time(rowid, 'rowid')
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1)
      throw new RangeError('Candle interval must be a positive integer.')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000)
      throw new RangeError('Tail limit must be between 1 and 5000.')
    return (
      this.db
        .prepare(CANDLE_REVISIONS_AFTER_SQL)
        .all(rowid, intervalMs, limit) as Array<Record<string, unknown>>
    ).map((row) => {
      const { id, ...revision } = row
      return { rowid: Number(id), revision }
    })
  }

  /** Newest stored revision (any state) of one interval, or undefined. */
  latestCandleRevision(
    intervalMs: number,
  ): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        `SELECT candle_id,interval_ms,bucket_start,revision,known_at,close_at,
           is_closed,coverage,open_price,high_price,low_price,close_price,
           volume_btc,trade_count
         FROM paper_futures_candle_revisions WHERE interval_ms=?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(intervalMs) as Record<string, unknown> | undefined
  }

  latestInstrumentMetadataHash(): string | null {
    const row = this.db
      .prepare(
        `SELECT metadata_hash FROM paper_futures_instrument_versions
         ORDER BY retrieved_at DESC LIMIT 1`,
      )
      .get() as { metadata_hash: string } | undefined
    return row?.metadata_hash ?? null
  }

  eventCount(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM paper_futures_market_events')
      .get() as { count: number }
    return Number(row.count)
  }

  /** Latest stored revision of one candle (index lookup), for restart restore. */
  candleHeadById(candleId: string): StoredCandleHead | undefined {
    const row = this.prepared(
      `SELECT candle_id,interval_ms,bucket_start,revision,known_at,is_closed,
        open_price,high_price,low_price,close_price,volume_btc,trade_count,source_hash
       FROM paper_futures_candle_revisions WHERE candle_id=?
       ORDER BY revision DESC LIMIT 1`,
    ).get(candleId) as RecordValue | undefined
    return row === undefined ? undefined : candleHead(row)
  }

  /** Latest revisions of candles still open from `sinceBucketStart` on. */
  openCandleHeads(
    intervalMs: number,
    sinceBucketStart: number,
  ): StoredCandleHead[] {
    time(intervalMs, 'intervalMs')
    time(sinceBucketStart, 'sinceBucketStart')
    return (
      this.prepared(
        `SELECT candle_id,interval_ms,bucket_start,revision,known_at,is_closed,
          open_price,high_price,low_price,close_price,volume_btc,trade_count,source_hash
         FROM paper_futures_candle_revisions AS r
         WHERE interval_ms=? AND bucket_start>=? AND is_closed=0
           AND revision=(
             SELECT MAX(m.revision) FROM paper_futures_candle_revisions AS m
             WHERE m.candle_id=r.candle_id)
         ORDER BY bucket_start`,
      ).all(intervalMs, sinceBucketStart) as RecordValue[]
    ).map(candleHead)
  }

  candleRevisions(): unknown[] {
    return this.db
      .prepare(
        `SELECT * FROM paper_futures_candle_revisions
      ORDER BY interval_ms,bucket_start,revision`,
      )
      .all() as unknown[]
  }

  candlesAsOf(knownAtCutoff: number): unknown[] {
    time(knownAtCutoff, 'knownAtCutoff')
    return this.db
      .prepare(
        `SELECT * FROM paper_futures_candle_revisions
         WHERE known_at<=? AND close_at<=? AND is_closed=1
           AND revision=(
             SELECT MAX(latest.revision)
             FROM paper_futures_candle_revisions AS latest
             WHERE latest.candle_id=paper_futures_candle_revisions.candle_id
               AND latest.known_at<=? AND latest.close_at<=? AND latest.is_closed=1
           )
         ORDER BY interval_ms,bucket_start,candle_id`,
      )
      .all(
        knownAtCutoff,
        knownAtCutoff,
        knownAtCutoff,
        knownAtCutoff,
      ) as unknown[]
  }

  /**
   * Most recent closed candles for one interval, latest closed revision per
   * bucket, ascending by bucket start. Bounded and index-ordered.
   */
  closedCandlesTail(intervalMs: number, limit = 500): unknown[] {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1)
      throw new RangeError('Candle interval must be a positive integer.')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new RangeError('Candle tail limit must be between 1 and 500.')
    const rows = this.db
      .prepare(
        `SELECT candle_id,interval_ms,bucket_start,revision,known_at,close_at,
           is_closed,coverage,open_price,high_price,low_price,close_price,
           volume_btc,trade_count,source_hash
         FROM paper_futures_candle_revisions AS c
         WHERE interval_ms=? AND is_closed=1
           AND revision=(
             SELECT MAX(latest.revision)
             FROM paper_futures_candle_revisions AS latest
             WHERE latest.candle_id=c.candle_id AND latest.is_closed=1
           )
         ORDER BY bucket_start DESC
         LIMIT ?`,
      )
      .all(intervalMs, limit) as unknown[]
    return rows.reverse()
  }

  candlesTailAsOf(knownAtCutoff: number, limitPerInterval = 500): unknown[] {
    time(knownAtCutoff, 'knownAtCutoff')
    if (
      !Number.isSafeInteger(limitPerInterval) ||
      limitPerInterval < 1 ||
      limitPerInterval > 500
    )
      throw new RangeError('Candle tail limit must be between 1 and 500.')
    return this.db
      .prepare(
        `WITH eligible AS (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY candle_id ORDER BY revision DESC
           ) AS revision_rank
           FROM paper_futures_candle_revisions
           WHERE known_at<=? AND close_at<=? AND is_closed=1
             AND NOT EXISTS (
               SELECT 1 FROM paper_futures_data_gaps AS gap
               WHERE gap.detected_at < paper_futures_candle_revisions.known_at
                 AND paper_futures_candle_revisions.close_at<=gap.detected_at
             )
         ), ranked AS (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY interval_ms ORDER BY bucket_start DESC,candle_id DESC
           ) AS tail_rank
           FROM eligible WHERE revision_rank=1
         )
         SELECT candle_id,interval_ms,bucket_start,revision,known_at,close_at,
           is_closed,coverage,open_price,high_price,low_price,close_price,
           volume_btc,trade_count,source_hash
         FROM ranked WHERE tail_rank<=?
         ORDER BY interval_ms,bucket_start,candle_id`,
      )
      .all(knownAtCutoff, knownAtCutoff, limitPerInterval) as unknown[]
  }

  bookSnapshotHasKnownGap(event: {
    epoch: number
    seq: number
    eventTime: number
    receivedAt: number
  }): boolean {
    time(event.epoch, 'book epoch')
    time(event.seq, 'book sequence')
    time(event.eventTime, 'book event time')
    time(event.receivedAt, 'book received time')
    const row = this.db
      .prepare(
        `SELECT EXISTS(
           SELECT 1 FROM paper_futures_data_gaps
           WHERE feed='book' AND detected_at<=?
             AND ( ?<=detected_at OR (epoch=? AND actual_seq IS NOT NULL AND ?<actual_seq) )
         ) AS has_gap`,
      )
      .get(event.receivedAt, event.eventTime, event.epoch, event.seq) as {
      has_gap: number
    }
    return Number(row.has_gap) === 1
  }

  gapsAsOf(detectedAtCutoff: number): unknown[] {
    time(detectedAtCutoff, 'detectedAtCutoff')
    return this.db
      .prepare(
        `SELECT * FROM paper_futures_data_gaps WHERE detected_at<=?
         ORDER BY detected_at,rowid`,
      )
      .all(detectedAtCutoff) as unknown[]
  }

  gapStatusAsOf(detectedAtCutoff: number): {
    knownAtMs: number
    gapFree: boolean
  } {
    time(detectedAtCutoff, 'detectedAtCutoff')
    const row = this.db
      .prepare(
        `SELECT EXISTS(
           SELECT 1 FROM paper_futures_data_gaps WHERE detected_at<=?
         ) AS has_gap`,
      )
      .get(detectedAtCutoff) as { has_gap: number }
    return { knownAtMs: detectedAtCutoff, gapFree: Number(row.has_gap) === 0 }
  }

  exportJsonl(): string {
    const rows = this.db
      .prepare(
        `SELECT normalized_json,rowid AS received_sequence FROM paper_futures_market_events
      ORDER BY rowid`,
      )
      .all() as StoredRow[]
    return (
      rows.map((row) => canonicalJson(withReceivedSequence(row))).join('\n') +
      (rows.length ? '\n' : '')
    )
  }
}
