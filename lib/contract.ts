/**
 * The wire contract between Ronda's server and its app bundle.
 *
 * Schemas live here rather than in `server.ts` so the CLI, the agent tools and
 * the React app all describe the same shapes. `app.tsx` imports only the
 * inferred types (`import type`), so zod never reaches the frontend bundle.
 */
import { z } from "zod";
import { validateMonitorUrl } from "./probes";
import { uiNodeSchema } from "./ui-spec";

/* ------------------------------------------------------------------ */
/* Pressure                                                            */
/* ------------------------------------------------------------------ */

export const PRESSURE_LEVELS = ["ok", "watch", "warn", "critical"] as const;
export const pressureLevelSchema = z.enum(PRESSURE_LEVELS);
export type PressureLevel = (typeof PRESSURE_LEVELS)[number];

/**
 * One memory reading, in the terms the operating system actually uses.
 *
 * Deliberately not "used / free". On a modern kernel that pair is meaningless:
 * this machine reports 61% free from `memory_pressure` while holding 5 GB of
 * swap and 6 GB of compressed pages. The fields below are the ones that decide
 * whether the next allocation costs a pointer bump or a page-in from disk.
 */
/**
 * Aggregate CPU counters from the first `cpu` line of /proc/stat
 * (Linux only; darwin reports percents via `top` and leaves this null).
 * Emitted on every Linux sample so the shim can store them and pass the
 * previous reading back on the next call: percents are deltas between
 * consecutive per-call spawns, never converter state in the binary.
 */
export const cpuCountersSchema = z.object({
  user: z.number(),
  nice: z.number(),
  system: z.number(),
  idle: z.number(),
  iowait: z.number(),
  irq: z.number(),
  softirq: z.number(),
  steal: z.number(),
});
export type CpuCounters = z.infer<typeof cpuCountersSchema>;

/**
 * Whole-machine CPU usage for one sample. Percent fields are numbers
 * rounded to 1 decimal, or null when not computable on this call (no
 * previous counters on the Linux delta path, backwards counters, or a
 * missing/unparseable `top` on darwin). `cpu` itself is OPTIONAL on the
 * sample so stored history rows and old payloads without it still
 * validate. Linux formulas: userPercent includes nice, systemPercent
 * is system+irq+softirq+steal, iowait counts as idle-side.
 */
export const cpuSampleSchema = z.object({
  usedPercent: z.number().nullable(),
  userPercent: z.number().nullable(),
  systemPercent: z.number().nullable(),
  idlePercent: z.number().nullable(),
  load1: z.number().nullable(),
  load5: z.number().nullable(),
  load15: z.number().nullable(),
  cores: z.number().nullable(),
  counters: cpuCountersSchema.nullable().optional(),
  /** Additive (Phase 4): iowait share of the counter delta window, percent. Null when not computable. */
  ioWaitPercent: z.number().nullable().optional(),
  /** Additive (Phase 4): mean scaling_cur_freq across online CPUs, MHz rounded. Null when no cpufreq/cpuinfo source. */
  avgFreqMHz: z.number().nullable().optional(),
});
export type CpuSample = z.infer<typeof cpuSampleSchema>;

/**
 * Temperature / thermal state for one sample. Additive and optional on the
 * sample so old payloads still validate. Linux fills cpu/gpu from hwmon
 * sensors (source names the sensor, e.g. "k10temp Tctl"); darwin has no
 * unprivileged Celsius sensor, so it fills thermalPressure and
 * cpuSpeedLimitPercent from `pmset -g therm` with source "pmset".
 */
export const tempSampleSchema = z.object({
  cpuCelsius: z.number().nullable(),
  gpuCelsius: z.number().nullable(),
  source: z.string().nullable(),
  thermalPressure: z.string().nullable().optional(),
  cpuSpeedLimitPercent: z.number().nullable().optional(),
  gpuBusyPercent: z.number().nullable().optional(),
  vcnBusyPercent: z.number().nullable().optional(),
  /** Additive (Phase 4): first hwmon fan*_input RPM. Absent/null when no fan sensor (incl. darwin). */
  fanRpm: z.number().nullable().optional(),
});
export type TempSample = z.infer<typeof tempSampleSchema>;

