import { record } from '../shared/wire/decode.ts'
import { madridTime } from '../shared/finance/format.ts'
import { tradeIdentity } from '../features/trading-view/domain/terminal-trade-model.ts'
import { decisionView, masterGlyph } from './terminal-decision-view.ts'
import type {
  QwenAuditHorizon,
  QwenTrade,
  QwenTradeVerdict,
} from './useQwenTrades.ts'

/**
 * The lifecycle strip of the chart bar: the steps a new entry goes through
 * (no open operation) or the exit rules of the open one, each with the data of
 * its last evaluation. Everything is read from what the Terminal already has
 * (Qwen's decisions and the open trade); a missing value is said, never filled.
 */

export type StepTone = 'ok' | 'no' | 'warn' | 'info' | 'na'

export type StepIcon =
  | 'eye'
  | 'master'
  | 'gate'
  | 'news'
  | 'enter'
  | 'flip'
  | 'clock12'
  | 'clock24'
  | 'cap'
  | 'maker'
  | 'rebound'
  | 'alert'
  | 'audit'

/** Who judged a look: the price 30 minutes later, or the auditor at 12, 24 or 36 hours (the longest one available wins). */
export type CheckSource =
  '30min' | 'auditor_12h' | 'auditor_24h' | 'auditor_36h'

/**
 * How one look turned out: right, wrong, still too recent, or nothing to judge.
 * Until the auditor resolves it, the price 30 minutes later; then the auditor's
 * verdict of the whole operation (`none` when its rule is fixed, not judged).
 */
export interface StepCheck {
  state: 'right' | 'wrong' | 'pending' | 'none'
  /** The instant of the look. */
  atMs: number
  /** What the price did in the 30 minutes after the look, in basis points; null while unknown or when the auditor judged. */
  moveBp: number | null
  source: CheckSource
  /** The auditor's short text of the verdict («si entraba: +23 pb»); null for the 30 minute judge. */
  text: string | null
}

/** One side of an operation's judgment (its entry or its exit). */
export interface TradeMark {
  /** `pending`: the auditor saw it but has no verdict yet; `none`: no judgment (not seen, or a fixed rule). */
  state: 'right' | 'wrong' | 'pending' | 'none'
  /** The auditor's short text («si entraba: +23 pb»), or what is missing. */
  text: string
  /** True while only the 12 h or 24 h verdict exists (the 36 h one is the definitive). */
  provisional: boolean
}

/** One operation judged by the auditor: how its entry, its exit and the looks it held turned out. */
export interface TradeJudgment {
  tradeNo: number
  /** The operation's identity in the Terminal (`tradeIdentity`), to select it. */
  id: string
  side: 'LONG' | 'SHORT'
  entryMs: number
  exitMs: number | null
  open: boolean
  /** Closed: the final net. Open: what closing now would net. */
  netUsd: number | null
  entrada: TradeMark
  salida: TradeMark
  mantener: { aciertos: number; total: number }
}

export interface LifecycleStep {
  id: string
  icon: StepIcon
  label: string
  tone: StepTone
  /** The state word of the pill when the tone's own word does not fit. */
  word?: string
  /** One short line: what this step said at its last evaluation. */
  headline: string
  /** The numbers behind it, label / value pairs. */
  rows: readonly { label: string; value: string }[]
  /** A bar 0..1 with an optional mark (the threshold) when the step is a quantity. */
  meter: { value: number; mark: number | null; caption: string } | null
  /** Tone of the same step at the last evaluations, oldest first. */
  history: readonly StepTone[]
  /** The step's rule in plain words. */
  rule: string
  /** The last looks judged against the price 30 minutes later (same order as `history`); null when the step is a fixed rule. */
  checks: readonly StepCheck[] | null
  /** Only the auditor step: the last judged operations, oldest first (empty when there are none). */
  judgments?: readonly TradeJudgment[] | null
  /** Only the auditor step: the last looks without an operation (NO_ENTRAR_*) that carry an auditor verdict, oldest first. */
  flatJudgments?: readonly StepCheck[]
}

export interface LifecycleView {
  phase: 'entry' | 'exit'
  steps: readonly LifecycleStep[]
  /** Instant of the evaluation the strip shows. */
  evaluatedMs: number
}

const HISTORY = 8
const HOUR_MS = 3_600_000
const EXHAUST_H = 24
const CAP_H = 36
const NEWS_H = 12
/** A look is judged against the price this long after it (two candles of 15 min). */
const CHECK_MS = 30 * 60_000
/** What a round trip costs (taker both ways, 0,05 % each), in basis points: a move smaller than this pays nothing. */
const COST_BP = 10

export { madridTime }

function hours(ms: number): string {
  return `${(ms / HOUR_MS).toFixed(1).replace('.', ',')} h`
}

const comma = (value: number): string => value.toFixed(2).replace('.', ',')

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

type Read = {
  master: number | null
  score: number | null
  gate: boolean | null
  gateP: number | null
  gateSide: number | null
  news: boolean | null
  newsStatus: string | null
  motivo: string | null
  skipped: boolean
}

