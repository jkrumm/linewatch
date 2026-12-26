# src — Agent Instructions

Read this before changing the API, the store or the ingest under `src/`. The router poller
has its own file: [`services/router/AGENTS.md`](services/router/AGENTS.md).

- Bearer auth on the five routes that write to the historical record or to the
  line itself: `POST /api/probes`, `POST /api/interventions`, `POST
  /api/router/poll`, `POST /api/router/actions/reconnect` and `POST
  /api/router/actions/reboot`. `bearer({ guardedPrefixes })` in `app.ts` guards them before
  routing and parsing, so an unauthenticated request is refused with a 401 problem document and is never
  told the body schema; a handler never checks the token. `GUARDED_PREFIXES` there is the source of truth, and
  `app.test.ts` fails when a route with a write method or a `security` entry sits outside it: a new write route
  goes under a prefix. The last two routes carry a **second, independent gate**,
  `LINEWATCH_ROUTER_WRITE`, unset by default: the bearer stops someone else
  acting, the capability switch stops *us* — a bad deploy, a watchdog gone
  wrong, a test pointed at the wrong host. Everything
  else is open on the tailnet. The token is one plain value of at least
  32 characters without whitespace; a shorter one stops the boot.
- `config.ts` parses the environment with `basalt-server/env`: a wrong value stops the boot naming the
  variable (never the value), an empty one takes the default. Two settings stay lenient by design, the OTLP
  endpoint (export off) and the router poller's (`services/router/config.ts` never throws).
- A thrown error and a failed validation answer an RFC 9457 problem document (`app.ts`), and every one is logged once through the package's logger (`lib/log.ts`): a 5xx at error severity with its exception, a client error at warn with its status, method and path (no query, no body), both with the request's trace id (`/health` and the watchdog's and heartbeat's GET polls get no request span, so their records have none).
- Range reads **must** bucket in SQL.
  Never return raw rows for a long range — `probe_sample` grows ~4.2M rows/year.
- Outages are materialised on write by `services/outage-detector.ts`, not derived
  on read. Single-cycle blips are recorded honestly and filtered in the UI.
- `probe_cycle` records what each cycle measured **through** — default-route
  interface, path class, negotiated media/link speed/duplex, the NIC's
  *supported* ceiling (`link_max_mbit`, which is what tells a cable fault from a
  100 Mbit adapter), gateway, DHCP lease start, link-sampling coverage, NIC
  error counters. `on_home_line` is three-state: 1 / 0 / **null = unknown**. Never
  coalesce null to 1 on a read path, and never default an unparseable field to a
  plausible value; that fabrication is the exact bug the table exists to prevent.
  `ts` is UNIQUE so a spool replay is idempotent.
- `link_change` events are materialised on write, like outages — by the probe
  ingest when the host-side vantage changes, by the same ingest for each
  sub-cycle transition the collector's 1 Hz link sampler reports
  (`detail.source: "link-sampler"`, de-duplicated by an explicit ts+kind check
  because `event.ts` must never gain a unique index), and by the router poller
  from the carrier side and its firmware version. **1 Hz resolves transitions of ~2 s and longer: no
  recorded transition means none was observed above that resolution, never that
  the link was stable.** `intervention` is written by `POST /api/interventions`.
  All four `event` kinds are now written. `config_change` records app
  starts, so a deploy stops being indistinguishable from the router refusing to
  answer; `note` carries poller telemetry (non-clean polls only — a clean poll
  evidences itself in the rows it stored, and one note per poll would be 52k
  rows a year in the table the UI timeline reads).
- The two router action routes record who asked: no `x-linewatch-actor` header is
  `source: api` (a person at `make router-reconnect`, which opens the watchdog's
  human quiet period), `x-linewatch-actor: watchdog` is `source: watchdog` (the ladder's
  own call, which must not). A new automated caller of those routes sends the header.
  The watchdog and the heartbeat also send it on their GET reads (`watchdog`,
  `heartbeat`), which the API leaves out of its request spans (`POLLING_ACTORS`,
  `lib/actor.ts`); a new automated poller sends it too and is added to that list.
- `wifi_sample` records the radio every 10th cycle (5 min — `system_profiler
  SPAirPortDataType` costs 4.8 s median, so per-cycle is not affordable). Call
  it **an alternate radio path currently attached**, never "the standby path":
  the service order puts a cellular hotspot above Wi-Fi, and Wi-Fi is only the
  effective alternate because no cellular device is attached today. `ssid`,
  `bssid`, `mac`, `security`, `country_code`, neighbour rows and a stored `snr`
  are deliberately absent and must stay absent; the parser reads only the
  connected interface's `Current Network Information` block and stops at `Other
  Local Wi-Fi Networks`. `tx_rate_mbps` is a PHY/MCS rate, not throughput — no
  verdict may call the radio faster than the wire off it (measured: 9.99 ms RTT
  on Wi-Fi vs 5.24 ms on Ethernet).
- **Migrations run at module load, and the import order is load-bearing.**
  `src/db/client.ts` migrates as a side effect of being imported, not from a
  statement in `src/index.ts`: ES imports are evaluated before any statement in the
  importing module's body, so a `runMigrations()` call at the top of `index.ts`
  would still run *after* `services/outage-detector-instance.ts`, which queries at module
  scope. On a fresh database that ordering crashed the process with `no such table:
  outage`, and the test suite missed it because tests use a pre-migrated DB. Keep
  migration an invariant of importing the client. `index.ts` therefore imports the client
  in its `migrations` boot step and everything that queries (`app.ts`, the schedules) in
  the steps after it; `boot.test.ts` runs that order against a fresh database.
