# Bun 1.5 pilot: what the row recipe got wrong or missed here

- Premise: linewatch is no Linux image. It runs natively under launchd; the Dockerfile is rollback only, so its tag bump is built and proven nowhere.
- Unlisted: `AGENTS.md` said `make check` dies without `node_modules`. It never did here: `check` runs `bun install --frozen-lockfile` first. Only a script run on its own fails.
- Unnamed red: without `node_modules`, `bun check` reports TS2688 (`bun-types`) and TS6053 (`basalt-config` preset) and counts "1 dependency ... not installed" though none is. It exits 1, so no false green.
- Missed: no step walks `basalt-server`'s `MIGRATING.md` for the major. Walked here, 3.5.0 and 4.0.0: `basalt-config` is declared at the root, no code classifies database outage codes or uses `loggingLayer`, the gate scripts moved. Nothing else to change.
- Missed: the `uses:` sha in `check.yml` sits under a comment that dates it; the date moves with the sha.
- Missed: `bun-lib-advisory`'s close note as `factory issue show` prints it names no merge sha. It came from basalt-server's `git log`.
- Listed, nothing to change: `README.md:50` names no tool.
- `AGENTS.md` also named "four tool versions" of `basalt-config`; 2.0.0 compares only the tools a repo declares. A repo citing that count goes stale the same way.
- The flags held: `--minimum-release-age-excludes=@types/bun,bun-types` installed `bun-types@1.5.0`; a same-day `basalt-server` came through the repo's `bunfig.toml` exclude. A repo without that exclude needs it on the `basalt-*` adds too.
- Held without a config change: `bun lint` follows `extends` and the `overrides` of `.oxlintrc.json`, `bun fmt` reads `oxfmt.config.ts`, `bun check` reads `tsconfig.json`. Proven with one planted violation each, not only by a green run.