function read(analysis: Record<string, unknown>): Read {
  const formula = record(analysis.formula)
  const independent = record(formula.portero_autonomo)
  const priority = record(record(formula.noticias).priority)
  return {
    master: num(formula.maestro),
    score: num(formula.puntaje),
    gate: typeof formula.portero_si === 'boolean' ? formula.portero_si : null,
    gateP: num(formula.portero_p),
    gateSide: num(independent.side),
    news: typeof formula.noticias_si === 'boolean' ? formula.noticias_si : null,
    newsStatus: typeof priority.status === 'string' ? priority.status : null,
    motivo: typeof formula.motivo === 'string' ? formula.motivo : null,
    skipped: analysis.qwen_skipped === true,
  }
}

/**
 * The two maestro entry rules inside the «Entrada» step (no new panel): which are on, and how far ETH is from the 10 % rise
 * that stops the sales. Nothing when the looks carry no `reglas` (rules off, or older looks).
 */
function masterRulesRows(
  analysis: Record<string, unknown>,
): Array<{ label: string; value: string }> {
  const rules = record(record(analysis.formula).reglas)
  const rows: Array<{ label: string; value: string }> = []
  if (rules.no_vender_subida_30d === true) {
    const rise = num(rules.subida_30d_pct)
    const limit = num(rules.umbral_pct) ?? 10
    rows.push({
      label: '▲ No vender en subida',
      value:
        rise === null
          ? 'prendida · sin 30 días de datos'
          : `${rise >= limit ? 'bloquea ventas' : 'permite'} · ETH ${rise > 0 ? '+' : ''}${comma(rise)} % en 30 d (tope ${limit} %)`,
    })
  }
  if (rules.sumar_lugares_60min === true)
    rows.push({
      label: '＋ Sumar lugares',
      value: `prendida · 2.º y 3.º a ${num(rules.separacion_min) ?? 60} min del anterior`,
    })
  if (rules.media_apuesta_neutro === true) {
    const trend = typeof rules.tendencia === 'string' ? rules.tendencia : null
    const factor = num(rules.tamano_factor)
    rows.push({
      label: '½ Media apuesta en neutro',
      value:
        trend === null
          ? 'prendida · sin datos de tendencia: tamaño completo'
          : `tendencia ${trend} · ${factor !== null && factor < 1 ? 'entra con la mitad' : 'tamaño completo'}`,
    })
  }
  return rows
}

function entryStepsOf(analysis: Record<string, unknown>): LifecycleStep[] {
  const r = read(analysis)
  const view = decisionView(analysis)
  const when = num(analysis.decision_time_ms)
  const strong = r.master !== null && Math.abs(r.master) >= 2
  const masterSide = r.master === null ? null : Math.sign(r.master)
  const gateTone: StepTone =
    r.gate === null && r.gateSide === null
      ? 'na'
      : r.gateSide !== null
        ? masterSide !== null && r.gateSide * masterSide > 0
          ? 'ok'
          : 'no'
        : r.gate
          ? 'ok'
          : 'no'
  const newsTone: StepTone =
    r.news === true ? 'ok' : r.newsStatus === 'conflict' ? 'warn' : 'na'
  const entered = view.kind === 'enter-long' || view.kind === 'enter-short'
  return [
    {
      id: 'look',
      icon: 'eye',
      label: 'Mira el mercado',
      tone: r.skipped ? 'no' : 'ok',
      headline: r.skipped
        ? 'No pudo decidir esta vez'
        : 'Datos completos, miró el mercado',
      rows: [
        {
          label: 'Última mirada',
          value: when === null ? 'sin dato' : madridTime(when),
        },
        ...(r.skipped && typeof analysis.qwen_why === 'string'
          ? [{ label: 'Motivo', value: analysis.qwen_why }]
          : []),
      ],
      meter: null,
      history: [],
      rule: 'Cada 15 min, con velas de 5 min cerradas. Con datos incompletos no decide.',
      checks: null,
    },
    {
      id: 'master',
      icon: 'master',
      label: 'Maestro',
      tone: r.master === null ? 'na' : strong ? 'ok' : 'warn',
      headline:
        r.master === null
          ? 'Sin lectura'
          : strong
            ? `Fuerte a favor del ${r.master > 0 ? 'largo' : 'corto'}`
            : 'No está fuerte: no abre',
      rows: [
        {
          label: 'Lectura',
          value:
            r.master === null
              ? 'sin dato'
              : `${masterGlyph(r.master)} (${r.master > 0 ? '+' : ''}${r.master})`,
        },
        ...(r.score === null
          ? []
          : [{ label: 'Puntaje', value: comma(r.score) }]),
      ],
      meter: null,
      history: [],
      rule: 'Solo abre si el maestro está fuerte (▲▲ o ▼▼).',
      checks: null,
    },
    {
      id: 'gate',
      icon: 'gate',
      label: 'Portero',
      tone: gateTone,
      headline:
        gateTone === 'na'
          ? 'Sin voto'
          : gateTone === 'ok'
            ? 'Deja pasar la entrada'
            : 'Frena la entrada',
      rows: [
        ...(r.gateSide === null
          ? []
          : [
              {
                label: 'Dice',
                value:
                  r.gateSide > 0 ? 'largo' : r.gateSide < 0 ? 'corto' : 'nada',
              },
            ]),
        {
          label: 'Maestro',
          value: r.master === null ? 'sin dato' : masterGlyph(r.master),
        },
      ],
      meter:
        r.gateP === null
          ? null
          : {
              value: Math.min(1, Math.max(0, r.gateP)),
              mark: 0.5,
              caption: 'Apoyo del portero',
            },
      history: [],
      rule: 'Tiene que coincidir con el lado del maestro. Las noticias pueden pasar por encima.',
      checks: null,
    },
    {
      id: 'news',
      icon: 'news',
      label: 'Noticias',
      tone: newsTone,
      word:
        r.news === true || r.newsStatus === 'conflict'
          ? undefined
          : r.newsStatus === 'unavailable'
            ? 'sin dato'
            : 'sin señal',
      headline:
        r.news === true
          ? 'Hay catalizador a favor'
          : r.newsStatus === 'conflict'
            ? 'Contradictorias: sin entrada nueva'
            : r.newsStatus === 'unavailable'
              ? 'Sin dato de noticias'
              : 'Sin catalizador habilitado',
      rows: [
        {
          label: 'Estado',
          value:
            r.news === true
              ? 'a favor'
              : r.newsStatus === 'conflict'
                ? 'contradictorias'
                : r.newsStatus === 'unavailable'
                  ? 'sin dato'
                  : 'sin catalizador',
        },
      ],
      meter: null,
      history: [],
      rule: 'Una noticia verificada puede abrir aunque el portero diga que no.',
      checks: null,
    },
    {
      id: 'enter',
      icon: 'enter',
      label: 'Entrada',
      tone: entered ? 'ok' : 'na',
      word: entered ? undefined : 'en espera',
      headline: entered ? view.label : 'Espera: no hay entrada',
      rows: [
        ...(r.motivo ? [{ label: 'Motivo', value: r.motivo }] : []),
        ...masterRulesRows(analysis),
        { label: 'Cómo entra', value: 'a mercado, saldo disponible' },
      ],
      meter: null,
      history: [],
      rule: 'Entra a mercado con la cuenta entera cuando todo lo anterior da el sí.',
      checks: null,
    },
  ]
}

