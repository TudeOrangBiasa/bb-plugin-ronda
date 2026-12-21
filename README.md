# Ronda

Machine observability for BB. Ronda reads physical memory the way Activity
Monitor does, attributes it to process trees and BB threads, samples CPU, GPU,
disk, and network telemetry, probes your services over HTTP, and offers a
graded relief ladder before the machine starts paging.

![Ronda overview](screenshots/ronda-overview.png)

![Ronda telemetry](screenshots/ronda-telemetry.png)

## What you get

- **Memory pressure that matches reality**: reads `vm_stat` page classes on
  macOS and the corresponding Linux counters, then grades headroom, paging-in
  rate, compression, and kernel pressure independently. The worst signal wins.
- **Per-thread attribution**: groups processes by process tree and matches them
  to BB threads through worktree paths and argv, so you see which conversation
  is holding memory rather than a wall of `node` rows.
- **Live telemetry**: CPU, GPU and iGPU activity, temperatures, disk throughput,
  network throughput, memory history, and headroom sparklines.
- **Service monitors**: user-defined HTTP(S) probes with 24-hour uptime and
  latency history, rendered in the panel and on the status page.
- **Prometheus export**: token-protected `GET /metrics` in text exposition
  0.0.4 format; a readable `GET /status` HTML page for local operators.
- **Graded relief ladder**: throttle BB concurrency, ask the hungriest threads
  to release memory, stop disposable processes, or escalate to an agent. Every
  rung is off by default.
- **Multi-machine support**: switch between the local machine and enrolled BB
  hosts from the panel or with `--machine`.
- **Agent tools and skill**: `ronda_status`, `ronda_plan`, `ronda_relieve`,
  plus a bundled skill so an agent can diagnose a killed build or a crawling
  machine without guessing.
- **CLI**: `bb ronda status|top|plan|relieve|log|restore|export-metrics`.

## Install

```sh
bb plugin install git:https://github.com/TudeOrangBiasa/bb-plugin-ronda --yes
```

From a local clone:

```sh
npm ci
npm run build
bb plugin install . --yes
```

Requires BB `>=0.46` and Plugin SDK `>=0.6.37`.

## The panel

Ronda adds a navigation-rail entry with a small memory-used badge and a
**Ronda** panel with these tabs:

- **Overview**: pressure banner, memory classes, headroom, swap, temperatures,
  and the headroom history chart.
- **Threads**: memory consumers grouped by BB thread.
- **Services**: HTTP monitors, state, latency, and 24-hour uptime.
- **Relief**: safety ladder, plan candidates, refusals, and log.
- **Activity**: recent guard actions.
- **Settings**: thresholds, protected ports, exempt patterns, and per-rung
  switches.

The sidebar badge shows the current RAM-used percentage and changes tone as
pressure rises.

## Safety boundary

Only headless browsers, dev servers, test runners, and build tools are ever
relief candidates, and only when nothing can still be waiting on them (in
practice, orphaned processes). The one exception is a headless browser idle at
zero CPU for the configured window.

Refused by construction: agents, BB itself, editors, interactive browsers,
containers, system processes, other users' processes, processes younger than
one minute, anything on a protected port, anything matching exempt patterns,
and anything Ronda cannot confidently classify.

`ronda_relieve` accepts only IDs minted by `ronda_plan` and re-derives each
target from a freshly read process table immediately before signalling it.

## CLI

```sh
bb ronda status [--machine <name|hostId>] [--json]
bb ronda top [--limit 20] [--machine <name|hostId>] [--json]
bb ronda plan [--refresh] [--json]
bb ronda relieve [--id <id>]... [--safe] [--yes] [--json]
bb ronda log [--limit 20] [--json]
bb ronda restore
bb ronda export-metrics
```

`relieve` is a dry run unless `--yes` is passed. `restore` lifts a BB
concurrency throttle applied by the guard.

## Agent tools

| Tool | Purpose |
| --- | --- |
| `ronda_status` | Current pressure, headroom, paging rate, telemetry, and largest consumers |
| `ronda_plan` | Relief candidates with IDs, risk grades, and refusals with reasons |
| `ronda_relieve` | Free memory from plan IDs, dry-run by default |

## Settings

```sh
bb plugin config ronda
```

| Key | Default | Meaning |
| --- | --- | --- |
| `watchPercent` | `75` | Start watching memory at this used percentage |
| `warnPercent` | `85` | Warn threshold |
| `criticalPercent` | `92` | Critical threshold |
| `minHeadroomGb` | `3` | Minimum headroom in GB |
| `swapRateMbPerMin` | `200` | Warn when paging in faster than this |
| `sampleSeconds` | `10` | Background sampling interval |
| `goCore` | `true` | Use the bundled Go core |
| `autoRelieve` | `off` | Automatic relief mode: `off`, `safe`, or `aggressive` |
| `protectedPorts` | empty | Ports or ranges never to touch |
| `exemptPatterns` | empty | Process patterns never to touch |
| `idleMinutes` | `10` | Idle window before a process may be idle-safe |
| `throttleFleet` | `false` | Lower BB concurrency before stopping anything |
| `throttleLimit` | `6` | Concurrency limit while throttled |
| `steerThreads` | `false` | Ask running threads to release memory |
| `agentEscalation` | `false` | Hand a critical plan to an agent |
| `escalationProject` | unset | Project used for escalation threads |

## HTTP routes

Mounted by the BB plugin HTTP router:

- `GET /api/v1/plugins/ronda/http/metrics`: Prometheus text exposition, token
  auth. Pass `x-bb-plugin-token: $(bb plugin token ronda)` or `?token=`.
- `GET /api/v1/plugins/ronda/http/status`: read-only HTML status page, local
  auth.

Both render existing store state without triggering a sample or probe.

## Architecture and tech stack

- **Frontend**: React 19, TypeScript strict, BB Plugin SDK app APIs, a
  declarative UI spec renderer (`lib/ui-spec.ts`, `lib/ui-builder.ts`,
  `components/genui-renderer.tsx`), Tailwind, Hugeicons.
- **Backend**: TypeScript on the BB Plugin SDK, SQLite via BB plugin storage,
  Zod contracts, background guard service, HTTP routes.
- **Host daemon**: `host.ts` runs on the enrolled machine, extracts and
  verifies the embedded native core, and serves sampling, process
  classification, and relief RPCs.
- **Go core**: `go/ronda-core` implements memory, CPU, temperature, disk, I/O,
  process grouping, policy, and pressure logic. `lib/gocore.ts` spawns it with
  bounded I/O and falls back to TypeScript twins on failure.
- **Tests**: Node's built-in test runner (`test/*.test.mjs`) covering memory
  fixtures, authorization, cadence, monitors, metrics, plan, dashboard, and UI
  schemas; Go tests under `go/ronda-core`.

## Development

See [docs/SETUP.md](docs/SETUP.md) for BB and Instabox setup.

```sh
npm ci
npm run typecheck
npm test
sh scripts/build-go.sh          # host core
sh scripts/build-go-darwin.sh   # macOS host binary assets
npm run build
bb plugin install . --yes
```

`bb plugin dev .` rebuilds and reloads on change. Follow logs with
`bb plugin logs ronda -f`.

## Credits and license

Ronda is based on
[bb-plugin-ballast](https://github.com/braedonsaunders/bb-plugin-ballast) by
Braedon Saunders (MIT), renamed from Observe. This fork adds the multi-metric
telemetry dashboard, persisted history, service monitors, Prometheus export,
status page, multi-machine switching, and UI spec rendering. See
[CREDITS.md](CREDITS.md).

[MIT](LICENSE)