/**
 * Additive (Phase 4): one mounted filesystem from the Go core's statfs
 * sampling (Linux only). `freeBytes` is unprivileged free (Bfree), so
 * `usePercent` is 100*(1-free/total), guarded against a zero total.
 */
export const diskSampleSchema = z.object({
  path: z.string(),
  usePercent: z.number().nullable(),
  totalBytes: z.number(),
  freeBytes: z.number(),
});
export type DiskSample = z.infer<typeof diskSampleSchema>;

/**
 * Additive (Phase 5): cumulative bandwidth counters from the Go Linux core
 * (io.go): whole-disk sectors read/written times 512 from /proc/diskstats,
 * and rx/tx bytes summed over non-loopback interfaces from /proc/net/dev.
 * Each counter is null when its source was unavailable; the whole object
 * is absent/null on darwin and on the TS fallback (which fills nulls and
 * does not parse /proc).
 */
export const ioCountersSchema = z.object({
  diskReadBytesTotal: z.number().nullable(),
  diskWriteBytesTotal: z.number().nullable(),
  netRxBytesTotal: z.number().nullable(),
  netTxBytesTotal: z.number().nullable(),
});
export type IoCounters = z.infer<typeof ioCountersSchema>;

export const memorySampleSchema = z.object({
  atMs: z.number(),
  totalBytes: z.number(),
  /** Pages the kernel has on hand right now. Almost always small; that's fine. */
  freeBytes: z.number(),
  /** Anonymous, non-purgeable pages: the memory programs actually asked for. */
  appBytes: z.number(),
  /** Kernel and drivers. Cannot be compressed, swapped, or reclaimed. */
  wiredBytes: z.number(),
  /** Already squeezed. Cheap to read back, but it was RAM once. */
  compressedBytes: z.number(),
  /** Clean file pages. The kernel drops these for free under demand. */
  cachedFileBytes: z.number(),
  /** Allocated but discardable on request (caches that opted in). */
  purgeableBytes: z.number(),
  /**
   * What a new allocation can draw on before anything has to be compressed or
   * paged out: free + speculative + clean file cache + purgeable. The single
   * number worth alarming on.
   */
  headroomBytes: z.number(),
  /** appBytes + wiredBytes + compressedBytes — Activity Monitor's "Memory Used". */
  usedBytes: z.number(),
  swapTotalBytes: z.number(),
  swapUsedBytes: z.number(),
  /** Bytes/second paged in from swap since the previous sample. The thrash signal. */
  swapInRate: z.number(),
  swapOutRate: z.number(),
  /** Uncompressed bytes per byte of compressor. Above ~2 the compressor is working hard. */
  compressionRatio: z.number(),
  /**
   * The kernel's own verdict, when it exposes one: macOS
   * `kern.memorystatus_vm_pressure_level` (1 normal, 2 warn, 4 critical).
   * Null on platforms without it.
   */
  kernelPressure: z.enum(["normal", "warn", "critical"]).nullable(),
  /** Additive and optional: absent on samples recorded before CPU existed. */
  cpu: cpuSampleSchema.optional(),
  /** Additive and optional: absent on samples recorded before temp existed. */
  temp: tempSampleSchema.optional(),
  /**
   * Additive and optional (Phase 4): statfs disks for "/" and
   * "/mnt/storage" when present (Go Linux core). Null/absent on darwin
   * and on the TS fallback, which does not statfs.
   */
  disks: z.array(diskSampleSchema).nullable().optional(),
  /**
   * Additive and optional (Phase 5): cumulative IO counters (Go Linux
   * core). Rates are derived in lib/store.ts from successive samples at
   * record time; the sample itself only carries counters.
   */
  io: ioCountersSchema.nullable().optional(),
});
export type MemorySample = z.infer<typeof memorySampleSchema>;