/** The open trade's exit rules as of one look. */
function exitStepsOf(
  analysis: Record<string, unknown>,
  trade: QwenTrade,
  atMs: number,
  newsEntry: boolean,
): LifecycleStep[] {
  const r = read(analysis)
  const side = trade.side === 'LONG' ? 1 : -1
  const held = Math.max(0, atMs - trade.entryMs)
  const heldH = held / HOUR_MS
  const turned = r.master !== null && side * r.master <= -1
  const weak = r.master !== null && side * r.master < 2
  const exhausted =
    heldH >= EXHAUST_H && r.score !== null && side * r.score <= 0
  const plan = trade.execution?.exitPlan ?? null
  const newsApplies = newsEntry && heldH <= NEWS_H
  const emergency = plan?.outcome?.startsWith('mercado:emergencia') === true
  return [
    {
      id: 'flip',
      icon: 'flip',
      label: 'Maestro gira',
      tone: r.master === null ? 'na' : turned ? 'no' : 'ok',
      headline:
        r.master === null
          ? 'Sin lectura'
          : turned
            ? 'Se dio vuelta en contra: cierra'
            : 'Sigue sin darse vuelta',
      rows: [
        {
          label: 'Maestro ahora',
          value: r.master === null ? 'sin dato' : masterGlyph(r.master),
        },
        { label: 'Posición', value: trade.side === 'LONG' ? 'largo' : 'corto' },
      ],
      meter: null,
      history: [],
      rule: 'Cierra cuando el maestro se da vuelta en contra, al menos flojo.',
      checks: null,
    },
    {
      id: 'news12',
      icon: 'clock12',
      label: 'Noticia 12 h',
      tone: !newsApplies ? 'na' : weak ? 'no' : 'ok',
      headline: !newsEntry
        ? 'No aplica: no entró por noticia'
        : heldH > NEWS_H
          ? 'Ya pasaron las 12 h: no rige'
          : weak
            ? 'El maestro ya no está fuerte: cierra'
            : 'El maestro sigue fuerte',
      rows: [
        { label: 'Lleva', value: hours(held) },
        {
          label: 'Rige',
          value: newsEntry
            ? `primeras ${NEWS_H} h`
            : 'solo si entró por noticia',
        },
      ],
      meter: newsEntry
        ? {
            value: Math.min(1, heldH / NEWS_H),
            mark: null,
            caption: 'De las primeras 12 h',
          }
        : null,
      history: [],
      rule: 'Si entró por noticia, en las primeras 12 h cierra cuando el maestro deja de estar fuerte.',
      checks: null,
    },
    {
      id: 'exhaust24',
      icon: 'clock24',
      label: '24 h sin fuerza',
      tone: heldH < EXHAUST_H ? 'na' : exhausted ? 'no' : 'ok',
      headline:
        heldH < EXHAUST_H
          ? `Rige en ${hours((EXHAUST_H - heldH) * HOUR_MS)}`
          : exhausted
            ? 'El maestro ya no está a favor: cierra'
            : 'El maestro sigue a favor',
      rows: [
        { label: 'Lleva', value: hours(held) },
        {
          label: 'Puntaje a favor',
          value: r.score === null ? 'sin dato' : comma(side * r.score),
        },
      ],
      meter: {
        value: Math.min(1, heldH / EXHAUST_H),
        mark: null,
        caption: 'De las 24 h',
      },
      history: [],
      rule: 'Pasadas 24 h, cierra si el maestro dejó de estar a favor.',
      checks: null,
    },
    {
      id: 'cap',
      icon: 'cap',
      label: 'Tope 36 h',
      tone: heldH >= CAP_H ? 'warn' : 'ok',
      headline:
        heldH >= CAP_H
          ? 'Llegó al tope: cierra'
          : `Faltan ${hours((CAP_H - heldH) * HOUR_MS)}`,
      rows: [
        { label: 'Lleva', value: hours(held) },
        { label: 'Tope', value: `${CAP_H} h` },
      ],
      meter: {
        value: Math.min(1, heldH / CAP_H),
        mark: null,
        caption: 'Del tope de 36 h',
      },
      history: [],
      rule: 'Cierra siempre a las 36 h, pase lo que pase.',
      checks: null,
    },
    {
      id: 'maker',
      icon: 'maker',
      label: 'Salida maker',
      tone: !plan
        ? 'na'
        : plan.outcome === null
          ? 'info'
          : plan.outcome === 'maker'
            ? 'ok'
            : 'warn',
      headline: !plan
        ? 'Sin orden: ninguna regla manda cerrar'
        : plan.outcome === null
          ? 'Orden esperando al mejor precio'
          : plan.outcome === 'maker'
            ? 'Salió como maker'
            : 'Salió a mercado',
      rows: plan
        ? [
            {
              label: 'Orden',
              value:
                plan.mode === 'sigue' ? 'sigue al mejor precio' : 'precio fijo',
            },
            {
              label: 'Movida',
              value: `${plan.reprices} ${plan.reprices === 1 ? 'vez' : 'veces'}`,
            },
            ...(plan.outcome?.startsWith('mercado:')
              ? [
                  {
                    label: 'Motivo',
                    value: plan.outcome.replace('mercado:', ''),
                  },
                ]
              : []),
          ]
        : [{ label: 'Estado', value: 'sin orden' }],
      meter: plan
        ? {
            value: Math.min(
              1,
              ((plan.endedMs ?? atMs) - plan.startedMs) / plan.ttlMs,
            ),
            mark: null,
            caption: `A mercado a los ${Math.round(plan.ttlMs / 60_000)} min o a ${plan.topeBp} pb en contra`,
          }
        : null,
      history: [],
      rule: 'Al cerrar deja una orden límite que sigue al mejor precio; sale a mercado a los 45 min, a 40 pb en contra o ante una emergencia.',
      checks: null,
    },
    {
      id: 'emergency',
      icon: 'alert',
      label: 'Emergencia',
      tone: emergency ? 'warn' : 'na',
      headline: emergency
        ? 'Salió a mercado por una emergencia'
        : 'Sin emergencia',
      rows: [{ label: 'Cubre', value: 'stop o noticia fuerte' }],
      meter: null,
      history: [],
      rule: 'Una emergencia manda cerrar a mercado sin esperar la orden.',
      checks: null,
    },
  ]
}

