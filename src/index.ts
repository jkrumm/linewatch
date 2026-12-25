import { createLifecycle, drainListener } from 'basalt-server/lifecycle'
import { startTelemetry } from 'basalt-server/telemetry'

const lifecycle = createLifecycle({ version: process.env['LINEWATCH_SHA']?.trim() })

// Each step imports what it needs instead of the top of the file: the order below is the boot
// order, and a static import would run a module (and the migration, see db/client.ts) before it.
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
// Last, so it still sends what the other drain steps recorded, and registered here so a
// failed boot is sent too.
lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })

// Importing the db client migrates the schema (see db/client.ts): the import is the migration,
// and it has to run before anything that queries at module scope.
await lifecycle.boot('migrations', () => import('./db/client.js'))

const app = await lifecycle.boot('composition', async () =>
  (await import('./app.js')).createApp({ health: () => lifecycle.health.response() }),
)

// Bun closes a request that is silent for 10 s by default. A reconnect is a login, a read and two
// writes before it answers, and the watchdog waits 30 s for it.
await lifecycle.boot('listener', () =>
  app.listen({ hostname: config.host, port: config.port, idleTimeout: 30 }),
)
console.log(`linewatch running on port ${config.port}`)

// The drain runs in the order of registration: the listener first, then the schedules; the
// telemetry flush above is `last`.
lifecycle.onDrain('listener', async () => {
  // Requests in flight get a bounded wait before the port closes, which is also what lets a
  // probe read the 503; what is still open after that is cut off.
  if (app.server) await drainListener(app.server)
  await app.stop(true)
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
  recordServiceStart(config.sha)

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