export const thresholdsSchema = z.object({
  watchPercent: z.number(),
  warnPercent: z.number(),
  criticalPercent: z.number(),
  minHeadroomGb: z.number(),
  swapRateMbPerMin: z.number(),
});
export type Thresholds = z.infer<typeof thresholdsSchema>;

export const pressureSchema = z.object({
  sample: memorySampleSchema,
  level: pressureLevelSchema,
  /** Plain-language cause of the current level, for the alert banner. */
  reason: z.string(),
  /** Every signal that graded at or above `watch`, worst first. */
  signals: z.array(z.object({ level: pressureLevelSchema, detail: z.string() })),
  thresholds: thresholdsSchema,
});
export type Pressure = z.infer<typeof pressureSchema>;

/* ------------------------------------------------------------------ */
/* Consumers                                                           */
/* ------------------------------------------------------------------ */

/**
 * What a process *is*, which is what decides whether it can be killed.
 *
 * Classification is the whole safety model: a `browser-automation` tree is
 * disposable by definition, an `agent` is someone's work in progress, and
 * `system` is never a candidate no matter how much it holds.
 */
export const PROCESS_KINDS = [
  "agent",
  "bb",
  "browser-automation",
  "dev-server",
  "test-runner",
  "toolchain",
  "container",
  "browser",
  "editor",
  "system",
  "other",
] as const;
export const processKindSchema = z.enum(PROCESS_KINDS);
export type ProcessKind = (typeof PROCESS_KINDS)[number];

export const processSchema = z.object({
  pid: z.number(),
  ppid: z.number(),
  /** Resident set size. Shared pages are counted in every mapper; see `Consumer`. */
  rssBytes: z.number(),
  /** Seconds since the process started, from `ps etime`. */
  ageSeconds: z.number(),
  cpuPercent: z.number(),
  command: z.string(),
  /** argv[0]'s basename, for a short label. */
  name: z.string(),
  user: z.string(),
  kind: processKindSchema,
  /** The BB thread this process belongs to, when the path or argv says so. */
  threadId: z.string().nullable(),
  /** Dev-server port parsed out of argv, when there is one. */
  port: z.number().nullable(),
  /**
   * Additive (Phase 4): instantaneous CPU over a short two-snapshot
   * window (Go Linux core). Null/absent when not sampled (ps fallback,
   * darwin, second pass failed); never silently the lifetime average.
   */
  instantCpuPercent: z.number().nullable().optional(),
  /** Additive (Phase 4): executable was unlinked while running (/proc exe " (deleted)"). */
  deletedExe: z.boolean().optional(),
  /** Additive (Phase 4): first 12 hex of the docker container id from /proc/<pid>/cgroup, when any. */
  containerIdShort: z.string().nullable().optional(),
});
export type ProcessRow = z.infer<typeof processSchema>;

/**
 * A process tree rolled up to one row.
 *
 * Ranking individual PIDs is useless when a headless Chrome is 30 renderers
 * and a Next dev server forks a compiler: you get a list of identical `node`
 * rows that each look survivable. Grouping by tree root makes the real unit of
 * decision — "this browser", "this thread" — the thing you see and act on.
 */
export const consumerSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string(),
  kind: processKindSchema,
  bytes: z.number(),
  processCount: z.number(),
  rootPid: z.number(),
  /** The root's parent. `<= 1` means orphaned: nothing is waiting on it. */
  parentPid: z.number(),
  pids: z.array(z.number()),
  ageSeconds: z.number(),
  cpuPercent: z.number(),
  threadId: z.string().nullable(),
  threadTitle: z.string().nullable(),
  port: z.number().nullable(),
  /**
   * Additive (Phase 4): sum of member instantaneous CPU percents when at
   * least one member carried instant data, else null. Lifetime
   * `cpuPercent` above is unchanged.
   */
  instantCpuPercent: z.number().nullable().optional(),
  /** Additive (Phase 4): true when any member's executable was deleted while running. */
  deletedExe: z.boolean().optional(),
});
export type Consumer = z.infer<typeof consumerSchema>;

