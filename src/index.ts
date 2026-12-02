import { createLifecycle } from 'basalt-server/lifecycle'
import { startTelemetry } from 'basalt-server/telemetry'

const lifecycle = createLifecycle({ version: process.env['LINEWATCH_SHA']?.trim() })

// Each step imports what it needs instead of the top of the file: the order below is the boot
// order, and a static import would run a module (and the migration, see db/client.ts) before it.
/** What the listener waits for requests in flight before it closes (the drain's deadline is 20 s). */
const IN_FLIGHT_WAIT_MS = 5_000

const { config } = await lifecycle.boot('environment', () => import('./config.js'))

// The server's own signals through the SDK. The line's measurements are product data and leave
// by their own path (src/export/), which this call does not touch.
const telemetry = await lifecycle.boot('telemetry', () =>
  startTelemetry({
    serviceName: 'linewatch-app',
    namespace: 'linewatch',
    appEnv: config.deploymentEnv,
    gitSha: config.sha ?? undefined,
    // The host's agent stamps host.name.
    hostName: '',
    endpoint: config.otlpEndpoint ?? undefined,
  }),
)

// Importing the db client migrates the schema (see db/client.ts): the import is the migration,
// and it has to run before anything that queries at module scope.
await lifecycle.boot('migrations', () => import('./db/client.js'))

const app = await lifecycle.boot('composition', async () =>
  (await import('./app.js')).createApp({ health: () => lifecycle.health.response() }),
)

await lifecycle.boot('listener', () => app.listen({ hostname: config.host, port: config.port }))
console.log(`linewatch running on port ${config.port}`)

// The drain runs in the order of registration: the listener first, then the schedules, the
// telemetry last so the drain's own spans and logs still leave.
lifecycle.onDrain('listener', async () => {
  // `stop` closes the listener at once; requests in flight get a bounded wait first, which is
  // also what lets a probe read the 503 before the port goes away.
  const deadline = performance.now() + IN_FLIGHT_WAIT_MS
  while ((app.server?.pendingRequests ?? 0) > 0 && performance.now() < deadline) {
    await Bun.sleep(50)
  }
  await app.stop()
})

const stopSchedules = await lifecycle.boot('schedules', async () => {
  const [{ recordServiceStart }, speedtest, router, exporter, retention] = await Promise.all([
    import('./services/service-start.js'),
    import('./services/speedtest-runner.js'),
    import('./services/router/scheduler.js'),
    import('./export/index.js'),
    import('./services/retention.js'),
  ])
  // Written before the schedulers, so a start that crashes on the way up is still
  // on record as a start — which is the shape a restart loop has.
  recordServiceStart('0.1.0')

  const speedtestCron = speedtest.startSpeedtestScheduler()
  // Read-only 10-minute router poll. Returns null (and says why) when no router
  // password is configured — the API must serve with or without it.
  const routerCron = router.startRouterPoller()
  // Off unless LINEWATCH_OTLP_ENDPOINT is set. Reads SQLite back rather than hooking
  // the writers, so nothing it does can fail or slow a write (src/export/).
  const exportTail = exporter.startExport()
  // Off unless LINEWATCH_RETENTION_DAYS is set; refuses until the backfill is done.
  const retentionCron = retention.startRetention()

  // Nothing new starts once the drain has begun. A run already in flight is not waited for:
  // it is cut off by the exit, exactly as a SIGTERM cut it off before the lifecycle.
  return () => {
    for (const cron of [speedtestCron, routerCron, retentionCron]) cron?.stop()
    exportTail?.stop()
  }
})
lifecycle.onDrain('schedules', stopSchedules)
lifecycle.onDrain('telemetry', () => telemetry.shutdown())
