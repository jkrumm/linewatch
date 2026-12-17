---
product: linewatch
title: Self-healing after the 2026-12-16 outage
appetite: {usd: 15, days: 3}
decided:
  - {date: '2026-12-16', words: "It's very, very insanely important that we are self healing"}
  - {date: '2026-12-17', words: "They are very important, so please just fill them."}
---

# Self-healing after the 2026-12-16 outage

**Destination.** A WAN outage in which the router stays reachable on the LAN opens the watchdog's ladder within two ticks, the
heartbeat never reports such a line as up, and the next outage of this kind names its cause in the record.

**What happened.** On 2026-12-16 the router lost its WAN from 22:51:00 to 22:56:27 UTC, most likely for a firmware update
(800.0.22 before, 800.0.23 after), and kept answering on the LAN. The collector's WAN pings ran past their deadline and were
dropped as unmeasured, the last WAN samples stayed in `GET /api/status` and read as current, and the watchdog classed the
disagreement with its own probe as healthy. The owner power-cycled the router by hand.

**Bounds.** No change to rung timing, the reboot budget, the latch or the arming switches. An unmeasured ping stays unmeasured.