/* ------------------------------------------------------------------ */
/* Relief                                                              */
/* ------------------------------------------------------------------ */

export const RISKS = ["safe", "disruptive", "protected"] as const;
export const riskSchema = z.enum(RISKS);
export type Risk = (typeof RISKS)[number];

export const ACTIONS = ["terminate", "steer", "throttle", "escalate"] as const;
export const actionSchema = z.enum(ACTIONS);
export type Action = (typeof ACTIONS)[number];

/**
 * A proposed intervention, with an id that `relieve` will take.
 *
 * The id is the whole boundary. Nothing downstream of here accepts a PID from
 * a caller — an agent, the CLI and the panel all hand back ids Ronda minted
 * while building this plan, and each one is re-checked against the protected
 * list at the moment it is acted on.
 */
export const candidateSchema = z.object({
  id: z.string(),
  action: actionSchema,
  risk: riskSchema,
  label: z.string(),
  /** Why this is safe to do, in one line, for a human reading the plan. */
  rationale: z.string(),
  bytes: z.number(),
  pids: z.array(z.number()),
  kind: processKindSchema,
  threadId: z.string().nullable(),
  /** Set when the candidate is `protected`: what refused it. */
  refusal: z.string().nullable(),
});
export type Candidate = z.infer<typeof candidateSchema>;

export const planSchema = z.object({
  builtAtMs: z.number(),
  candidates: z.array(candidateSchema),
  /** Bytes the `safe` tier would return. The number the panel leads with. */
  safeBytes: z.number(),
  disruptiveBytes: z.number(),
});
export type Plan = z.infer<typeof planSchema>;

export const reliefItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  ok: z.boolean(),
  bytes: z.number(),
  detail: z.string(),
});
export type ReliefItem = z.infer<typeof reliefItemSchema>;

export const reliefResultSchema = z.object({
  dryRun: z.boolean(),
  succeeded: z.number(),
  failed: z.number(),
  bytesFreed: z.number(),
  items: z.array(reliefItemSchema),
});
export type ReliefResult = z.infer<typeof reliefResultSchema>;

/* ------------------------------------------------------------------ */
/* Activity log                                                        */
/* ------------------------------------------------------------------ */

export const guardEventSchema = z.object({
  id: z.number(),
  atMs: z.number(),
  level: pressureLevelSchema,
  headroomBytes: z.number(),
  usedFraction: z.number(),
  action: z.enum([
    "observed",
    "relieved",
    "steered",
    "throttled",
    "restored",
    "escalated",
    "suppressed",
    "monitor-down",
    "monitor-up",
  ]),
  detail: z.string(),
  bytesFreed: z.number(),
  threadId: z.string().nullable(),
});
export type GuardEvent = z.infer<typeof guardEventSchema>;

/* ------------------------------------------------------------------ */
/* Overview                                                            */
/* ------------------------------------------------------------------ */

export const historyPointSchema = z.object({
  atMs: z.number(),
  usedBytes: z.number(),
  headroomBytes: z.number(),
  swapUsedBytes: z.number(),
  compressedBytes: z.number(),
});
export type HistoryPoint = z.infer<typeof historyPointSchema>;

/**
 * One point of the in-memory dashboard history (server RAM only, cleared on
 * restart). Percent fields are 0-100; nulls break the sparkline rather than
 * being interpolated.
 */
