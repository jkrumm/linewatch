# collector — Agent Instructions

Read this before changing anything under `collector/`. The native collector, heartbeat and
watchdog are launchd agents; a change here reaches the mini through their `make *-setup`
targets, run from the main clone after a `git pull` (root [`AGENTS.md`](../AGENTS.md) §Deploy;
`app.ts` and the app's plist ship with `make deploy` instead). The whole-system picture is in the root [`AGENTS.md`](../AGENTS.md) (§Shape).

The target list and the bearer token have one owner, `src/lib/line-config.ts`, shared with the API server.
It takes no npm import: these processes run without `bun install`.

The collector POSTs batches with a bearer token and **spools to
`collector/spool.jsonl` on failure**, replaying on the next successful cycle. Do
not "simplify" the spool away — without it every redeploy writes a fake outage
into the record. The logic lives in `collector/spool.ts` (pure, tested): torn lines
and non-retryable 4xx batches (all but 401/408/429) go to `spool.rejected.jsonl`
instead of blocking the queue, and replay is capped at 200 entries per cycle.

**The watchdog is armed for the reconnect rung (2026-11-15) and the reboot rung (2026-11-22),
and its switches are load-bearing.** `LINEWATCH_WATCHDOG_ARMED` in the plist decides whether an authorised
rung is *performed*; without it the machine still walks the whole ladder and writes
notes, which is what shadow mode was. `LINEWATCH_WATCHDOG_REBOOT` is a separate switch
and is **on** since 2026-11-22: the reboot needs a line reading under 60 s old and, at a
10-minute poll cadence, two successful polls, so it waits on coverage ≥80%
(`docs/watchdog-spec.md` section 6 has the numbers). The reboot budget, the latch and
`make watchdog-disarm` are unchanged by it.
`LINEWATCH_ROUTER_WRITE` in the app's plist decides whether the executor
can reach the device at all, and the watchdog **reads that capability from
`GET /api/router` rather than assuming it** — the two processes are configured
separately, so guessing would make a shadow run report actions that never
happened. `make watchdog-readiness` measures the arming conditions;
`make watchdog-disarm` is the stand-down, one file, `touch`-able from a phone
in the seconds the link is up.

The ledger lives at `~/.local/state/linewatch/watchdog-state.json`, **never
beside `spool.jsonl`** — a `git clean` that reset the reboot budget and the
latch is the single failure that turns this into a reboot loop. An unreadable
ledger disarms rather than resets: an empty one has a full budget and no latch,
which is exactly the wrong reading after a crash. `decide()` takes `trusted` as
input; untrusted means no action, no ledger write, and a `down` push every tick. Every state transition lives
in `decide()`, not the runner, because the runner executes for real about once a
month and the tests are the only thing that exercises this monthly code daily.

**The record names the cause of an outage's end.** `refused` (the executor declined) is a ledger outcome apart from `not_executed`
(the switch is off) and turns the watchdog monitor `down` while it stands; a recovery is credited to an action only if one reached
the line, else it is `external` (gateway lost ≥30 s, no action of ours) or `self`; every ladder closes with one
`watchdog_outage_summary` note (`docs/watchdog-spec.md` §6). None of it touches rung timing or gates.
The watchdog's own probe all-down against a fresh record all-up (`partial`, healthy by design) is tracked in the ledger by
`decide()`: held `observeS`, it writes one `watchdog_sources_disagree` note and turns the watchdog monitor `down` until a source
changes (§6), and never authorises a rung.

**No reboot before a reconnect was offered.** The stored rung leaves `observe` only when the reconnect was sent, suppressed
in shadow mode, or held by a switch or a budget (`RECONNECT_HELD_BY`); a blocker that can pass keeps it there, past 900 s too.
An action the app was not listening for goes through `releaseUnsent`, not `recordOutcome`: it is no attempt (§6). Past 900 s an
unsent reconnect pages with the blocker `reconnect_unsent`.

**Both pushers are bounded; launchd never starts a second instance of a running
job, so one hung call silences a monitor for good** (dotfiles hit a 28 h freeze,
2026-11-06). The heartbeat runs under `jobrun --timeout 45 --every 60` (cadence 60 s;
API read 5 s and push 30 s sit inside it — a loaded Kuma host answers in 7–14 s; a killed run pushes nothing, and silence
is what Kuma alerts on). Its log bound survives jobrun's pipe via
`LINEWATCH_HEARTBEAT_LOG_VIA_JOBRUN=1`. A push Kuma did not accept exits **75**
(EX_TEMPFAIL): `jobs-grade` grades that `undelivered`, not the job failing; no push
URL (1) and crashes stay ordinary failures. The watchdog is a KeepAlive daemon, so
jobrun's deadline does not fit: every `ping` goes through `spawnBounded`
(`collector/bounded-spawn.ts`), and a tick past `LINEWATCH_WATCHDOG_TICK_DEADLINE_MS`
pushes `down` to its own monitor and exits for KeepAlive to restart. A new external
call in either pusher needs its own deadline, and the sum of a tick's bounds stays under that one:
the action timeout and the per-tick drain bounds are in `collector/watchdog-io.ts`. A failed API read keeps
the last capability and the last human intervention (`keepLastRead`), never a default.

**The probe is bounded the same way.** Each `ping` runs under `spawnBounded` with
`pingDeadlineMs` (count × interval + reply wait + 2 s); a killed ping is logged `ping.deadline` (with `seen`, `received` and the last 300 characters
of its output). The probe measures it from the lines it printed (`parsePartialPingOutput`: replies,
`Request timeout` lines, `sent` = sequence numbers seen) when at least 5 were seen, else the target is
unmeasured; a run over 5 s of wall time logs `ping.slow`. The collector's plist sets `ProcessType Interactive`: unset, launchd's throttling stretched every 20-packet ping from 3.9 s to 6.0-6.5 s (2026-12-19), half a second under the deadline. The watchdog's killed pings are still never parsed.
The probe and watchdog pings run with `-n`. Each cycle runs under `withDeadline` at one probe interval
(`collector/probe-deadline.ts`); a cycle past it is logged `cycle.deadline`, its signal is aborted, and
it stands down before touching the link sampler, so the next interval runs. `spawnBounded` is tested with
a real never-exiting `sleep`; `withDeadline` with a promise that never settles.
