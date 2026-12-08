import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import {
  mismatchedDb,
  removeDevPid,
  rotateDb,
  sweepStale,
  writeDevPid,
} from './dev-stale.mjs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import {
  DEV_PORTS,
  STRATEGIES_PORT,
  describeChildExit,
  devChildSpecs,
  engineDNotice,
  findQwenModel,
  forwardNotice,
  llamaPort,
  loadDevEnv,
  planChildExit,
  onlyChildSpecs,
  planStartup,
  loraMismatchWarning,
  resolveLlamaModel,
  resolveLlamaServer,
  resolvePython,
  restartDelayMs,
  signalChild,
} from './dev-provider-env.mjs'
import { collectResources } from './dev-resources.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// <root>/.env.local and <root>/.env feed the dev children; the real
// environment wins over both.
const env = loadDevEnv({ root, env: process.env })
// Optional backends: when one fails the others (and the app) keep running.
const optionalChildren = new Set([
  'capture',
  'positioning',
  'live',
  'verdict',
  'scores',
  'forward',
  'strategies',
  'carry',
  'news',
  'llm',
  'q',
  'qwenexit',
  'qwenlive',
])
const exitLabels = {
  capture: 'Live market capture (new candles)',
  positioning:
    'The positioning collector (new long/short and premium data for the chart)',
  verdict: 'The verdict service (new verdicts)',
  scores: 'The forecast scorer (new forecast scores)',
  forward:
    'The forward paper measurement (new forward trades of registered strategies)',
  strategies: 'The strategy registry (strategies page and backtests)',
  carry: 'The funding carry counter (new carry results)',
  news: 'The news process (new news items and analyses)',
  llm: 'The llama-server model (new LLM decisions)',
  q: 'The LLM decision service (new LLM decisions)',
  qwenexit: 'The Qwen exit book C31 (new trades closed by Qwen)',
  qwenlive: 'The Qwen live operator (new Qwen decisions and trades)',
}
// The optional model: never blocks startup, one [dev] line when it is skipped.
const llama = resolveLlamaServer({ env })
const python = resolvePython({ env })
// Resolved once: no local model means no llm and no q (nothing is downloaded).
const llmModel =
  llama.command !== undefined && python.command !== undefined
    ? resolveLlamaModel({ env, findModel: findQwenModel })
    : undefined
const llmEnabled = llmModel?.args !== undefined
if (llama.command === undefined)
  process.stdout.write(`[dev] ${llama.message}\n`)
else if (python.command === undefined)
  process.stdout.write(
    '[dev] llm and q need Python as well, which was not found; they will not start.\n',
  )
// How the llm child runs (priority and threads); only when it will start.
else if (llmEnabled) process.stdout.write(`${llama.message}\n`)
// Qwen is part of the Terminal: when it cannot start, say it loudly and why.
if (!llmEnabled && (env.DECISIONS_ENABLED ?? '').trim() !== '0') {
  const why =
    llama.command === undefined
      ? llama.message
      : python.command === undefined
        ? 'Python was not found.'
        : llmModel?.message
  process.stderr.write(
    `[dev] ATENCIÓN: Qwen NO arranca, la Terminal no tendrá decisiones ni operaciones de Qwen. Motivo: ${why}\n` +
      '[dev] Qué hacer: instalá llama.cpp (brew install llama.cpp), dejá un modelo Qwen3.5-4B o Qwen3-4B en formato GGUF en tu disco (o poné LLAMA_MODEL_PATH=/ruta/al/modelo.gguf en .env.local) y reiniciá pnpm dev.\n',
  )
}
const liveDir = resolve(root, 'server/data/dev-live')
mkdirSync(liveDir, { recursive: true })
// Leftovers of an earlier `pnpm run dev` in this checkout (ports, writer
// locks, and dev children such as forward or news that hold neither) are
// stopped; a port held by anything else is reported and we exit.
const sweepPorts = [
  ...Object.entries(DEV_PORTS).map(([name, port]) => ({ name, port })),
  ...(python.command === undefined
    ? []
    : [{ name: 'strategies', port: STRATEGIES_PORT }]),
  ...(llmEnabled ? [{ name: 'llm', port: llamaPort(env) }] : []),
]
const sweep = await sweepStale({ root, ports: sweepPorts, liveDir })
for (const line of sweep.stopped) process.stdout.write(`[dev] ${line}\n`)
if (sweep.blockers.length > 0) {
  for (const line of sweep.blockers) process.stderr.write(`[dev] ${line}\n`)
  process.stderr.write('[dev] nothing was started.\n')
  process.exit(1)
}
// Last check on the ports (also covers a holder that appeared meanwhile).
const plan = await planStartup({
  extra: llmEnabled
    ? [{ name: 'llm', port: llamaPort(env), host: '127.0.0.1' }]
    : [],
})
if (!plan.start) {
  for (const message of plan.messages) process.stderr.write(`${message}\n`)
  process.stderr.write('[dev] nothing was started.\n')
  process.exit(plan.exitCode)
}
writeDevPid(liveDir)
// Resolve Python once, before spawning: without it the verdict and paper
// services are skipped and the gateway reports the engine as unavailable.
if (python.command === undefined)
  process.stderr.write(`[dev] ${python.message}\n`)