export const dashboardPointSchema = z.object({
  atMs: z.number(),
  cpuUsedPercent: z.number().nullable(),
  memUsedPercent: z.number(),
  load1: z.number().nullable(),
  tempCelsius: z.number().nullable(),
  thermalPressure: z.string().nullable().optional(),
  gpuTempCelsius: z.number().nullable().optional(),
  gpuBusyPercent: z.number().nullable().optional(),
  vcnBusyPercent: z.number().nullable().optional(),
  /**
   * Additive (Phase 5): bytes/sec rates averaged over the guard interval
   * between successive samples (lib/store.ts metric_rates). Present on
   * points mapped from persisted metrics; absent on the in-memory ring
   * buffer, where no counter delta has been computed yet.
   */
  diskReadBps: z.number().nullable().optional(),
  diskWriteBps: z.number().nullable().optional(),
  netRxBps: z.number().nullable().optional(),
  netTxBps: z.number().nullable().optional(),
});
export type DashboardPoint = z.infer<typeof dashboardPointSchema>;

/**
 * One point of the persisted multi-range metrics series (metric_samples /
 * metric_rollups in lib/store.ts). Nulls are real gaps: a sensor that did
 * not answer on that sample, or load1/compressed on a rollup point, where
 * only averages and peaks survive. On rollup points headroomBytes is the
 * bucket minimum, the honest safety series (see Store.metricsHistory).
 */
export const metricPointSchema = z.object({
  atMs: z.number(),
  cpuUsedPercent: z.number().nullable(),
  memUsedPercent: z.number().nullable(),
  load1: z.number().nullable(),
  headroomBytes: z.number().nullable(),
  swapUsedBytes: z.number().nullable(),
  compressedBytes: z.number().nullable(),
  cpuCelsius: z.number().nullable(),
  gpuCelsius: z.number().nullable(),
  gpuBusyPercent: z.number().nullable(),
  vcnBusyPercent: z.number().nullable(),
  /**
   * Additive (Phase 4) extras from metric_extras (lib/store.ts): present
   * on raw points, null on rollup points and for samples older than the
   * 48h extras retention.
   */
  ioWaitPercent: z.number().nullable().optional(),
  avgFreqMHz: z.number().nullable().optional(),
  fanRpm: z.number().nullable().optional(),
  diskRootUsePercent: z.number().nullable().optional(),
  diskStorageUsePercent: z.number().nullable().optional(),
  /**
   * Additive (Phase 5) rates from metric_rates (lib/store.ts): averaged
   * into raw buckets, null on rollup points (rates are not rolled up in
   * this slice) and null when the counter delta was not computable
   * (first sample, counter reset, missing source).
   */
  diskReadBps: z.number().nullable().optional(),
  diskWriteBps: z.number().nullable().optional(),
  netRxBps: z.number().nullable().optional(),
  netTxBps: z.number().nullable().optional(),
});
export type MetricPoint = z.infer<typeof metricPointSchema>;

/** Bounded at the boundary: 1 minute to 30 days, at most 1000 points back. */
export const metricsHistoryInputSchema = z
  .object({
    machine: z.string().max(128).optional(),
    rangeMs: z.number().int().min(60_000).max(2_592_000_000),
    targetPoints: z.number().int().min(50).max(1000).optional(),
  })
  .strict();
export type MetricsHistoryInput = z.infer<typeof metricsHistoryInputSchema>;

export const metricsHistoryOutputSchema = z.object({
  points: z.array(metricPointSchema),
  resolutionMs: z.number(),
  // "merged" (Phase 2): ranges over 48h stitch the rollup segment
  // [start, now-48h) to the raw tail [now-48h, now] in one ascending series.
  source: z.enum(["raw", "rollup", "merged"]),
});
export type MetricsHistoryOutput = z.infer<typeof metricsHistoryOutputSchema>;

/** Which core produced a sample: local linux Go/TS, or remote darwin Go/TS via bb.host. */
export const samplingSourceSchema = z.enum(["go-linux", "ts-linux", "go-darwin", "ts-darwin"]);
export type SamplingSource = z.infer<typeof samplingSourceSchema>;