function qwenLooks(analyses: readonly unknown[]): Record<string, unknown>[] {
  return analyses
    .map(record)
    .filter(
      (analysis) =>
        (typeof analysis.formula_action === 'string' ||
          analysis.qwen_skipped === true) &&
        typeof analysis.decision_time_ms === 'number',
    )
}

/** Did the open trade enter through the news (maestro fuerte, portero no, noticia a favor)? */
function enteredByNews(
  looks: readonly Record<string, unknown>[],
  trade: QwenTrade,
): boolean {
  let best: Record<string, unknown> | null = null
  for (const look of looks) {
    const at = Number(look.decision_time_ms)
    if (
      (look.formula_action === 'LARGO' || look.formula_action === 'CORTO') &&
      Math.abs(at - trade.entryMs) <= 20 * 60_000 &&
      (best === null ||
        Math.abs(at - trade.entryMs) <
          Math.abs(Number(best.decision_time_ms) - trade.entryMs))
    )
      best = look
  }
  if (!best) return false
  const r = read(best)
  return r.news === true && r.gate !== true && r.gateSide === null
}

export interface PricePoint {
  /** Open time of a 1 minute candle. */
  timeMs: number
  close: number
}

type Claim = { kind: 'dir' | 'hold' | 'close' | 'flat' | 'block'; side: number }

/** The steps that say something about the market and so can be judged afterwards; the others are fixed rules. */
const JUDGED = new Set([
  'master',
  'gate',
  'news',
  'enter',
  'flip',
  'news12',
  'exhaust24',
])

/** The 1 minute candles of the terminal market as price points (anything malformed is left out). */
export function minutePrices(candles: unknown): PricePoint[] {
  if (!Array.isArray(candles)) return []
  return candles.flatMap((value) => {
    const candle = record(value)
    const close = Number(candle.close)
    return Number.isSafeInteger(candle.time_ms) && Number.isFinite(close)
      ? [{ timeMs: Number(candle.time_ms), close }]
      : []
  })
}

/** Price at an instant: the close of the last candle that had ended by then. */
function priceAt(prices: readonly PricePoint[], ms: number): number | null {
  let found: number | null = null
  for (const point of prices) {
    if (point.timeMs + 60_000 > ms) break
    found = point.close
  }
  return found
}