else
  process.stdout.write(
    `[dev] Python for the Python children: ${[python.command, ...python.prefixArgs].join(' ')} (${python.version})\n`,
  )
// Engine D (verdict, scores, q) is retired by default: one line, and how to bring it back.
if (engineDNotice(env)) process.stdout.write(`${engineDNotice(env)}\n`)
// The forward paper books (C25-C31, Kronos) are retired by default too.
if (forwardNotice(env)) process.stdout.write(`${forwardNotice(env)}\n`)
// One search, one line.
let llmModelPath
if (llmModel) {
  llmModelPath = llmModel.args?.[0] === '-m' ? llmModel.args[1] : undefined
  process.stdout.write(`${llmModel.message}\n`)
}
// The adapter llama-server loads must be the one the live config asks for.
if (llmEnabled) {
  let expected
  try {
    expected = JSON.parse(
      readFileSync(resolve(root, 'config/qwen-live.json'), 'utf8'),
    ).lora?.adapter
  } catch {
    expected = undefined
  }
  const warning = loraMismatchWarning({ expected, env })
  if (warning) process.stderr.write(`${warning}\n`)
}
// Child output that never helps: Node's experimental-feature banner. Set
// DEV_VERBOSE=1 to see everything.
const noise = [
  /ExperimentalWarning: SQLite is an experimental feature/,
  /^\(Use `node --trace-warnings/,
]
const verbose = env.DEV_VERBOSE === '1'
const useGroups = process.platform !== 'win32'
const specs = onlyChildSpecs(
  devChildSpecs({
    root,
    env,
    python:
      python.command === undefined ? { unavailable: python.failure } : python,
    llm: llama,
    findModel: () => llmModelPath,
  }),
  env,
)
const healthFile = resolve(root, 'server/data/dev-live/dev-health.json')
const supervised = new Map()
// CPU and memory per child, sampled below (POSIX only), for the terminal's usage chip.
let resources = null
function writeHealth() {
  const processes = {}
  for (const [name, entry] of supervised)
    processes[name] = {
      status: entry.status,
      restarts: entry.restarts,
      since_ms: entry.since,
      ...(entry.lastExit === undefined ? {} : { last_exit: entry.lastExit }),
      ...(entry.lastExitReason === undefined
        ? {}
        : {
            last_exit_reason: entry.lastExitReason,
            last_exit_at_ms: entry.lastExitAtMs,
          }),
    }
  try {
    writeFileSync(
      healthFile,
      JSON.stringify({
        updated_at_ms: Date.now(),
        processes,
        ...(resources ? { resources } : {}),
      }),
    )
  } catch {
    // Health is informational: never stop the stack for it.
  }
}
function launch(spec) {
  const { name, command, cwd, args, env } = spec
  const child = spawn(command ?? process.execPath, args, {
    cwd,
    // POSIX: own process group so shutdown reaches grandchildren (no orphans);
    // stdin is not inherited because a background group reading the tty would
    // be stopped. win32 keeps the previous behavior.
    stdio: [useGroups ? 'ignore' : 'inherit', 'pipe', 'pipe'],
    detached: useGroups,
    env,
  })
  const state = { sawAddrInUse: false, sawLocked: false, staleDb: undefined }
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', (chunk) => {
      const text = chunk.toString()
      if (/EADDRINUSE|Address already in use/.test(text))
        state.sawAddrInUse = true
      if (/is already writing|ya está escribiendo/i.test(text))
        state.sawLocked = true
      state.staleDb ??= mismatchedDb(text)
      for (const line of text.split(/(?<=\n)/))
        if (line && (verbose || !noise.some((re) => re.test(line))))
          process[stream].write(`[${name}] ${line}`)
    })
  }
  return { name, child, state, spec }
}
const children = specs.map((spec) => {
  const entry = launch(spec)
  supervised.set(spec.name, {
    status: 'running',
    restarts: 0,
    streak: 0,
    since: Date.now(),
    startedAt: Date.now(),
  })
  return entry
})
writeHealth()
async function sampleResources() {
  const groups = {}
  for (const { name, child } of children)
    if (child.exitCode === null && child.pid !== undefined)
      groups[name] = child.pid
  resources = await collectResources({ groups })
  writeHealth()
}
if (useGroups) {
  void sampleResources()
  setInterval(() => void sampleResources(), 10_000).unref()
}

let shuttingDown = false
function shutdown(signal, code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  process.stdout.write(`[dev] ${signal}: stopping all dev processes\n`)
  for (const { child } of children)
    if (child.exitCode === null) signalChild(child, signal)
  // A child that ignores the first signal (a background shell sets SIGINT to
  // ignored and children inherit it) gets SIGTERM, then SIGKILL: no group
  // may outlive pnpm (an orphaned llama-server keeps the model in memory).
  // The llm child may be `taskpolicy -b llama-server`: it execs in the same group.
  const term = setTimeout(() => {
    for (const { child } of children)
      if (child.exitCode === null) signalChild(child, 'SIGTERM')
  }, 1500)
  term.unref()
  const force = setTimeout(() => {
    for (const { child } of children)
      if (child.exitCode === null) signalChild(child, 'SIGKILL')
  }, 5000)
  force.unref()
  Promise.all(
    children.map(
      ({ child }) =>
        new Promise((resolveExit) => {
          if (child.exitCode !== null || child.signalCode !== null)
            return resolveExit()
          child.once('exit', resolveExit)
        }),
    ),
  ).then(() => {
    clearTimeout(term)
    clearTimeout(force)
    process.exitCode = code
  })
}

// `on`, not `once`: a second Ctrl+C must not fall back to the default action
// (instant death without the `exit` handler below, children left behind);
// `shutdown` ignores repeats and the SIGKILL timer bounds the wait.
// What no handler can cover: SIGKILL of this process, a crash of the machine.
// Children then live on in their own groups; the next `pnpm dev` finds them
// in `sweepStale` (dev.pid, locks, ports and the process pass).
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => shutdown(signal))
// Safety net: whatever ends this process, no child group outlives it.
process.on('exit', () => {
  removeDevPid(liveDir)
  // Also when the group leader already exited: grandchildren may remain.
  for (const { child } of children) signalChild(child, 'SIGKILL')
})
function watch(entry) {
  const { name, child, state } = entry
  child.on('error', (error) => {
    process.stderr.write(`[${name}] failed to start: ${error.message}\n`)
    if (!optionalChildren.has(name)) shutdown('SIGTERM', 1)
  })
  child.on('exit', (code, signal) => {
    if (shuttingDown) return
    const health = supervised.get(name)
    if (state.sawAddrInUse)
      process.stderr.write(
        `${describeChildExit({ name, code, signal, sawAddrInUse: true })}\n`,
      )
    if (state.staleDb !== undefined && !health.rotated?.has(state.staleDb)) {
      // Config changed since this DB was written: move it aside, start fresh.
      const backup = rotateDb(liveDir, state.staleDb)
      if (backup !== undefined) {
        ;(health.rotated ??= new Set()).add(state.staleDb)
        process.stdout.write(
          `[dev] ${name}: ${state.staleDb}.sqlite was written with an older config; moved to ${backup} and starting a fresh one.\n`,
        )
        health.status = 'restarting'
        writeHealth()
        const next = launch(entry.spec)
        entry.child = next.child
        entry.state = next.state
        health.restarts += 1
        health.status = 'running'
        health.since = Date.now()
        health.startedAt = Date.now()
        writeHealth()
        watch(entry)
        return
      }
    }
    if (optionalChildren.has(name)) {
      const uptimeMs = Date.now() - health.startedAt
      const plan = planChildExit({
        name,
        code,
        signal,
        uptimeMs,
        streak: health.streak,
        sawAddrInUse: state.sawAddrInUse,
        sawLocked: state.sawLocked,
        label: exitLabels[name] ?? 'The Real source',
      })
      if (plan.resetStreak) health.streak = 0
      health.lastExit = signal ?? code
      health.lastExitReason = plan.reason
      health.lastExitAtMs = Date.now()
      health.since = Date.now()
      if (plan.action === 'down') {
        health.status = 'down'
        writeHealth()
        process.stderr.write(`${plan.line}\n`)
        return
      }
      const delay = plan.delayMs
      health.status = 'restarting'
      writeHealth()
      process.stderr.write(`${plan.line}\n`)
      setTimeout(() => {
        if (shuttingDown) return
        const next = launch(entry.spec)
        entry.child = next.child
        entry.state = next.state
        health.restarts += 1
        health.streak += 1
        health.status = 'running'
        health.since = Date.now()
        health.startedAt = Date.now()
        writeHealth()
        watch(entry)
      }, delay)
      return
    }
    shutdown(signal ?? 'SIGTERM', code ?? 1)
  })
}
for (const entry of children) watch(entry)