export const overviewSchema = z.object({
  pressure: pressureSchema,
  consumers: z.array(consumerSchema),
  threads: z.array(consumerSchema),
  /** Totals per kind, for the "where it went" band. */
  byKind: z.array(z.object({ kind: processKindSchema, bytes: z.number(), count: z.number() })),
  history: z.array(historyPointSchema),
  events: z.array(guardEventSchema),
  plan: planSchema.nullable(),
  /** True when agent escalation is on but no project has been chosen yet. */
  escalationUnconfigured: z.boolean(),
  hostname: z.string(),
  /**
   * Machine this overview describes: "local" or an enrolled host id.
   * Optional for tolerance of older payloads; the panel ships with the
   * server that emits it. Remote overviews carry plan:null (relief is
   * local-only) plus empty local history/events.
   */
  machine: z.string().optional(),
  machineName: z.string().optional(),
  samplingSource: samplingSourceSchema.optional(),
});
export type Overview = z.infer<typeof overviewSchema>;

/**
 * One entry in the panel machine switcher. The local entry is always
 * first with id "local"; enrolled hosts follow, connected or not, with
 * `reachable` reflecting the SDK host status at list time.
 */
export const machineRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  local: z.boolean(),
  reachable: z.boolean().optional(),
  status: z.string().optional(),
});
export type MachineRef = z.infer<typeof machineRefSchema>;

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

export const AUTO_RELIEVE = ["off", "safe", "aggressive"] as const;
export const autoRelieveSchema = z.enum(AUTO_RELIEVE);
export type AutoRelieve = (typeof AUTO_RELIEVE)[number];

export const configSchema = z.object({
  thresholds: thresholdsSchema,
  sampleSeconds: z.number(),
  /** Ports whose listener is never touched. Empty by default, by design. */
  protectedPorts: z.string(),
  exemptPatterns: z.string(),
  idleMinutes: z.number(),
  autoRelieve: autoRelieveSchema,
  throttleFleet: z.boolean(),
  throttleLimit: z.number(),
  steerThreads: z.boolean(),
  agentEscalation: z.boolean(),
  escalationProjectId: z.string().nullable(),
  /** Set while a throttle is in force, so the panel can offer to undo it. */
  throttledFrom: z.number().nullable(),
});
export type Config = z.infer<typeof configSchema>;

export const configPatchSchema = z
  .object({
    thresholds: thresholdsSchema.partial().optional(),
    sampleSeconds: z.number().min(5).max(600).optional(),
    protectedPorts: z.string().max(2000).optional(),
    exemptPatterns: z.string().max(8000).optional(),
    idleMinutes: z.number().min(1).max(1440).optional(),
    autoRelieve: autoRelieveSchema.optional(),
    throttleFleet: z.boolean().optional(),
    throttleLimit: z.number().min(1).max(256).optional(),
    steerThreads: z.boolean().optional(),
    agentEscalation: z.boolean().optional(),
    escalationProjectId: z.string().nullable().optional(),
  })
  .strict();
export type ConfigPatch = z.infer<typeof configPatchSchema>;

export const projectRefSchema = z.object({ id: z.string(), name: z.string() });
export type ProjectRef = z.infer<typeof projectRefSchema>;

/* ------------------------------------------------------------------ */
/* Service monitors (Phase 2)                                          */
/* ------------------------------------------------------------------ */

/**
 * One uptime monitor: a user-supplied HTTP(S) target the local guard probes
 * on its own cadence. Monitors are local-host probes only: the RPCs below
 * take no machine parameter, and the panel disables the Services tab
 * actions when a remote machine is selected. Booleans ride the wire as
 * booleans; the store keeps 0/1 integers.
 */