/** Operations the auditor step shows (the last ones it judged). */
const JUDGED_TRADES = 8

const stamp = new Intl.DateTimeFormat('es-ES', {
  timeZone: 'Europe/Madrid',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

/** «31-oct 01:00», Madrid time. */
function dayTime(ms: number): string {
  const parts = Object.fromEntries(
    stamp.formatToParts(new Date(ms)).map((part) => [part.type, part.value]),
  )
  return `${parts.day}-${String(parts.month).replace('.', '')} ${parts.hour}:${parts.minute}`
}

/** A verdict (or its absence) as one mark of a ficha. `seen`: the auditor saw that decision. */
function markOf(
  verdict: QwenTradeVerdict | null,
  horizon: QwenAuditHorizon | null,
  seen: boolean,
): TradeMark {
  if (!verdict)
    return seen
      ? { state: 'pending', text: 'todavía sin veredicto', provisional: false }
      : { state: 'none', text: 'sin juicio', provisional: false }
  return {
    state:
      verdict.acerto === true
        ? 'right'
        : verdict.acerto === false
          ? 'wrong'
          : 'none',
    text: verdict.texto ?? 'regla fija, no se juzga',
    provisional: horizon !== '36h',
  }
}

function judgmentOf(trade: QwenTrade): TradeJudgment | null {
  const audit = trade.auditoria
  if (!audit) return null
  return {
    tradeNo: trade.tradeNo,
    id: tradeIdentity(trade),
    side: trade.side,
    entryMs: trade.entryMs,
    exitMs: trade.exitMs,
    open: trade.open,
    netUsd: trade.netUsd,
    entrada: markOf(
      audit.entrada,
      audit.entradaHorizonte,
      audit.entradaAccion !== null,
    ),
    salida: markOf(
      audit.salida,
      audit.salidaHorizonte,
      audit.salidaAccion !== null,
    ),
    mantener: audit.mantener,
  }
}

const sideWord = (side: 'LONG' | 'SHORT') =>
  side === 'LONG' ? 'largo' : 'corto'

/** A mark as a row value: «si entraba: +23 pb · acertó (provisorio)». */
function markLine(mark: TradeMark): string {
  if (mark.state === 'pending' || mark.state === 'none') return mark.text
  const outcome = mark.state === 'right' ? 'acertó' : 'falló'
  return `${mark.text} · ${outcome}${mark.provisional ? ' (provisorio)' : ''}`
}

/**
 * The «Auditor» step: the verdicts of the last operations judged by the
 * auditor (entry, exit, looks held) and of the looks that did not enter. The
 * step is the judgment itself, so it carries no `checks` of its own.
 */
function auditorStepOf(
  trades: readonly QwenTrade[],
  looks: readonly Record<string, unknown>[],
): LifecycleStep {
  const judgments = [...trades]
    .sort((a, b) => a.entryMs - b.entryMs)
    .flatMap((trade) => judgmentOf(trade) ?? [])
    .slice(-JUDGED_TRADES)
  const costs = [...trades]
    .filter((trade) => judgments.some((j) => j.tradeNo === trade.tradeNo))
    .flatMap((trade) => [trade.auditoria?.entrada, trade.auditoria?.salida])
    .filter((verdict) => verdict?.acerto === false)
  const cost = costs.reduce(
    (sum, verdict) => sum + (verdict?.costoErrorPb ?? 0),
    0,
  )
  const flat = looks
    .filter((look) =>
      String(record(look.auditoria).accion ?? '').startsWith('NO_ENTRAR'),
    )
    .flatMap((look) => auditorCheck(look, Number(look.decision_time_ms)) ?? [])
    .slice(-JUDGED_TRADES)
  const last = judgments.at(-1)
  const decided = last
    ? [last.salida, last.entrada].find(
        (mark) => mark.state === 'right' || mark.state === 'wrong',
      )
    : undefined
  const tone: StepTone = !last
    ? 'na'
    : decided
      ? decided.state === 'right'
        ? 'ok'
        : 'no'
      : 'info'
  const entriesRight = judgments.filter(
    (j) => j.entrada.state === 'right',
  ).length
  const exitsRight = judgments.filter((j) => j.salida.state === 'right').length
  const count = judgments.length
  return {
    id: 'auditor',
    icon: 'audit',
    label: 'Auditor',
    tone,
    word: !last
      ? 'sin juicios'
      : tone === 'ok'
        ? 'acertó'
        : tone === 'no'
          ? 'falló'
          : 'pendiente',
    headline: !last
      ? 'Todavía no hay juicios (el primero llega 12 h después de la primera mirada)'
      : `${count === 1 ? 'Última operación' : `Últimas ${count} operaciones`}: ${entriesRight} ${entriesRight === 1 ? 'entrada' : 'entradas'} y ${exitsRight} ${exitsRight === 1 ? 'salida acertada' : 'salidas acertadas'}${costs.length > 0 ? ` · errores costaron ${Math.round(cost)} pb` : ' · sin errores'}`,
    rows: last
      ? [
          {
            label: 'Operación',
            value: `#${last.tradeNo} ${sideWord(last.side)}, ${dayTime(last.entryMs)}`,
          },
          { label: 'Entrada', value: markLine(last.entrada) },
          { label: 'Salida', value: markLine(last.salida) },
          {
            label: 'Mantener',
            value:
              last.mantener.total === 0
                ? 'sin miradas juzgadas'
                : `${last.mantener.aciertos} de ${last.mantener.total} miradas acertadas`,
          },
        ]
      : [],
    meter: null,
    history: [],
    rule: 'Juzga cada decisión con lo que pasó de verdad: a las 12 h un veredicto provisorio, a las 36 h el definitivo.',
    checks: null,
    judgments,
    flatJudgments: flat,
  }
}

/** «1,5 %»: a percentage with a comma. */
const percent = (value: number): string =>
  `${value.toFixed(1).replace('.', ',')} %`

/** What the latest look read of the maestro: the score and the -2..2 verdict, when it was taken. */
export interface MasterReading {
  /** The maestro's score (positive favours a long); null when the look has none. */
  score: number | null
  /** The maestro's verdict, -2 (short, strong) to 2 (long, strong); null when the look has none. */
  master: number | null
  atMs: number
}

/** The maestro as the latest look read it; null before Qwen has looked. */
export function latestMasterReading(
  analyses: readonly unknown[],
): MasterReading | null {
  const latest = qwenLooks(analyses).at(-1)
  if (!latest) return null
  const { score, master } = read(latest)
  return { score, master, atMs: Number(latest.decision_time_ms) }
}

/** The places the shared account has (`formula.posiciones`): open now, the most allowed, and the money they hold. */
export interface PositionsReading {
  open: number
  max: number
  usedUsd: number | null
  balanceUsd: number | null
}

export function positionsReading(
  analyses: readonly unknown[],
): PositionsReading | null {
  const latest = qwenLooks(analyses).at(-1)
  const places = record(record(latest?.formula).posiciones)
  const max = num(places.max)
  if (max === null || max < 1) return null
  const parse = (value: unknown): number | null => {
    const parsed = Number(value)
    return value === null || value === undefined || !Number.isFinite(parsed)
      ? null
      : parsed
  }
  return {
    open: num(places.abiertas) ?? 0,
    max,
    usedUsd: parse(places.usado_usd),
    balanceUsd: parse(places.saldo_usd),
  }
}

/**
 * The «Experto rebotes» step: how far the close is below the window's high, the
 * threshold and the level (0 / 1); the maestro and the portero are shown for
 * information only (the expert does not ask them); the places in use and when
 * its open positions leave. `null` when the expert is off (older looks, or a
 * live config without it): the strip then stays as it was.
 */
function reboundStepOf(
  analysis: Record<string, unknown>,
  openTrades: readonly QwenTrade[],
): LifecycleStep | null {
  const formula = record(analysis.formula)
  const rebound = record(formula.rebote)
  if (rebound.activo !== true) return null
  const drop = num(rebound.caida_pct) ?? 0
  const threshold = num(rebound.umbral_pct) ?? 5
  const level = rebound.nivel === 1 ? 1 : 0
  const windowMin = num(rebound.ventana_min) ?? 60
  const exitMin = num(rebound.salida_min) ?? 240
  const rest = num(rebound.descanso_hasta_ms)
  const r = read(analysis)
  const places = positionsReading([analysis])
  const mine = openTrades.filter((t) => t.entryReason === 'rebote')
  const exits = mine.map((t) => t.entryMs + (t.maxHoldMs ?? exitMin * 60_000))
  const full = places !== null && places.open >= places.max
  const tone: StepTone =
    mine.length > 0 ? 'info' : level === 1 ? (full ? 'warn' : 'ok') : 'na'
  const windowText =
    windowMin >= 60 ? `${windowMin / 60} h` : `${windowMin} min`
  return {
    id: 'rebote',
    icon: 'rebound',
    label: 'Experto rebotes',
    tone,
    word:
      mine.length > 0
        ? 'en curso'
        : level === 1
          ? full
            ? 'sin lugar'
            : 'compra'
          : 'nivel 0',
    headline:
      mine.length > 0
        ? `Tiene ${mine.length} posición${mine.length > 1 ? 'es' : ''} abierta${mine.length > 1 ? 's' : ''}`
        : level === 1
          ? 'Cayó lo suficiente: compra largo'
          : `Caída de ${percent(drop)}: espera ${percent(threshold)}`,
    rows: [
      { label: 'Caída desde el máximo', value: percent(drop) },
      { label: 'Umbral', value: `${percent(threshold)} en ${windowText}` },
      { label: 'Nivel', value: `${level} de 1` },
      {
        label: 'Maestro (informativo)',
        value:
          r.master === null
            ? 'sin dato'
            : `${masterGlyph(r.master)} (${r.master > 0 ? '+' : ''}${r.master})`,
      },
      {
        label: 'Portero (informativo)',
        value: r.gate === null ? 'sin voto' : r.gate ? 'aprueba' : 'frena',
      },
      ...(places === null
        ? []
        : [
            {
              label: 'Posiciones',
              value: `${places.open}/${places.max}${places.usedUsd === null ? '' : ` · saldo usado ${comma(places.usedUsd)} USD`}`,
            },
          ]),
      ...(exits.length > 0
        ? [
            {
              label: 'Sale a las',
              value: exits
                .sort((a, b) => a - b)
                .map((ms) => madridTime(ms))
                .join(' · '),
            },
          ]
        : []),
      ...(rest !== null &&
      rest > (num(analysis.decision_time_ms) ?? 0) &&
      mine.length === 0
        ? [{ label: 'Descanso hasta', value: madridTime(rest) }]
        : []),
    ],
    meter: {
      value: Math.min(1, drop / (threshold * 2)),
      mark: 0.5,
      caption: `Caída desde el máximo (marca: ${percent(threshold)})`,
    },
    history: [],
    rule: `Compra largo a mercado cuando una vela de 5 min cierra ${percent(threshold)} o más bajo el máximo de ${windowText}, sin consultar al maestro ni al portero. Sale a las ${exitMin / 60} h, sin stop. Descansa ${num(rebound.enfriamiento_min) ?? 240} min entre disparos. Comparte los lugares con el maestro.`,
    checks: null,
  }
}

/** The auditor step goes second to last of each phase (before the entry itself, before the emergency). */
function withAuditor(
  steps: readonly LifecycleStep[],
  auditor: LifecycleStep,
): LifecycleStep[] {
  return [...steps.slice(0, -1), auditor, ...steps.slice(-1)]
}

function claimOf(
  step: LifecycleStep,
  side: number,
  entry: {
    masterSide: number
    newsSide: number | null
    enterSide: number
  } | null,
): Claim | null {
  if (!JUDGED.has(step.id)) return null
  if (entry) {
    if (step.id === 'master')
      return step.tone === 'ok'
        ? { kind: 'dir', side: entry.masterSide }
        : step.tone === 'warn'
          ? { kind: 'flat', side: 0 }
          : null
    if (step.id === 'gate' && entry.masterSide === 0) return null
    if (step.id === 'gate')
      return step.tone === 'ok'
        ? { kind: 'dir', side: entry.masterSide }
        : step.tone === 'no'
          ? { kind: 'block', side: entry.masterSide }
          : null
    if (step.id === 'news')
      return step.tone === 'ok' && entry.newsSide !== null
        ? { kind: 'dir', side: entry.newsSide }
        : null
    // 'enter'
    return step.tone === 'ok'
      ? { kind: 'dir', side: entry.enterSide }
      : { kind: 'flat', side: 0 }
  }
  return step.tone === 'no'
    ? { kind: 'close', side }
    : step.tone === 'ok'
      ? { kind: 'hold', side }
      : null
}

const AUDITOR_HORIZONS = [
  ['veredicto_36h', 'auditor_36h'],
  ['veredicto_24h', 'auditor_24h'],
  ['veredicto_12h', 'auditor_12h'],
] as const

/**
 * The auditor's verdict of a look at the longest horizon it has one for
 * (36 h over 24 h over 12 h); null while it has none. `acerto` null is a fixed
 * rule: it is not judged and so reads as `none`.
 */
function auditorCheck(
  look: Record<string, unknown> | undefined,
  atMs: number,
): StepCheck | null {
  const audit = record(look?.auditoria)
  for (const [key, source] of AUDITOR_HORIZONS) {
    const verdict = audit[key]
    if (typeof verdict !== 'object' || verdict === null) continue
    const { acerto, texto } = record(verdict)
    return {
      state: acerto === true ? 'right' : acerto === false ? 'wrong' : 'none',
      atMs,
      moveBp: null,
      source,
      text: typeof texto === 'string' && texto.length > 0 ? texto : null,
    }
  }
  return null
}

/**
 * One dot of a step: a step with a claim about the market (see `claimOf`) is
 * judged by the auditor when it has a verdict for that look, and by the price
 * 30 minutes later until then.
 */
function judge(
  claim: Claim | null,
  look: Record<string, unknown> | undefined,
  atMs: number,
  nowMs: number,
  prices: readonly PricePoint[],
): StepCheck {
  if (claim !== null) {
    const audited = auditorCheck(look, atMs)
    if (audited) return audited
  }
  return checkOf(claim, atMs, nowMs, prices)
}

function checkOf(
  claim: Claim | null,
  atMs: number,
  nowMs: number,
  prices: readonly PricePoint[],
): StepCheck {
  const none: StepCheck = {
    state: 'none',
    atMs,
    moveBp: null,
    source: '30min',
    text: null,
  }
  if (claim === null) return none
  const from = priceAt(prices, atMs)
  if (from === null || from <= 0) return none
  const to = atMs + CHECK_MS > nowMs ? null : priceAt(prices, atMs + CHECK_MS)
  if (to === null) return { ...none, state: 'pending' }
  const move = (to / from - 1) * 10_000
  const signed = claim.side * move
  const right =
    claim.kind === 'dir'
      ? signed > 0
      : claim.kind === 'hold'
        ? signed >= 0
        : claim.kind === 'close'
          ? signed < 0
          : claim.kind === 'block'
            ? signed < COST_BP
            : Math.abs(move) < COST_BP
  return { ...none, state: right ? 'right' : 'wrong', moveBp: move }
}

/**
 * The strip for the product: entry steps when no operation is open, exit steps
 * while one is. `null` when Qwen has not looked yet (nothing to evaluate).
 * `prices` (1 minute candles) lets each past look be judged against what the
 * price did in the next 30 minutes, until the look carries an auditor verdict
 * (`auditoria`, 12 / 24 / 36 h), which then decides. The «Auditor» step, second
 * to last in both phases, lists the operations in `trades` the auditor judged.
 */
export function lifecycleView(input: {
  analyses: readonly unknown[]
  openTrade: QwenTrade | null
  nowMs: number
  prices?: readonly PricePoint[]
  /** Every operation of the product, open and closed: the auditor step judges them. */
  trades?: readonly QwenTrade[]
}): LifecycleView | null {
  const looks = qwenLooks(input.analyses)
  const latest = looks.at(-1)
  if (!latest) return null
  const prices = input.prices ?? []
  const openTrades = (input.trades ?? []).filter((t) => t.open)
  const rebound = reboundStepOf(latest, openTrades)
  // The rebound expert goes right before the auditor; its tone at past looks is its history.
  const withRebound = (steps: LifecycleStep[]): LifecycleStep[] =>
    rebound === null
      ? steps
      : [
          ...steps.slice(0, -2),
          {
            ...rebound,
            history: recent.map(
              (look) => reboundStepOf(look, [])?.tone ?? 'na',
            ),
          },
          ...steps.slice(-2),
        ]
  const auditor = auditorStepOf(input.trades ?? [], looks)
  const evaluatedMs = Number(latest.decision_time_ms)
  const recent = looks.slice(-HISTORY)
  const trade = input.openTrade
  if (trade) {
    const side = trade.side === 'LONG' ? 1 : -1
    const byNews = enteredByNews(looks, trade)
    const build = (analysis: Record<string, unknown>, at: number) =>
      exitStepsOf(analysis, trade, at, byNews)
    // The resting order and the emergency exist only now: no past looks.
    const nowOnly = new Set(['maker', 'emergency'])
    const steps = build(latest, input.nowMs).map((step, index) => ({
      ...step,
      history: nowOnly.has(step.id)
        ? []
        : recent.map(
            (look) =>
              build(look, Number(look.decision_time_ms))[index]?.tone ?? 'na',
          ),
      checks: JUDGED.has(step.id)
        ? recent.map((look) => {
            const at = Number(look.decision_time_ms)
            // Looks from before the operation opened had nothing to hold or close, nor had the look that
            // opened it: its entry is dated with that very look (operacion-mejoras T2).
            const past = build(look, at)[index]
            return judge(
              at <= trade.entryMs || !past ? null : claimOf(past, side, null),
              look,
              at,
              input.nowMs,
              prices,
            )
          })
        : null,
    }))
    return {
      phase: 'exit',
      steps: withRebound(withAuditor(steps, auditor)),
      evaluatedMs,
    }
  }
  const entryContext = (analysis: Record<string, unknown>) => {
    const r = read(analysis)
    const view = decisionView(analysis)
    const signal = record(
      record(record(analysis.formula).noticias).priority,
    ).signal
    return {
      masterSide:
        r.master !== null && Math.abs(r.master) >= 2 ? Math.sign(r.master) : 0,
      newsSide: num(record(signal).side),
      enterSide: view.kind === 'enter-long' ? 1 : -1,
    }
  }
  const steps = entryStepsOf(latest).map((step, index) => ({
    ...step,
    history: recent.map((look) => entryStepsOf(look)[index]?.tone ?? 'na'),
    checks: JUDGED.has(step.id)
      ? recent.map((look) => {
          const at = Number(look.decision_time_ms)
          const past = entryStepsOf(look)[index]
          return judge(
            past ? claimOf(past, 0, entryContext(look)) : null,
            look,
            at,
            input.nowMs,
            prices,
          )
        })
      : null,
  }))
  return {
    phase: 'entry',
    steps: withRebound(withAuditor(steps, auditor)),
    evaluatedMs,
  }
}

/** One decision of one look, as the chart shows it: the step's icon, its tone and what it said. */
export interface LookDecision {
  id: string
  icon: StepIcon
  label: string
  tone: StepTone
  headline: string
}

export interface LookDecisions {
  ms: number
  steps: readonly LookDecision[]
}

/**
 * What each look decided, step by step (mercado, maestro, portero, noticias,
 * rebotes, entrada), oldest first: the same icons and tones as the step strip,
 * one set per look, for the candle under the pointer and for an operation's entry.
 */
export function lookDecisionSeries(
  analyses: readonly unknown[],
): LookDecisions[] {
  return qwenLooks(analyses)
    .map((look) => {
      const entry = entryStepsOf(look)
      const rebound = reboundStepOf(look, [])
      const ordered =
        rebound === null
          ? entry
          : [...entry.slice(0, -1), rebound, ...entry.slice(-1)]
      return {
        ms: Number(look.decision_time_ms),
        steps: ordered.map(({ id, icon, label, tone, headline }) => ({
          id,
          icon,
          label,
          tone,
          headline,
        })),
      }
    })
    .sort((a, b) => a.ms - b.ms)
}

/** The look in force at an instant (the last one at or before it), within `maxAgeMs`. */
export function lookDecisionsAt(
  series: readonly LookDecisions[],
  ms: number,
  maxAgeMs: number,
): LookDecisions | null {
  let found: LookDecisions | null = null
  for (const item of series) {
    if (item.ms > ms) break
    found = item
  }
  return found !== null && ms - found.ms <= maxAgeMs ? found : null
}