export const monitorSchema = z.object({
  id: z.number(),
  name: z.string(),
  url: z.string(),
  intervalSec: z.number(),
  expectedMin: z.number(),
  expectedMax: z.number(),
  timeoutSec: z.number(),
  enabled: z.boolean(),
  createdAtMs: z.number(),
  lastStatusCode: z.number().nullable(),
  lastLatencyMs: z.number().nullable(),
  lastOk: z.boolean().nullable(),
  consecutiveFailures: z.number(),
  downSinceMs: z.number().nullable(),
});
export type Monitor = z.infer<typeof monitorSchema>;

export const probeResultSchema = z.object({
  id: z.number(),
  monitorId: z.number(),
  atMs: z.number(),
  ok: z.boolean(),
  statusCode: z.number().nullable(),
  latencyMs: z.number().nullable(),
  error: z.string().nullable(),
});
export type ProbeResult = z.infer<typeof probeResultSchema>;

/**
 * Derived display state. "down" requires at least two consecutive failures
 * (the transition rule in Store.recordProbeResult); a single failure reddens
 * the strip and clears lastOk but the state stays "pending" until the
 * second consecutive failure confirms it.
 */
export const monitorStateSchema = z.enum(["paused", "down", "up", "pending"]);
export type MonitorState = z.infer<typeof monitorStateSchema>;

/** One strip bucket: ok=false if any probe in the bucket failed, true if any probe ran and none failed, null if none ran. */
export const monitorStripPointSchema = z.object({
  atMs: z.number(),
  ok: z.boolean().nullable(),
});
export type MonitorStripPoint = z.infer<typeof monitorStripPointSchema>;

export const monitorWithUptimeSchema = z.object({
  monitor: monitorSchema,
  state: monitorStateSchema,
  uptime24h: z.number().nullable(),
  uptime7d: z.number().nullable(),
  /** Exactly 60 buckets over the last 24h, oldest first. */
  strip60: z.array(monitorStripPointSchema),
  /**
   * Additive (Phase 3): exactly 90 buckets of 1 day over the last 90 days,
   * oldest first, same ok semantics as strip60. Optional so older payloads
   * and callers that do not need the long strip still validate.
   */
  strip90: z.array(monitorStripPointSchema).optional(),
  lastLatencyMs: z.number().nullable(),
  lastCheckedAtMs: z.number().nullable(),
  /** Latest probe error text (network failures), null when the last probe got an HTTP response. */
  lastError: z.string().nullable().optional(),
});
export type MonitorWithUptime = z.infer<typeof monitorWithUptimeSchema>;

/** At most 50 monitors exist at once; the store enforces the cap again. */
export const MONITOR_MAX_COUNT = 50;

export const monitorUpsertInputSchema = z
  .object({
    id: z.number().int().positive().optional(),
    name: z.string().trim().min(1).max(80),
    url: z
      .string()
      .trim()
      .min(1)
      .refine((value) => validateMonitorUrl(value) === null, {
        message: "Monitor URL must be a valid http(s) URL without embedded credentials.",
      }),
    intervalSec: z.number().int().min(30).max(3600).optional(),
    expectedMin: z.number().int().min(100).max(599).optional(),
    expectedMax: z.number().int().min(100).max(599).optional(),
    timeoutSec: z.number().int().min(2).max(60).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.expectedMin === undefined ||
      value.expectedMax === undefined ||
      value.expectedMin <= value.expectedMax,
    { message: "expectedMin must be less than or equal to expectedMax." },
  );
export type MonitorUpsertInput = z.infer<typeof monitorUpsertInputSchema>;

export const monitorsListOutputSchema = z.object({
  monitors: z.array(monitorWithUptimeSchema),
});
export type MonitorsListOutput = z.infer<typeof monitorsListOutputSchema>;

export const monitorsUpsertOutputSchema = z.object({ monitor: monitorSchema });
export type MonitorsUpsertOutput = z.infer<typeof monitorsUpsertOutputSchema>;

export const monitorsDeleteInputSchema = z.object({ id: z.number().int().positive() }).strict();
export type MonitorsDeleteInput = z.infer<typeof monitorsDeleteInputSchema>;

export const monitorsDeleteOutputSchema = z.object({ deleted: z.boolean() });
export type MonitorsDeleteOutput = z.infer<typeof monitorsDeleteOutputSchema>;

export const monitorsToggleInputSchema = z
  .object({ id: z.number().int().positive(), enabled: z.boolean() })
  .strict();
export type MonitorsToggleInput = z.infer<typeof monitorsToggleInputSchema>;

export const monitorsToggleOutputSchema = z.object({ monitor: monitorSchema });
export type MonitorsToggleOutput = z.infer<typeof monitorsToggleOutputSchema>;

/* ------------------------------------------------------------------ */
/* RPC                                                                 */
/* ------------------------------------------------------------------ */

/** Panel machine selector input: machine omitted (or "local") means this machine. */
export const machineInputSchema = z
  .object({ machine: z.string().optional() })
  .strict();

/**
 * Older app generations call pressure/overview/history with a null input
 * instead of {}. Null is accepted here and is equivalent to {} (handlers
 * read `input?.machine`); non-object non-null inputs still fail.
 */
export const machineInputOrNullSchema = machineInputSchema.nullish();

export const rpcShape = {
  config: { input: z.null(), output: configSchema },
  configSet: { input: configPatchSchema, output: configSchema },
  projects: { input: z.null(), output: z.object({ projects: z.array(projectRefSchema) }) },
  machines: {
    input: z.object({}).strict().nullish(),
    output: z.object({ machines: z.array(machineRefSchema) }),
  },
  overview: { input: machineInputOrNullSchema, output: overviewSchema },
  pressure: { input: machineInputOrNullSchema, output: pressureSchema },
  history: {
    input: machineInputOrNullSchema,
    output: z.object({
      points: z.array(dashboardPointSchema),
      machine: z.string(),
      samplingSource: samplingSourceSchema.optional(),
    }),
  },
  metricsHistory: { input: metricsHistoryInputSchema, output: metricsHistoryOutputSchema },
  // Service monitors (Phase 2). Local-host probes only: no machine input,
  // the store is always this machine's, whatever the panel is viewing.
  monitorsList: { input: z.object({}).strict(), output: monitorsListOutputSchema },
  monitorsUpsert: { input: monitorUpsertInputSchema, output: monitorsUpsertOutputSchema },
  monitorsDelete: { input: monitorsDeleteInputSchema, output: monitorsDeleteOutputSchema },
  monitorsToggle: { input: monitorsToggleInputSchema, output: monitorsToggleOutputSchema },
  plan: {
    input: z.object({ force: z.boolean().optional() }).strict(),
    output: planSchema,
  },
  relieve: {
    input: z
      .object({ ids: z.array(z.string().min(1)).min(1).max(100), dryRun: z.boolean() })
      .strict(),
    output: reliefResultSchema,
  },
  escalate: {
    input: z.object({ note: z.string().optional() }).strict(),
    output: z.object({ threadId: z.string().nullable(), started: z.boolean(), message: z.string() }),
  },
  restoreThrottle: { input: z.null(), output: z.object({ ok: z.boolean(), message: z.string() }) },
  // Generative-UI spec (additive, read-only): a bounded server-built node tree
  // for the panel's observability tabs. Relief and Settings intentionally get
  // no uiSpec: their execution/saving paths stay handwritten React.
  uiSpec: {
    input: z
      .object({
        tab: z.enum(["overview", "threads", "services", "log"]),
        machine: z.string().max(128).optional(),
        rangeMs: z.number().int().min(60_000).max(2_592_000_000).optional(),
      })
      .strict(),
    output: z.object({ spec: uiNodeSchema, generatedAtMs: z.number() }),
  },
} as const;
