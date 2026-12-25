/**
 * Ronda — backend.
 *
 * Structure mirrors the shape of the problem:
 *
 *   sample  →  grade  →  attribute  →  plan  →  intervene
 *
 * `sample` and `grade` live in lib/memory and lib/pressure; `attribute` in
 * lib/procs; `plan` and `intervene` in lib/relieve. What is left here is the
 * wiring: a background service that runs the loop, the escalation ladder that
 * decides how far to go, and the three faces the result wears — RPC for the
 * panel, tools for agents, and a CLI.
 *
 * The ladder is the interesting part. It climbs in order of what an action
 * costs: throttle (reversible, loses nothing) → steer (costs a turn) →
 * relieve (kills disposable processes) → escalate (hands the problem to an
 * agent). Each rung is independently switchable, and each has its own cooldown
 * so a machine that sits at critical for an hour does not get forty threads
 * spawned at it.
 */
import { exec } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname, platform } from "node:os";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  rpcShape,
  type Candidate,
  type Config as PanelConfig,
  type Consumer,
  type CpuCounters,
  type GuardEvent,
  type MachineRef,
  type Overview,
  type Plan,
  type Pressure,
  type PressureLevel,
  type ProcessRow,
  type SamplingSource,
  type Thresholds,
} from "./lib/contract";
import { sampleMemory, type RateCursor } from "./lib/memory";
import {
  GoCoreError,
  classifyGoCore,
  formatCpuCounters,
  goLiveGroupToRows,
  goProcessesToRows,
  goSampleToMemorySample,
  groupGoCore,
  liveGroupGoCore,
  sampleGoCore,
} from "./lib/gocore";
import { hostContract, type HostSampleOutput } from "./lib/host-contract";
import { DEFAULT_THRESHOLDS, evaluatePressure, usedFraction } from "./lib/pressure";
import {
  attributeByPath,
  groupByThread,
  groupConsumers,
  isComposerHelperTitle,
  readProcesses,
  stripHelperThreadConsumers,
  stripHelperThreadRows,
  totalsByKind,
} from "./lib/procs";
import { detectLocalHostId } from "./lib/machine-target";
import { DashboardHistory, dashboardPointFromMetricPoint } from "./lib/dashboard-history";
import { applyRelief, buildPlan, type RelieveConfig } from "./lib/relieve";
import {
  Store,
  MIGRATIONS,
  MONITOR_DOWN_THRESHOLD,
  MONITOR_ESCALATION_COOLDOWN_MS,
  MONITOR_ESCALATION_META_KEY,
  shouldEscalateMonitor,
} from "./lib/store";
import { probeOne } from "./lib/probes";
import {
  buildPrometheusExposition,
  prometheusMonitorFrom,
  prometheusSampleFromMemory,
  prometheusSampleFromMetricPoint,
  type PrometheusSample,
} from "./lib/prometheus";
import { renderStatusPage } from "./lib/status-page";
import { cadenceMs, parseLines, parsePorts } from "./lib/policy";
import {
  ellipsize,
  formatBytes,
  formatLocalStamp,
  formatPercent,
  formatRate,
  padBytes,
} from "./lib/format";
import { levelLabel } from "./lib/ui";
import {
  HISTORY_DEFAULT_RANGE_MS,
  buildActivitySpec,
  buildOverviewSpec,
  buildServicesSpec,
  buildThreadsSpec,
} from "./lib/ui-builder";
import type { UiNode } from "./lib/ui-spec";

export const rpcContract = defineRpcContract(rpcShape);

const run = promisify(exec);

const CHANNEL_PRESSURE = "pressure";
const CHANNEL_PLAN = "plan";

/** Long enough that a machine pinned at critical does not spawn a thread a minute. */
const ESCALATION_COOLDOWN_MS = 20 * 60_000;
const RELIEF_COOLDOWN_MS = 2 * 60_000;
const STEER_COOLDOWN_MS = 10 * 60_000;

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

interface Config {
  thresholds: Thresholds;
  sampleSeconds: number;
  /** Use the bundled read-only Go core when present; TypeScript otherwise. */
  goCore: boolean;
  relieve: RelieveConfig;
  autoRelieve: "off" | "safe" | "aggressive";
  throttleFleet: boolean;
  throttleLimit: number;
  steerThreads: boolean;
  agentEscalation: boolean;
  escalationProjectId: string | null;
}

/* ------------------------------------------------------------------ */
/* Rendering — shared by the CLI and the agent tools                   */
/* ------------------------------------------------------------------ */

function renderPressure(pressure: Pressure): string {
  const { sample } = pressure;
  const lines = [
    `Memory pressure: ${levelLabel(pressure.level).toUpperCase()} — ${pressure.reason}`,
    `  Total      ${padBytes(sample.totalBytes)}`,
    `  Used       ${padBytes(sample.usedBytes)}  (${formatPercent(usedFraction(sample), 1)})`,
    `    app      ${padBytes(sample.appBytes)}`,
    `    wired    ${padBytes(sample.wiredBytes)}`,
    `    compressed ${padBytes(sample.compressedBytes)}` +
      (sample.compressionRatio > 1 ? `  (${sample.compressionRatio.toFixed(1)}x)` : ""),
    `  Cached     ${padBytes(sample.cachedFileBytes)}  (reclaimable for free)`,
    `  Headroom   ${padBytes(sample.headroomBytes)}  before the machine has to page`,
    `  Swap       ${padBytes(sample.swapUsedBytes)} of ${formatBytes(sample.swapTotalBytes)}` +
      (sample.swapInRate > 0 ? `  paging in ${formatRate(sample.swapInRate)}` : ""),
    sample.cpu?.usedPercent !== null && sample.cpu?.usedPercent !== undefined
      ? `  CPU        ${sample.cpu.usedPercent.toFixed(1)}% used` +
        ` (user ${sample.cpu.userPercent?.toFixed(1) ?? "--"}% sys ${sample.cpu.systemPercent?.toFixed(1) ?? "--"}%` +
        `, load1 ${sample.cpu.load1?.toFixed(2) ?? "--"})`
      : `  CPU        --`,
  ];
  const temp = sample.temp;
  if (temp !== undefined && temp !== null) {
    if (temp.cpuCelsius !== null) {
      lines.push(
        `  Temp       CPU ${temp.cpuCelsius.toFixed(1)}°C` +
          (temp.source !== null ? ` (${temp.source})` : "") +
          (temp.gpuCelsius !== null ? ` GPU ${temp.gpuCelsius.toFixed(1)}°C` : ""),
      );
    } else if (
      (temp.thermalPressure !== null && temp.thermalPressure !== undefined) ||
      (temp.cpuSpeedLimitPercent !== null && temp.cpuSpeedLimitPercent !== undefined)
    ) {
      lines.push(
        `  Thermal    ${temp.thermalPressure ?? "--"}` +
          (temp.cpuSpeedLimitPercent !== null && temp.cpuSpeedLimitPercent !== undefined
            ? ` · speed ${temp.cpuSpeedLimitPercent}%`
            : ""),
      );
    }
  }
  if (pressure.signals.length > 1) {
    lines.push("  Signals:");
    for (const signal of pressure.signals) {
      lines.push(`    ${signal.level.padEnd(8)} ${signal.detail}`);
    }
  }
  return lines.join("\n");
}

function renderConsumers(title: string, consumers: readonly Consumer[], limit = 15): string {
  if (consumers.length === 0) return `${title}: nothing above the reporting floor.`;
  const lines = [`${title}:`];
  for (const consumer of consumers.slice(0, limit)) {
    const thread = consumer.threadTitle === null ? "" : `  [${ellipsize(consumer.threadTitle, 38)}]`;
    lines.push(
      `  ${padBytes(consumer.bytes)}  ${consumer.label.padEnd(30)} ` +
        `pid ${String(consumer.rootPid).padEnd(7)}${thread}`,
    );
  }
  return lines.join("\n");
}

function renderPlan(plan: Plan, options?: { verbose?: boolean }): string {
  const actionable = plan.candidates.filter((row) => row.risk !== "protected");
  if (actionable.length === 0) {
    return "Relief plan: nothing to do — no disposable processes and no thread worth steering.";
  }
  const lines = [
    `Relief plan: ${formatBytes(plan.safeBytes)} from safe candidates, ` +
      `${formatBytes(plan.disruptiveBytes)} more if you accept disruption.`,
  ];
  for (const candidate of plan.candidates) {
    if (candidate.risk === "protected" && options?.verbose !== true) continue;
    const size = candidate.action === "terminate" ? padBytes(candidate.bytes) : "        —";
    lines.push(`  ${size}  ${candidate.risk.padEnd(11)} ${candidate.id}`);
    lines.push(`             ${candidate.label} — ${candidate.rationale}`);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = new Store(db);

  /**
   * Typed client for this plugin's bb.host entry (host.ts, runs on the
   * enrolled target machine). Created in the factory per the SDK docs;
   * methods are only called from tool/CLI handlers, i.e. after plugin
   * registration has completed. No signals are declared, so there is
   * nothing to subscribe to.
   */
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });

  const settings = bb.settings.define({
    watchPercent: { type: "number", label: "Watch at (% of memory used)", default: DEFAULT_THRESHOLDS.watchPercent },
    warnPercent: { type: "number", label: "Warn at (% of memory used)", default: DEFAULT_THRESHOLDS.warnPercent },
    criticalPercent: { type: "number", label: "Critical at (% of memory used)", default: DEFAULT_THRESHOLDS.criticalPercent },
    minHeadroomGb: {
      type: "number",
      label: "Minimum headroom (GB)",
      default: DEFAULT_THRESHOLDS.minHeadroomGb,
    },
    swapRateMbPerMin: {
      type: "number",
      label: "Warn when paging in more than (MB/min)",
      default: DEFAULT_THRESHOLDS.swapRateMbPerMin,
    },
    sampleSeconds: { type: "number", label: "Sample every (seconds)", default: 10 },
    goCore: {
      type: "boolean",
      label: "Use the bundled Go core for sampling and process reads",
      default: true,
    },
    /**
     * Off by default, and it earned that.
     *
     * This shipped as "safe" and the first thing it did on a real machine was
     * terminate BB's own `esbuild --service` for idling at 0% CPU. The rule is
     * fixed and covered by tests, but a plugin that stops processes has to be
     * switched on deliberately: the cost of a wrong classification is someone
     * else's tooling, and nobody installs a memory monitor expecting it to
     * start killing things before they have looked at it once.
     */
    autoRelieve: {
      type: "select",
      label: "Automatically stop processes under pressure",
      options: ["off", "safe", "aggressive"],
      default: "off",
    },
    // Empty by default, and it must stay that way. A shipped port list is one
    // machine's conventions imposed on everyone else's.
    protectedPorts: {
      type: "string",
      label: "Ports to never touch (e.g. 3000, 8080-8090)",
      default: "",
    },
    exemptPatterns: {
      type: "string",
      label: "Never touch processes matching (one per line)",
      experimental_multiline: true,
      default: "",
    },
    idleMinutes: {
      type: "number",
      label: "Counts as idle after (minutes at no CPU)",
      default: 10,
    },
    throttleFleet: {
      type: "boolean",
      label: "Throttle BB concurrency before stopping anything",
      default: false,
    },
    throttleLimit: { type: "number", label: "Throttled concurrency limit", default: 6 },
    steerThreads: {
      type: "boolean",
      label: "Ask the hungriest threads to release memory",
      default: false,
    },
    /**
     * Off by default, like every other rung.
     *
     * Escalation destroys nothing, but it spawns a thread and spends tokens,
     * and doing that uninvited on a machine someone just installed a memory
     * monitor on is its own kind of surprise. It also cannot work until an
     * escalation project is chosen, so defaulting it on mostly produced a
     * banner and a log line saying it had been suppressed.
     */
    agentEscalation: {
      type: "boolean",
      label: "Hand the problem to an agent when critical",
      default: false,
    },
    escalationProject: { type: "project", label: "Project for escalation threads" },
  });

  async function readConfig(): Promise<Config> {
    const values = await settings.get();
    return {
      thresholds: {
        watchPercent: values.watchPercent,
        warnPercent: values.warnPercent,
        criticalPercent: values.criticalPercent,
        minHeadroomGb: values.minHeadroomGb,
        swapRateMbPerMin: values.swapRateMbPerMin,
      },
      sampleSeconds: Math.min(300, Math.max(5, values.sampleSeconds)),
      goCore: values.goCore !== false,
      relieve: {
        protectedPorts: parsePorts(values.protectedPorts),
        exemptPatterns: parseLines(values.exemptPatterns),
        idleSeconds: Math.max(60, values.idleMinutes * 60),
        protectedThreadIds: new Set<string>(),
      },
      autoRelieve:
        values.autoRelieve === "aggressive"
          ? "aggressive"
          : values.autoRelieve === "off"
            ? "off"
            : "safe",
      throttleFleet: values.throttleFleet,
      throttleLimit: Math.max(1, values.throttleLimit),
      steerThreads: values.steerThreads,
      agentEscalation: values.agentEscalation,
      escalationProjectId:
        typeof values.escalationProject === "string" && values.escalationProject !== ""
          ? values.escalationProject
          : null,
    };
  }

  /* ---------------- sampling ---------------- */

  let cursor: RateCursor | null = null;
  /**
   * Previous /proc/stat counters for the local CPU delta, owned here
   * exactly like the swap cursor: every Go/TS sample reply emits its
   * current counters, we store them, and the next call passes them
   * back with the elapsed window. Null until the first sample lands.
   */
  let prevCpuCounters: CpuCounters | null = null;
  let prevCpuAtMs = 0;
  /** Which local core answered the last real sample (for overview labels). */
  let lastLocalSamplingSource: SamplingSource = "go-linux";
  /**
   * Last reading, kept in memory for `contributeInstructions`.
   *
   * That callback is synchronous and runs on every thread start and turn
   * submit, so it cannot shell out to `vm_stat`. The guard already samples on a
   * timer; this makes its most recent answer readable without blocking a turn.
   */
  let lastPressure: Pressure | null = null;

  /**
   * Dashboard history ring buffers, server memory only. A restart clears
   * them (no DB writes); each fresh local/remote sample appends one point.
   */
  const dashboardHistory = new DashboardHistory();

  /**
   * Recent paging rates, for smoothing.
   *
   * Paging is bursty: a single ten-second delta swings between zero and
   * gigabytes-per-minute while the machine does one large read, and grading
   * that raw made the level flap between warn and critical every sample and
   * fill the activity log with transitions that described nothing. Averaging
   * the last few samples reports the trend, which is what the threshold is
   * really about.
   */
  const RATE_WINDOW = 3;
  const recentSwapIn: number[] = [];
  const recentSwapOut: number[] = [];

  function smooth(window: number[], value: number): number {
    window.push(value);
    if (window.length > RATE_WINDOW) window.shift();
    return window.reduce((sum, entry) => sum + entry, 0) / window.length;
  }

  /**
   * One Go-core fallback warning per plugin load, never per tick: the guard
   * samples on a timer, and a missing binary would otherwise spam the log
   * at cadence. The TypeScript core then serves every read until reload.
   */
  let goCoreWarned = false;
  function warnGoCoreOnce(cause: unknown): void {
    if (goCoreWarned) return;
    goCoreWarned = true;
    bb.log.warn(
      `ronda go core unavailable, using the TypeScript core: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  function noteGoCoreRecovered(): void {
    if (!goCoreWarned) return;
    goCoreWarned = false;
    bb.log.info("ronda go core recovered");
  }

  /** Current swap counters, for advancing the rate cursor across Go calls. */
  async function readSwapCounters(): Promise<{ swapInPages: number; swapOutPages: number } | null> {
    try {
      const text = await readFile("/proc/vmstat", "utf8");
      const counters = new Map<string, number>();
      for (const line of text.split("\n")) {
        const [key, value] = line.split(/\s+/);
        if (key !== undefined && value !== undefined) counters.set(key, Number(value));
      }
      return { swapInPages: counters.get("pswpin") ?? 0, swapOutPages: counters.get("pswpout") ?? 0 };
    } catch {
      return null;
    }
  }

  /**
   * Tier decision from the Go core: level, reason and signals come from the
   * binary (cadence and needsProcessTable are the same function of level the
   * guard already applies). The swap cursor is passed in and advanced here
   * because the Go sample output does not expose the raw counters; the
   * existing rate smoothing still applies to the sample the panel shows.
   */
  async function readPressureGo(config: Config): Promise<Pressure> {
    const nowMs = Date.now();
    const current = await readSwapCounters();
    const swapElapsedMs = cursor !== null ? nowMs - cursor.atMs : 0;
    const previous =
      cursor !== null && current !== null && swapElapsedMs > 0
        ? {
            swapInPages: cursor.swapInPages,
            swapOutPages: cursor.swapOutPages,
            elapsedMs: swapElapsedMs,
          }
        : null;
    const cpuElapsedMs = prevCpuCounters !== null ? nowMs - prevCpuAtMs : 0;
    const out = await sampleGoCore({
      sampleSeconds: config.sampleSeconds,
      thresholds: config.thresholds,
      previous,
      previousCpu:
        prevCpuCounters !== null && cpuElapsedMs > 0
          ? { counters: prevCpuCounters, elapsedMs: cpuElapsedMs }
          : null,
    });
    noteGoCoreRecovered();
    lastLocalSamplingSource = "go-linux";
    if (out.cpu?.counters !== null && out.cpu?.counters !== undefined) {
      prevCpuCounters = out.cpu.counters;
      prevCpuAtMs = out.atMs;
    }
    if (current !== null) {
      cursor = {
        atMs: out.atMs,
        swapInPages: current.swapInPages,
        swapOutPages: current.swapOutPages,
        pageSize: 4096,
        cpuCounters: prevCpuCounters,
      };
    }
    const sample = goSampleToMemorySample(out);
    const smoothed = {
      ...sample,
      swapInRate: smooth(recentSwapIn, sample.swapInRate),
      swapOutRate: smooth(recentSwapOut, sample.swapOutRate),
    };
    return {
      sample: smoothed,
      level: out.level,
      reason: out.reason,
      signals: out.signals.map((signal) => ({ level: signal.level, detail: signal.detail })),
      thresholds: config.thresholds,
    };
  }

  async function readPressure(config: Config, maxAgeMs = 0): Promise<Pressure> {
    // Serving a recent reading is not just a saving. Rates are deltas between
    // consecutive samples, so an extra out-of-band read — the sidebar chip
    // refreshing, say — would move the cursor forward and compute the paging
    // rate over a two-second window instead of the guard's interval, which is
    // where the worst of the spurious spikes came from.
    if (lastPressure !== null && Date.now() - lastPressure.sample.atMs < maxAgeMs) {
      return lastPressure;
    }
    if (config.goCore) {
      try {
        const pressure = await readPressureGo(config);
        lastPressure = pressure;
        dashboardHistory.append("local", pressure.sample, lastLocalSamplingSource);
        return pressure;
      } catch (cause) {
        // Any Go failure (missing binary included) falls back to the
        // TypeScript sample below; warn once per load, not per tick.
        warnGoCoreOnce(cause);
      }
    }
    const { sample, cursor: next } = await sampleMemory(cursor);
    cursor = next;
    lastLocalSamplingSource = platform() === "darwin" ? "ts-darwin" : "ts-linux";
    if (next.cpuCounters !== null && next.cpuCounters !== undefined) {
      prevCpuCounters = next.cpuCounters;
      prevCpuAtMs = sample.atMs;
    }
    const smoothed = {
      ...sample,
      swapInRate: smooth(recentSwapIn, sample.swapInRate),
      swapOutRate: smooth(recentSwapOut, sample.swapOutRate),
    };
    const pressure = evaluatePressure(smoothed, config.thresholds);
    lastPressure = pressure;
    dashboardHistory.append("local", pressure.sample, lastLocalSamplingSource);
    return pressure;
  }

  /**
   * Thread titles, for attribution — cached, because this is the expensive call.
   *
   * Listing threads goes over the SDK and returns every thread BB knows about;
   * on a machine that has run a few fleets that is a thousand rows. Thread
   * titles and worktree paths change on the order of minutes, and a name in a
   * label being a minute stale costs nothing, so this is cached well past the
   * sampling interval. Running it every ten seconds — which the first version
   * did — made the memory monitor one of the more expensive things on the
   * machine.
   */
  const THREAD_CACHE_MS = 120_000;
  let threadCache: {
    at: number;
    titles: Map<string, string>;
    pathsByThread: Array<{ threadId: string; path: string }>;
    helperThreadIds: Set<string>;
  } | null = null;

  async function readThreadTitles(): Promise<NonNullable<typeof threadCache>> {
    if (threadCache !== null && Date.now() - threadCache.at < THREAD_CACHE_MS) return threadCache;
    const titles = new Map<string, string>();
    const pathsByThread: Array<{ threadId: string; path: string }> = [];
    const helperThreadIds = new Set<string>();
    try {
      const threads = await bb.sdk.threads.list({ includeHidden: true, limit: 500 });
      for (const thread of threads) {
        // Machine-generated helper threads are excluded from both the
        // titles map and pathsByThread: they share the personal-workspace
        // path with every real thread there, and attributing by that path
        // captioned gigabytes of shared BB infrastructure as one helper.
        if (isComposerHelperTitle(thread.title) || isComposerHelperTitle(thread.titleFallback)) {
          helperThreadIds.add(thread.id);
          continue;
        }
        const title = thread.title ?? thread.titleFallback ?? thread.id;
        titles.set(thread.id, title);
        // Archived threads keep their title (argv attribution may still
        // resolve it) but their path must not claim rows: an archived
        // thread is not running anything. SDK list items expose
        // archivedAt (null while unarchived).
        if (thread.archivedAt !== null && thread.archivedAt !== undefined) continue;
        const path = thread.environmentPath;
        if (typeof path === "string" && path !== "") {
          pathsByThread.push({ threadId: thread.id, path });
        }
      }
    } catch (cause) {
      bb.log.warn(`could not list threads: ${cause instanceof Error ? cause.message : cause}`);
      // Serve the last good mapping rather than losing every label.
      if (threadCache !== null) return threadCache;
    }
    threadCache = { at: Date.now(), titles, pathsByThread, helperThreadIds };
    return threadCache;
  }

  /**
   * Ronda's own process tree: this process and its ancestors, and nothing else.
   *
   * Ancestors only, emphatically. The plugin runs inside the BB server, so
   * `process.pid` is the server — and *every* process any thread starts is a
   * descendant of it. An earlier version closed over descendants as well,
   * which protected the entire fleet from the plugin whose whole purpose is to
   * reclaim from the fleet: the plan came back with zero candidates and a
   * headless browser refused as "Ronda's own process tree".
   *
   * Nothing is lost by narrowing it. The processes Ronda itself spawns are
   * `ps` and `vm_stat`, which exit in milliseconds and are excluded by the
   * minimum-age rule long before they could be selected, and the BB app is
   * already unkillable by kind.
   */
  function selfPids(rows: readonly ProcessRow[]): Set<number> {
    const byPid = new Map(rows.map((row) => [row.pid, row] as const));
    const pids = new Set<number>([process.pid]);
    let current = byPid.get(process.pid);
    while (current !== undefined && current.ppid > 1 && !pids.has(current.ppid)) {
      pids.add(current.ppid);
      current = byPid.get(current.ppid);
    }
    return pids;
  }

  interface Snapshot {
    pressure: Pressure;
    rows: ProcessRow[];
    consumers: Consumer[];
    threads: Consumer[];
    selfPids: Set<number>;
    titles: Map<string, string>;
    /** Enrolled machine name ("local" snapshots: this host) + which core answered. */
    machineName?: string;
    machineId?: string;
    samplingSource?: SamplingSource;
  }

  /**
   * The expensive half of the loop, cached and de-duplicated.
   *
   * Reading and classifying the process table costs orders of magnitude more
   * than reading memory totals does, and a panel render fires `overview`,
   * `plan` and `pressure` within the same second. Without this, that is three
   * full `ps` invocations and three passes over a thousand processes to draw
   * one screen.
   *
   * `inFlight` matters as much as the TTL: concurrent callers join the
   * snapshot already running instead of starting their own.
   */
  const SNAPSHOT_TTL_MS = 4000;
  let snapshotCache: { at: number; value: Snapshot } | null = null;
  let snapshotInFlight: Promise<Snapshot> | null = null;

  /**
   * The process table, from the Go core when available. Rows are mapped into
   * the same `ProcessRow` shape the TypeScript `ps` read produces, so
   * grouping, attribution and planning downstream are unchanged; authorize()
   * still re-checks every candidate against a fresh snapshot at relieve
   * time, with all authorization logic in `lib/relieve.ts` (untouched).
   * Any Go failure falls back
   * to `readProcesses()` with the same one-warning-per-load rule.
   */
  async function readProcessRows(config: Config): Promise<ProcessRow[]> {
    if (config.goCore) {
      try {
        const rows = goProcessesToRows(await classifyGoCore());
        if (rows.length === 0) {
          throw new GoCoreError("ronda-core classify returned an empty process table");
        }
        return rows;
      } catch (cause) {
        warnGoCoreOnce(cause);
      }
    }
    return readProcesses();
  }

  async function snapshot(
    config: Config,
    maxAgeMs = SNAPSHOT_TTL_MS,
    sharedPressure?: Pressure,
  ): Promise<Snapshot> {
    if (snapshotCache !== null && Date.now() - snapshotCache.at < maxAgeMs) {
      return snapshotCache.value;
    }
    if (snapshotInFlight !== null) return snapshotInFlight;

    snapshotInFlight = (async () => {
      const [pressure, { titles, pathsByThread, helperThreadIds }] = await Promise.all([
        // The guard passes its tier-1 pressure so a non-ok tick does not
        // sample twice (see the tick call site); every other caller samples
        // here as before. SNAPSHOT_TTL_MS already serves a cached snapshot
        // (with its pressure) for 4 s on the default path.
        sharedPressure ?? readPressure(config),
        readThreadTitles(),
      ]);
      let rows: ProcessRow[] = [];
      let consumers: Consumer[] = [];
      let threads: Consumer[] = [];
      // Preferred Go path: one spawn classifies, attributes by path, and
      // groups (`classify --group`, catalog on stdin). Any failure there
      // (old binary without the flag included) warns once and falls back
      // to the slice-2 path: classify spawn + TS attributeByPath + group
      // spawn. totalsByKind stays TypeScript over whichever consumers were
      // chosen (cheap sum, overview path only).
      let liveGrouped = false;
      if (config.goCore) {
        try {
          const grouped = await liveGroupGoCore(titles, pathsByThread);
          const mapped = goLiveGroupToRows(grouped);
          if (
            mapped.length === 0 ||
            !Array.isArray(grouped.consumers) ||
            !Array.isArray(grouped.threads)
          ) {
            throw new GoCoreError(
              "ronda-core classify --group returned an empty or incomplete process table",
            );
          }
          // Belt: argv-carried helper ids survived filtering above (the Go
          // side never saw their titles), so null them at snapshot time.
          rows = stripHelperThreadRows(mapped, helperThreadIds);
          consumers = stripHelperThreadConsumers(grouped.consumers, helperThreadIds);
          threads = grouped.threads.filter(
            (consumer) => consumer.threadId === null || !helperThreadIds.has(consumer.threadId),
          );
          liveGrouped = true;
          noteGoCoreRecovered();
        } catch (cause) {
          warnGoCoreOnce(cause);
        }
      }
      if (!liveGrouped) {
        const rawRows = await readProcessRows(config);
        rows = stripHelperThreadRows(attributeByPath(rawRows, pathsByThread), helperThreadIds);
        if (config.goCore) {
          try {
            const grouped = await groupGoCore(rows, titles);
            consumers = grouped.consumers;
            threads = grouped.threads;
          } catch (cause) {
            warnGoCoreOnce(cause);
            consumers = groupConsumers(rows, titles);
            threads = groupByThread(consumers, titles);
          }
        } else {
          consumers = groupConsumers(rows, titles);
          threads = groupByThread(consumers, titles);
        }
      }
      const value: Snapshot = {
        pressure,
        rows,
        consumers,
        threads,
        selfPids: selfPids(rows),
        titles,
        machineName: hostname(),
        machineId: "local",
        samplingSource: lastLocalSamplingSource,
      };
      snapshotCache = { at: Date.now(), value };
      return value;
    })();

    try {
      return await snapshotInFlight;
    } finally {
      snapshotInFlight = null;
    }
  }

  /* ------------- remote (enrolled machine) sampling ------------- */

  /**
   * Resolve a user-supplied machine selector (enrolled host id or machine
   * name, exact then case-insensitive) to a host id via the SDK hosts
   * list. Throws a named error when nothing (or ambiguously many) match;
   * callers surface it rather than silently sampling the local machine.
   */
  async function resolveMachineHostId(
    machine: string,
  ): Promise<{ hostId: string; name: string; local: boolean }> {
    const hosts = await bb.sdk.hosts.list();
    // The SDK exposes no self/local marker on Host (see lib/machine-target);
    // detect this server machine within the enrolled list so a named-local
    // request (--machine homelab) routes to the LOCAL path instead of a
    // bb.host round-trip to this same machine labelled remote/"ts-darwin".
    const localHostId = detectLocalHostId(hosts, hostname());
    const withLocal = (host: { id: string; name: string }) => ({
      hostId: host.id,
      name: host.name,
      local: host.id === localHostId,
    });
    const wanted = machine.trim();
    const byId = hosts.find((host) => host.id === wanted);
    if (byId !== undefined) return withLocal(byId);
    const exact = hosts.filter((host) => host.name === wanted);
    const matches =
      exact.length > 0
        ? exact
        : hosts.filter((host) => host.name.toLowerCase() === wanted.toLowerCase());
    if (matches.length === 1) return withLocal(matches[0]);
    if (matches.length === 0) {
      const known = hosts.map((host) => host.name).join(", ");
      throw new Error(
        `No enrolled machine named "${machine}". Known machines: ${known === "" ? "(none)" : known}.`,
      );
    }
    throw new Error(`Machine name "${machine}" is ambiguous; pass a host id instead.`);
  }

  /**
   * Panel machine switcher list: this machine first (labelled with the
   * real server hostname), then every enrolled host via the same SDK
   * list resolution uses, connected or not. Unreachable hosts stay
   * selectable so the user sees the named remote error instead of a
   * silently missing Mac; `reachable` carries the SDK status.
   */
  async function listMachines(): Promise<MachineRef[]> {
    const local: MachineRef = {
      id: "local",
      name: `This machine (${hostname()})`,
      local: true,
      reachable: true,
      status: "connected",
    };
    try {
      const hosts = await bb.sdk.hosts.list();
      // The enrolled entry for this server machine is the synthetic local
      // entry above; listing it again would offer the same machine twice,
      // once mislabelled as remote (see detectLocalHostId).
      const localHostId = detectLocalHostId(hosts, hostname());
      return [
        local,
        ...hosts
          .filter((host) => host.id !== localHostId)
          .map((host) => ({
          id: host.id,
          name: host.name,
          local: false,
          reachable: host.status === "connected",
          status: host.status,
        })),
      ];
    } catch (cause) {
      bb.log.warn(
        `could not list enrolled machines: ${cause instanceof Error ? cause.message : cause}`,
      );
      return [local];
    }
  }

  /** RPC machine selector: omitted or "local" is this machine, anything else resolves as a host. */
  async function resolveRpcTarget(
    machine: string | undefined,
  ): Promise<{ kind: "local" } | { kind: "remote"; hostId: string; name: string }> {
    if (machine === undefined || machine.trim() === "" || machine.trim() === "local") {
      return { kind: "local" };
    }
    const { hostId, name, local } = await resolveMachineHostId(machine);
    // A named request for this server machine itself is a local request:
    // route to the local snapshot/pressure path with local labelling, never
    // through bb.host to the host entry on this same machine.
    if (local) return { kind: "local" };
    return { kind: "remote", hostId, name };
  }

  /** Per-host swap-rate cursors, CPU counter strings, and smoothing windows for remote samples. */
  const remoteCursors = new Map<
    string,
    {
      swapInPages: number;
      swapOutPages: number;
      atMs: number;
      prevCpu: string | null;
      cpuAtMs: number;
      inWindow: number[];
      outWindow: number[];
    }
  >();

  function remoteSmooth(hostId: string, inRate: number, outRate: number): { inRate: number; outRate: number } {
    let entry = remoteCursors.get(hostId);
    if (entry === undefined) {
      entry = { swapInPages: 0, swapOutPages: 0, atMs: 0, prevCpu: null, cpuAtMs: 0, inWindow: [], outWindow: [] };
      remoteCursors.set(hostId, entry);
    }
    return { inRate: smooth(entry.inWindow, inRate), outRate: smooth(entry.outWindow, outRate) };
  }

  /**
   * Pressure for an enrolled machine, via one host `sample` RPC. The
   * host entry tries the embedded Go darwin binary first and falls back
   * to TS sampling in-host; `samplingSource` on the reply says which.
   * `goCore=false` is forwarded so the host entry uses TS sampling while
   * still sampling remotely. Any RPC failure throws, wrapped with the
   * machine name: a remote request must never be answered with local
   * numbers under a remote label.
   */
  async function readPressureRemote(config: Config, hostId: string, machineName: string): Promise<Pressure> {
    const entry = remoteCursors.get(hostId);
    const hasPrev = entry !== undefined && entry.atMs > 0;
    let out: HostSampleOutput;
    try {
      out = await hostClient.call(
        "sample",
        {
          sampleSeconds: config.sampleSeconds,
          thresholds: config.thresholds,
          useGoCore: config.goCore,
          ...(hasPrev
            ? {
                prevSwapInPages: entry.swapInPages,
                prevSwapOutPages: entry.swapOutPages,
                prevElapsedMs: Date.now() - entry.atMs,
              }
            : {}),
          ...(entry !== undefined && entry.prevCpu !== null
            ? {
                prevCpu: entry.prevCpu,
                prevElapsedMs: Date.now() - (entry.cpuAtMs > 0 ? entry.cpuAtMs : entry.atMs),
              }
            : {}),
        },
        { hostId },
      );
    } catch (cause) {
      throw new Error(
        `Remote memory sample failed for machine "${machineName}": ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    }
    if (out.swapInPages !== null && out.swapOutPages !== null) {
      const existing = remoteCursorEntry(hostId);
      existing.swapInPages = out.swapInPages;
      existing.swapOutPages = out.swapOutPages;
      existing.atMs = out.atMs;
    }
    if (out.cpu?.counters !== null && out.cpu?.counters !== undefined) {
      const existing = remoteCursorEntry(hostId);
      existing.prevCpu = formatCpuCounters(out.cpu.counters);
      existing.cpuAtMs = out.atMs;
    }
    const smoothed = remoteSmooth(hostId, out.swapInRate, out.swapOutRate);
    const pressure: Pressure = {
      sample: {
        atMs: out.atMs,
        totalBytes: out.totalBytes,
        freeBytes: out.freeBytes,
        appBytes: out.appBytes,
        wiredBytes: out.wiredBytes,
        compressedBytes: out.compressedBytes,
        cachedFileBytes: out.cachedFileBytes,
        purgeableBytes: out.purgeableBytes,
        headroomBytes: out.headroomBytes,
        usedBytes: out.usedBytes,
        swapTotalBytes: out.swapTotalBytes,
        swapUsedBytes: out.swapUsedBytes,
        swapInRate: smoothed.inRate,
        swapOutRate: smoothed.outRate,
        compressionRatio: out.compressionRatio,
        kernelPressure: out.kernelPressure,
        ...(out.cpu !== null && out.cpu !== undefined ? { cpu: out.cpu } : {}),
        ...(out.temp !== null && out.temp !== undefined ? { temp: out.temp } : {}),
        // Phase 5: remote IO counters flow into recordMetricSample below
        // exactly like local ones; darwin hosts carry nulls and write no
        // rate rows.
        ...(out.io !== null && out.io !== undefined ? { io: out.io } : {}),
      },
      level: out.level,
      reason: out.reason,
      signals: out.signals,
      thresholds: config.thresholds,
    };
    dashboardHistory.append(hostId, pressure.sample, out.samplingSource);
    store.recordMetricSample(hostId, pressure.sample);
    return pressure;
  }

  function remoteCursorEntry(hostId: string) {
    let entry = remoteCursors.get(hostId);
    if (entry === undefined) {
      entry = { swapInPages: 0, swapOutPages: 0, atMs: 0, prevCpu: null, cpuAtMs: 0, inWindow: [], outWindow: [] };
      remoteCursors.set(hostId, entry);
    }
    return entry;
  }

  const remoteSnapshotCache = new Map<string, { at: number; value: Snapshot }>();
  const remoteSnapshotInFlight = new Map<string, Promise<Snapshot>>();

  /**
   * Full remote snapshot: pressure via host `sample`, rows/consumers/
   * threads via one host `snapshot` RPC carrying the same thread titles
   * and pathsByThread the local path attributes with. `selfPids` is the
   * empty set by design: the server's pid is meaningless on the remote
   * machine, and plan candidates are still gated by TS authorize().
   * Caching is per-host and separate from the local snapshot cache, so
   * remote and local answers can never be served for each other.
   */
  async function snapshotRemote(
    config: Config,
    hostId: string,
    machineName: string,
    maxAgeMs = SNAPSHOT_TTL_MS,
  ): Promise<Snapshot> {
    const cached = remoteSnapshotCache.get(hostId);
    if (cached !== undefined && Date.now() - cached.at < maxAgeMs) return cached.value;
    const inFlight = remoteSnapshotInFlight.get(hostId);
    if (inFlight !== undefined) return inFlight;
    const runPromise = (async (): Promise<Snapshot> => {
      const [{ titles, pathsByThread, helperThreadIds }, pressure] = await Promise.all([
        readThreadTitles(),
        readPressureRemote(config, hostId, machineName),
      ]);
      let snap;
      try {
        snap = await hostClient.call(
          "snapshot",
          {
            titles: Object.fromEntries(titles),
            paths: pathsByThread,
            useGoCore: config.goCore,
          },
          { hostId },
        );
      } catch (cause) {
        throw new Error(
          `Remote process snapshot failed for machine "${machineName}": ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        );
      }
      const value: Snapshot = {
        pressure,
        rows: stripHelperThreadRows(snap.rows, helperThreadIds),
        consumers: stripHelperThreadConsumers(snap.consumers, helperThreadIds),
        threads: snap.threads.filter(
          (consumer) => consumer.threadId === null || !helperThreadIds.has(consumer.threadId),
        ),
        // Remote selfPids: empty by design (see above).
        selfPids: new Set<number>(),
        titles,
        machineName,
        machineId: hostId,
        samplingSource: snap.samplingSource,
      };
      remoteSnapshotCache.set(hostId, { at: Date.now(), value });
      return value;
    })();
    remoteSnapshotInFlight.set(hostId, runPromise);
    try {
      return await runPromise;
    } finally {
      remoteSnapshotInFlight.delete(hostId);
    }
  }

  /** Force the next snapshot to be real — after a kill, the table has changed. */
  function invalidateSnapshot(): void {
    snapshotCache = null;
  }

  /* ---------------- plan ---------------- */

  let cachedPlan: Plan | null = null;
  let cachedCandidates = new Map<string, Candidate>();

  async function makePlan(config: Config, snap?: Snapshot): Promise<{ plan: Plan; snap: Snapshot }> {
    const current = snap ?? (await snapshot(config));
    const plan = buildPlan({
      consumers: current.consumers,
      threadConsumers: current.threads,
      rows: current.rows,
      config: config.relieve,
      selfPids: current.selfPids,
      steerLimit: 3,
    });
    cachedPlan = plan;
    cachedCandidates = new Map(plan.candidates.map((row) => [row.id, row] as const));
    bb.realtime.publish(CHANNEL_PLAN, { at: Date.now() });
    return { plan, snap: current };
  }

  /**
   * Nudge a thread that is running right now — and nothing else.
   *
   * Two rules, both learned the hard way. A message must never land in the
   * human composer inbox: that queue is for a person, it waits until the
   * thread is free, and a note about memory pressure read twenty minutes late
   * is noise addressed to the wrong reader. And an idle thread is not the one
   * allocating, so there is nothing to ask it for.
   *
   * So the running set is checked first and the mode is plain `steer`. A
   * thread that is not running is skipped, not queued.
   */
  async function steerThread(threadId: string, message: string): Promise<void> {
    const running = await bb.sdk.threads.listRunning().catch(() => []);
    if (!running.some((row) => row.id === threadId)) {
      throw new Error("thread is not running — skipped rather than queued to the inbox");
    }
    await bb.sdk.threads.send({
      threadId,
      mode: "steer",
      input: [{ type: "text", text: message, mentions: [] }],
    });
  }

  async function runRelief(
    config: Config,
    ids: readonly string[],
    dryRun: boolean,
  ): Promise<ReturnType<typeof applyRelief>> {
    // Re-authorization has to see the table as it is now, not as the plan
    // remembered it — that is the entire point of the second check.
    const snap = await snapshot(config, 0);
    const candidates = ids
      .map((id) => cachedCandidates.get(id))
      .filter((row): row is Candidate => row !== undefined);
    if (!dryRun) invalidateSnapshot();
    return applyRelief({
      candidates,
      rows: snap.rows,
      consumers: snap.consumers,
      config: config.relieve,
      selfPids: snap.selfPids,
      dryRun,
      log: (message) => bb.log.info(`relieve: ${message}`),
      steer: steerThread,
    });
  }

  /* ---------------- the throttle rung ---------------- */

  /**
   * Stop the bleeding before treating the wound.
   *
   * Lowering BB's host concurrency does not free a single byte, but it stops
   * new threads from starting and allocating more, which is the only
   * intervention here that costs nothing and loses nothing. The previous limit
   * is stored so it can be put back when pressure clears — a throttle nobody
   * remembers to lift is just a slower machine.
   */
  async function throttle(config: Config): Promise<{ ok: boolean; message: string }> {
    try {
      const status = await run("bb concurrency-limit status --json", { timeout: 15_000 });
      const parsed = JSON.parse(status.stdout) as {
        hosts?: Array<{ id: string; effectiveLimit: number; override: number | null }>;
      };
      const host = parsed.hosts?.[0];
      if (host === undefined) return { ok: false, message: "no host reported a concurrency limit" };
      if (host.effectiveLimit <= config.throttleLimit) {
        return { ok: false, message: `concurrency is already ${host.effectiveLimit}` };
      }
      if (store.getMeta<number>("throttle-previous") === null) {
        store.setMeta("throttle-previous", host.override ?? host.effectiveLimit);
        store.setMeta("throttle-host", host.id);
      }
      await run(`bb concurrency-limit host ${host.id} ${config.throttleLimit}`, { timeout: 15_000 });
      return {
        ok: true,
        message: `concurrency ${host.effectiveLimit} → ${config.throttleLimit}; no new threads will start`,
      };
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async function restoreThrottle(): Promise<{ ok: boolean; message: string }> {
    const previous = store.getMeta<number>("throttle-previous");
    const host = store.getMeta<string>("throttle-host");
    if (previous === null || host === null) return { ok: false, message: "nothing to restore" };
    try {
      await run(`bb concurrency-limit host ${host} ${previous}`, { timeout: 15_000 });
      store.deleteMeta("throttle-previous");
      store.deleteMeta("throttle-host");
      return { ok: true, message: `concurrency restored to ${previous}` };
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /* ---------------- the escalation rung ---------------- */

  /**
   * Spawn one escalation thread in the configured project with a caller-built
   * prompt. Shared by the memory-pressure escalation below and the Phase 3
   * monitor-down escalation: the spawn itself (full permission mode, nobody
   * at the keyboard) is identical, only the title and prompt differ. The
   * memory path keeps its own pre-spawn gates (actionable plan) and its own
   * result messages; this helper only owns the threads.spawn call.
   */
  async function spawnEscalationThread(
    config: Config,
    title: string,
    prompt: string,
  ): Promise<{ threadId: string | null; error: string | null }> {
    try {
      const thread = await bb.sdk.threads.spawn({
        projectId: config.escalationProjectId as string,
        environment: { type: "project-default" },
        prompt,
        // Nobody is at the keyboard. A thread that stops on an approval prompt
        // is worse than no thread at all: the machine stays in trouble and a
        // parked prompt is the only evidence. The blast radius is bounded by
        // Ronda's own gate rather than by per-call approvals.
        permissionMode: "full",
        title,
      });
      return { threadId: thread.id, error: null };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      bb.log.error(`escalation failed: ${message}`);
      return { threadId: null, error: message };
    }
  }

  async function escalate(
    config: Config,
    snap: Snapshot,
    note?: string,
  ): Promise<{ threadId: string | null; started: boolean; message: string }> {
    if (config.escalationProjectId === null) {
      return {
        threadId: null,
        started: false,
        message: "Set an escalation project in Ronda's settings first.",
      };
    }
    const { plan } = await makePlan(config, snap);

    /**
     * Do not spawn an agent that has nothing to do.
     *
     * The guard escalated twice on this machine with "0 B safe to reclaim" and
     * no thread worth steering. There was no action available to it, so the
     * thread could only report back or ask a question — which is the one thing
     * an unattended escalation must never do. Pressure with no remedy is a
     * fact for the activity log, not a reason to start an agent.
     */
    const actionable = plan.candidates.filter((row) => row.risk !== "protected");
    if (actionable.length === 0) {
      return {
        threadId: null,
        started: false,
        message:
          "Nothing actionable: no disposable processes and no running thread to ask. " +
          "Logged the pressure instead of starting an agent that could only report it.",
      };
    }

    const prompt = [
      "This machine is out of memory and needs a decision that a fixed rule cannot make.",
      "",
      renderPressure(snap.pressure),
      "",
      renderConsumers("Largest consumers", snap.consumers, 12),
      "",
      renderConsumers("By BB thread", snap.threads, 8),
      "",
      renderPlan(plan, { verbose: true }),
      "",
      note === undefined || note.trim() === "" ? "" : `Operator note: ${note.trim()}`,
      "",
      "**Work autonomously and finish in one turn. Do not ask the user anything.**",
      "Nobody is waiting at the keyboard — this thread was started by a background guard because the",
      "machine was already paging. A question here does not get answered; it just leaves the machine",
      "in trouble with a thread parked on a prompt. If you are unsure whether an action is warranted,",
      "the answer is to not take it and to say so in your summary.",
      "",
      "Work in this order:",
      "1. `ronda_status` for the current numbers — they will have moved since this prompt was written.",
      "2. `ronda_plan` for candidates and their ids.",
      "3. `ronda_relieve` with `dryRun: true` on the `safe` ids, check the total, then apply them.",
      "4. Prefer asking a thread over killing its processes. The plan's `steer:` candidates do this",
      "   through `ronda_relieve` — that routes to threads that are running right now and never",
      "   queues. Do **not** use `bb thread tell` or `bb thread queue`: those can land in the user's",
      "   composer inbox, where a memory warning is read long after it mattered, by the wrong reader.",
      "5. Leave `disruptive` candidates alone unless nothing else gets headroom above the threshold.",
      "   If you take one, say which and why.",
      "",
      "Ronda only ever signals processes it classified as disposable, and never agents, editors,",
      "browsers, containers or anything it could not identify. Do not use `kill` directly to work",
      "around that boundary, and do not change Ronda's settings to widen it.",
      "",
      "Finish with a short summary: what you freed, how much headroom came back, what you chose not",
      "to touch, and what a human should decide later. Then stop — do not poll or wait.",
    ]
      .filter((line) => line !== undefined)
      .join("\n");

    const spawned = await spawnEscalationThread(
      config,
      `Memory pressure - ${formatBytes(snap.pressure.sample.headroomBytes)} headroom`,
      prompt,
    );
    if (spawned.threadId === null) {
      return { threadId: null, started: false, message: `Could not start a thread: ${spawned.error ?? "unknown error"}` };
    }
    return {
      threadId: spawned.threadId,
      started: true,
      message: `Started a thread to work the problem (${formatBytes(plan.safeBytes)} safe to reclaim).`,
    };
  }

  /* ---------------- overview ---------------- */

  async function buildOverview(machine?: string): Promise<Overview> {
    const config = await readConfig();
    const target = await resolveRpcTarget(machine);
    if (target.kind === "remote") {
      // Remote overview: pressure/consumers/threads/byKind from the
      // enrolled machine only. plan stays null and makePlan is never
      // called with a remote snapshot, so the local cached plan and
      // candidates are untouched and relief can never act on remote
      // rows (runRelief also re-authorizes against a fresh LOCAL
      // snapshot, so a remote id would not validate anyway).
      const snap = await snapshotRemote(config, target.hostId, target.name);
      return {
        pressure: snap.pressure,
        consumers: snap.consumers.slice(0, 40),
        threads: snap.threads.slice(0, 20),
        byKind: totalsByKind(snap.consumers),
        history: [],
        events: [],
        plan: null,
        escalationUnconfigured: false,
        hostname: snap.machineName ?? target.name,
        machine: target.hostId,
        machineName: target.name,
        samplingSource: snap.samplingSource,
      };
    }
    const snap = await snapshot(config);
    const { plan } = await makePlan(config, snap);
    return {
      pressure: snap.pressure,
      consumers: snap.consumers.slice(0, 40),
      threads: snap.threads.slice(0, 20),
      byKind: totalsByKind(snap.consumers),
      history: store.history(),
      events: store.events(40),
      plan,
      escalationUnconfigured: config.agentEscalation && config.escalationProjectId === null,
      hostname: hostname(),
      machine: "local",
      machineName: hostname(),
      samplingSource: snap.samplingSource ?? lastLocalSamplingSource,
    };
  }

  /**
   * Generative-UI spec for the panel's observability tabs (additive RPC
   * `uiSpec`). Read-only: reuses the exact overview/history/metrics/monitors
   * read paths (snapshot cache included), triggers no new sampling beyond a
   * remote snapshot the overview path would also take, and never calls
   * makePlan. Relief and Settings get no spec: their execution/saving paths
   * stay handwritten in the frontend.
   */
  async function buildUiSpec(
    tab: "overview" | "threads" | "services" | "log",
    machine: string | undefined,
    rangeMsInput: number | undefined,
  ): Promise<UiNode> {
    const config = await readConfig();
    const target = await resolveRpcTarget(machine);
    const rangeMs = rangeMsInput ?? HISTORY_DEFAULT_RANGE_MS;

    if (tab === "services") {
      if (target.kind === "remote") {
        return {
          kind: "text",
          body: `Service monitors are probes that run on this machine, so they are read-only while ${target.name} is selected. Switch back to This machine to add, pause, or delete monitors.`,
          size: "base",
        };
      }
      return buildServicesSpec({ monitors: store.monitorsWithUptime() });
    }

    const machineKey = target.kind === "remote" ? target.hostId : "local";
    const snap =
      target.kind === "remote"
        ? await snapshotRemote(config, target.hostId, target.name)
        : await snapshot(config);

    if (tab === "threads") {
      return buildThreadsSpec(snap.threads.slice(0, 20));
    }
    if (tab === "log") {
      // Remote overviews carry no local guard events, exactly as today.
      return buildActivitySpec(target.kind === "remote" ? [] : store.events(40));
    }

    const historyPoints = target.kind === "remote" ? [] : store.history();
    // Phase 5: the metric series is read at every range now, not only
    // non-default ones, because it is the only source of IO rates for the
    // sparklines (the 6h ring buffer carries counters' rates nowhere).
    // historyMeta stays null at the default range so the displayed
    // resolution text is unchanged.
    const series = store.metricsHistory(machineKey, rangeMs, 400);
    const metricPoints = series.points;
    let historyMeta: { resolutionMs: number; source: "raw" | "rollup" | "merged" } | null = null;
    if (rangeMs !== HISTORY_DEFAULT_RANGE_MS) {
      historyMeta = { resolutionMs: series.resolutionMs, source: series.source };
    }
    const latestRates = store.latestRates(machineKey);
    const ringPoints = dashboardHistory.points(machineKey);
    const dashboardPoints =
      rangeMs === HISTORY_DEFAULT_RANGE_MS && ringPoints.length >= 2
        ? ringPoints
        : (metricPoints ?? []).map(dashboardPointFromMetricPoint);
    return buildOverviewSpec({
      pressure: snap.pressure,
      historyPoints,
      metricPoints,
      historyMeta,
      dashboardPoints,
      latestRates,
      byKind: totalsByKind(snap.consumers),
      consumers: snap.consumers.slice(0, 40),
      rangeMs,
      machineName: snap.machineName,
      samplingSource: snap.samplingSource,
    });
  }

  function record(
    pressure: Pressure,
    action: GuardEvent["action"],
    detail: string,
    bytesFreed = 0,
    threadId: string | null = null,
  ): void {
    store.recordGuardEvent({
      atMs: Date.now(),
      level: pressure.level,
      headroomBytes: pressure.sample.headroomBytes,
      usedFraction: usedFraction(pressure.sample),
      action,
      detail,
      bytesFreed,
      threadId,
    });
  }

  /* ---------------- service monitors (Phase 2) ---------------- */

  /**
   * Due-probe bookkeeping for the guard loop. Initialized lazily from the
   * store on the first tick (last probe + interval), then reconciled
   * against the live monitor list every tick, so RPC upserts, toggles and
   * deletes take effect on the next guard iteration without any shared
   * mutable state beyond these two maps. The handlers below also drop a
   * monitor's entry on write, making it due on the next tick.
   */
  const nextProbeDueMs = new Map<number, number>();
  const probesInFlight = new Set<number>();
  let probesInitialized = false;

  /**
   * Probe every monitor that is due, concurrently. Called fire-and-forget
   * from the guard loop: it never throws into the loop, and a hanging
   * target is bounded by its own timeout inside `probeOne`, so pressure
   * sampling is never delayed by a probe. Due probes run under
   * `Promise.allSettled`, so one target's failure cannot cancel another's.
   *
   * Transitions write directly through `store.recordGuardEvent` rather
   * than the `record()` helper above: `record()` derives the event level
   * from memory pressure, while a monitor event carries the service
   * state (warn on down, ok on up) with the current sample's headroom as
   * context when one is handy.
   */
  async function tickProbes(pressure: Pressure | null): Promise<void> {
    const now = Date.now();
    if (!probesInitialized) {
      probesInitialized = true;
      for (const monitor of store.listMonitors()) {
        if (!monitor.enabled) continue;
        const last = store.recentProbeResults(monitor.id, 1)[0];
        nextProbeDueMs.set(monitor.id, (last?.atMs ?? now) + monitor.intervalSec * 1000);
      }
    }
    const enabled = store.listMonitors().filter((monitor) => monitor.enabled);
    const liveIds = new Set(enabled.map((monitor) => monitor.id));
    for (const id of [...nextProbeDueMs.keys()]) {
      if (!liveIds.has(id)) nextProbeDueMs.delete(id);
    }
    const due = enabled.filter(
      (monitor) => now >= (nextProbeDueMs.get(monitor.id) ?? 0) && !probesInFlight.has(monitor.id),
    );
    if (due.length === 0) return;
    for (const monitor of due) nextProbeDueMs.set(monitor.id, now + monitor.intervalSec * 1000);

    await Promise.allSettled(
      due.map(async (monitor) => {
        probesInFlight.add(monitor.id);
        try {
          const atMs = Date.now();
          const outcome = await probeOne(monitor);
          const recorded = store.recordProbeResult(monitor.id, {
            atMs,
            ok: outcome.ok,
            statusCode: outcome.statusCode,
            latencyMs: outcome.latencyMs,
            error: outcome.error,
          });
          if (recorded.transitionedDown || recorded.transitionedUp) {
            const context = pressure ?? lastPressure;
            const down = recorded.transitionedDown;
            const statusText =
              outcome.statusCode !== null
                ? `status ${outcome.statusCode}`
                : (outcome.error ?? "probe failed");
            store.recordGuardEvent({
              atMs: Date.now(),
              level: down ? "warn" : "ok",
              headroomBytes: context?.sample.headroomBytes ?? 0,
              usedFraction: context !== null && context !== undefined ? usedFraction(context.sample) : 0,
              action: down ? "monitor-down" : "monitor-up",
              detail: down
                ? `Service ${monitor.name} (${monitor.url}) is down: ${recorded.consecutiveFailures} consecutive failures, ${statusText}, last latency ${outcome.latencyMs}ms`
                : `Service ${monitor.name} (${monitor.url}) is up again: ${statusText}, latency ${outcome.latencyMs}ms`,
              bytesFreed: 0,
              threadId: null,
            });
            bb.realtime.publish(CHANNEL_PRESSURE, {
              at: Date.now(),
              reason: down ? "monitor-down" : "monitor-up",
            });
            if (down) bb.log.warn(`monitor down: ${monitor.name} (${monitor.url})`);
            else bb.log.info(`monitor up: ${monitor.name} (${monitor.url})`);

            // Phase 3: a down transition escalates to an agent thread through
            // the same spawn path as memory pressure, but with its own
            // cooldown meta so a flapping monitor cannot spam threads, and
            // only when escalation is enabled and a project is configured
            // (shouldEscalateMonitor is the pure, tested decision seam).
            if (down) {
              const config = await readConfig();
              const nowMs = Date.now();
              const lastMonitorEscalationMs = store.getMeta<number>(MONITOR_ESCALATION_META_KEY);
              if (
                shouldEscalateMonitor({
                  transitionedDown: true,
                  agentEscalation: config.agentEscalation,
                  escalationProjectId: config.escalationProjectId,
                  lastMonitorEscalationMs,
                  nowMs,
                  cooldownMs: MONITOR_ESCALATION_COOLDOWN_MS,
                })
              ) {
                // Consume the cooldown before spawning, exactly like the
                // memory rung consumes its own, so a failed spawn cannot be
                // retried in a hot loop by the next flap.
                store.setMeta(MONITOR_ESCALATION_META_KEY, nowMs);
                const prompt = [
                  `A monitored service just transitioned to down on this machine.`,
                  ``,
                  `Monitor: ${monitor.name}`,
                  `URL: ${monitor.url}`,
                  `Failures: ${recorded.consecutiveFailures} consecutive probe failures`,
                  `Last probe: ${statusText}, latency ${outcome.latencyMs}ms`,
                  ``,
                  `**Work autonomously and finish in one turn. Do not ask the user anything.**`,
                  `Nobody is waiting at the keyboard - this thread was started by Ronda's guard because`,
                  `the probe failed ${MONITOR_DOWN_THRESHOLD} times in a row. A question here does not`,
                  `get answered; it just leaves a down service and a parked thread.`,
                  ``,
                  `Work in this order:`,
                  `1. Re-check the URL yourself (for example with curl) to confirm it is still failing`,
                  `   and note the status or error.`,
                  `2. Look for the service on this machine: what listens on its port, whether its process`,
                  `   is running, and any obvious recent log line explaining the failure.`,
                  `3. Fix it only when the cause and the fix are both obvious and safe (for example a`,
                  `   crashed local service that this machine clearly owns). Otherwise stop and say so.`,
                  `4. Do not use ronda_relieve or kill processes for this: this is a service outage,`,
                  `   not memory pressure, and Ronda's relief boundary does not apply here.`,
                  ``,
                  `Finish with a short summary: what you found, what you did or deliberately did not do,`,
                  `and what a human should decide later. Then stop - do not poll or wait.`,
                ].join("\n");
                const spawned = await spawnEscalationThread(
                  config,
                  `Service down - ${monitor.name}`,
                  prompt,
                );
                store.recordGuardEvent({
                  atMs: Date.now(),
                  level: "warn",
                  headroomBytes: context?.sample.headroomBytes ?? 0,
                  usedFraction:
                    context !== null && context !== undefined ? usedFraction(context.sample) : 0,
                  action: spawned.threadId !== null ? "escalated" : "suppressed",
                  detail:
                    spawned.threadId !== null
                      ? `Monitor escalation thread started for ${monitor.name} (${monitor.url}): ${statusText}`
                      : `Monitor escalation suppressed for ${monitor.name}: could not start a thread (${spawned.error ?? "unknown error"})`,
                  bytesFreed: 0,
                  threadId: spawned.threadId,
                });
              }
            }
          }
        } catch (cause) {
          bb.log.warn(
            `probe ${monitor.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        } finally {
          probesInFlight.delete(monitor.id);
        }
      }),
    );
  }

  /* ---------------- Prometheus export + status page (Phase 3) ---------------- */

  /**
   * Current exposition string: live sample when the guard has one in
   * memory (the only path carrying usedBytes), else the newest stored
   * metric row, else no sample gauges. Monitors always come from the
   * store composition, so HTTP and CLI can never disagree.
   */
  function currentExposition(): string {
    let sample: PrometheusSample | null = null;
    if (lastPressure !== null) {
      sample = prometheusSampleFromMemory(lastPressure.sample);
    } else {
      const stored = store.latestMetricSample("local");
      if (stored !== null) sample = prometheusSampleFromMetricPoint(stored);
    }
    const monitors = store.monitorsWithUptime().map(prometheusMonitorFrom);
    return buildPrometheusExposition(sample, monitors);
  }

  /**
   * HTTP surface (SDK: bb.http.route, mounted at
   * /api/v1/plugins/<id>/http/<path>):
   * - GET /metrics: Prometheus text exposition 0.0.4. Token auth, the SDK
   *   mode for non-browser clients: a Prometheus scrape config passes the
   *   per-plugin token (`bb plugin token <id>`) as the x-bb-plugin-token
   *   header (or ?token=). Local-browser auth would reject a scraper that
   *   sends no app Origin.
   * - GET /status: minimal read-only HTML status page for humans in the
   *   local BB app, so it keeps the SDK default "local" auth.
   * Both are read-only renders of store state; neither triggers a sample
   * or a probe.
   */
  bb.http.route(
    "GET",
    "/metrics",
    () =>
      new Response(currentExposition(), {
        headers: {
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }),
    { auth: "token" },
  );

  bb.http.route("GET", "/status", () =>
    new Response(renderStatusPage(store.monitorsWithUptime(), Date.now()), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    }),
  );

  /* ---------------- RPC ---------------- */

  /** The settings the panel edits, in the shape the panel shows them. */
  async function readPanelConfig(): Promise<PanelConfig> {
    const values = await settings.get();
    return {
      thresholds: {
        watchPercent: values.watchPercent,
        warnPercent: values.warnPercent,
        criticalPercent: values.criticalPercent,
        minHeadroomGb: values.minHeadroomGb,
        swapRateMbPerMin: values.swapRateMbPerMin,
      },
      sampleSeconds: values.sampleSeconds,
      protectedPorts: values.protectedPorts,
      exemptPatterns: values.exemptPatterns,
      idleMinutes: values.idleMinutes,
      autoRelieve:
        values.autoRelieve === "aggressive"
          ? "aggressive"
          : values.autoRelieve === "off"
            ? "off"
            : "safe",
      throttleFleet: values.throttleFleet,
      throttleLimit: values.throttleLimit,
      steerThreads: values.steerThreads,
      agentEscalation: values.agentEscalation,
      escalationProjectId:
        typeof values.escalationProject === "string" && values.escalationProject !== ""
          ? values.escalationProject
          : null,
      throttledFrom: store.getMeta<number>("throttle-previous"),
    };
  }

  bb.rpc.register(rpcContract, {
    config: () => readPanelConfig(),
    async configSet(patch) {
      await settings.experimental_set({
        ...(patch.thresholds?.watchPercent === undefined
          ? {}
          : { watchPercent: patch.thresholds.watchPercent }),
        ...(patch.thresholds?.warnPercent === undefined
          ? {}
          : { warnPercent: patch.thresholds.warnPercent }),
        ...(patch.thresholds?.criticalPercent === undefined
          ? {}
          : { criticalPercent: patch.thresholds.criticalPercent }),
        ...(patch.thresholds?.minHeadroomGb === undefined
          ? {}
          : { minHeadroomGb: patch.thresholds.minHeadroomGb }),
        ...(patch.thresholds?.swapRateMbPerMin === undefined
          ? {}
          : { swapRateMbPerMin: patch.thresholds.swapRateMbPerMin }),
        ...(patch.sampleSeconds === undefined ? {} : { sampleSeconds: patch.sampleSeconds }),
        ...(patch.protectedPorts === undefined ? {} : { protectedPorts: patch.protectedPorts }),
        ...(patch.exemptPatterns === undefined ? {} : { exemptPatterns: patch.exemptPatterns }),
        ...(patch.idleMinutes === undefined ? {} : { idleMinutes: patch.idleMinutes }),
        ...(patch.autoRelieve === undefined ? {} : { autoRelieve: patch.autoRelieve }),
        ...(patch.throttleFleet === undefined ? {} : { throttleFleet: patch.throttleFleet }),
        ...(patch.throttleLimit === undefined ? {} : { throttleLimit: patch.throttleLimit }),
        ...(patch.steerThreads === undefined ? {} : { steerThreads: patch.steerThreads }),
        ...(patch.agentEscalation === undefined ? {} : { agentEscalation: patch.agentEscalation }),
        ...(patch.escalationProjectId === undefined
          ? {}
          : { escalationProject: patch.escalationProjectId }),
      });
      // Ports, patterns and the idle window all change what counts as a
      // candidate, so the cached plan no longer describes the settings the
      // user is looking at.
      cachedPlan = null;
      return readPanelConfig();
    },
    async projects() {
      const rows = await bb.sdk.projects.list({ includePersonal: true });
      return { projects: rows.map((row) => ({ id: row.id, name: row.name })) };
    },
    machines: async () => ({ machines: await listMachines() }),
    overview: (input) => buildOverview(input?.machine),
    // The sidebar chip and the homepage tile both call this on a timer with
    // no machine (local, served from the guard reading). The panel passes a
    // machine only for an enrolled host, which samples remotely per call.
    pressure: async (input) => {
      const config = await readConfig();
      const target = await resolveRpcTarget(input?.machine);
      if (target.kind === "remote") {
        return readPressureRemote(config, target.hostId, target.name);
      }
      return readPressure(config, 5000);
    },
    // Dashboard sparklines: the ring buffer only, sampled through exactly
    // the pressure paths above (a stale reading refreshes via the same
    // 5 s-cached local read, or one remote sample), so polling history
    // never moves a rate cursor twice and never adds timers of its own.
    history: async (input) => {
      const config = await readConfig();
      const target = await resolveRpcTarget(input?.machine);
      if (target.kind === "remote") {
        await readPressureRemote(config, target.hostId, target.name);
        return {
          points: dashboardHistory.points(target.hostId),
          machine: target.hostId,
          samplingSource: dashboardHistory.samplingSource(target.hostId),
        };
      }
      await readPressure(config, 5000);
      return {
        points: dashboardHistory.points("local"),
        machine: "local",
        samplingSource: dashboardHistory.samplingSource("local") ?? lastLocalSamplingSource,
      };
    },
    // Persisted multi-range series, read-only: never triggers a sample, so
    // polling it cannot move a rate cursor. Range/target bounds are enforced
    // by metricsHistoryInputSchema; the store clamps again defensively.
    metricsHistory: async (input) => {
      const target = await resolveRpcTarget(input.machine);
      const machineKey = target.kind === "remote" ? target.hostId : "local";
      return store.metricsHistory(machineKey, input.rangeMs, input.targetPoints ?? 400);
    },
    // Service monitors (Phase 2): local-host probes only. These handlers
    // deliberately take no machine input and always read/write this
    // machine's store; the panel shows a read-only notice instead of
    // actions when a remote machine is selected.
    monitorsList: async () => ({ monitors: store.monitorsWithUptime() }),
    monitorsUpsert: async (input) => {
      const monitor = store.upsertMonitor(input);
      nextProbeDueMs.delete(monitor.id);
      return { monitor };
    },
    monitorsDelete: async ({ id }) => {
      const deleted = store.deleteMonitor(id);
      nextProbeDueMs.delete(id);
      return { deleted };
    },
    monitorsToggle: async ({ id, enabled }) => {
      const monitor = store.setMonitorEnabled(id, enabled);
      nextProbeDueMs.delete(id);
      return { monitor };
    },
    async plan({ force }) {
      const config = await readConfig();
      if (cachedPlan !== null && force !== true && Date.now() - cachedPlan.builtAtMs < 15_000) {
        return cachedPlan;
      }
      const { plan } = await makePlan(config);
      return plan;
    },
    async relieve({ ids, dryRun }) {
      const config = await readConfig();
      const result = await runRelief(config, ids, dryRun);
      if (!dryRun && result.bytesFreed > 0) {
        bb.realtime.publish(CHANNEL_PRESSURE, { at: Date.now(), reason: "relieved" });
      }
      return result;
    },
    async escalate({ note }) {
      const config = await readConfig();
      const snap = await snapshot(config);
      const result = await escalate(config, snap, note);
      record(
        snap.pressure,
        result.started ? "escalated" : "suppressed",
        result.message,
        0,
        result.threadId,
      );
      return result;
    },
    restoreThrottle: () => restoreThrottle(),
    uiSpec: async (input) => ({
      // JSON round-trip strips any undefined optional fields a builder may
      // have left on nodes; the RPC serializer rejects undefined values.
      spec: JSON.parse(JSON.stringify(await buildUiSpec(input.tab, input.machine, input.rangeMs))),
      generatedAtMs: Date.now(),
    }),
  });

  /* ---------------- the guard ---------------- */

  bb.background.service("guard", {
    async start(signal) {
      // Persisted, not just in-memory: a plugin reload is not a pressure event,
      // and treating it as one fills the activity log with duplicates that say
      // nothing happened.
      let lastLevel = store.getMeta<PressureLevel>("last-level");
      /** A level seen once, waiting for a second sample to confirm it. */
      let pendingLevel: PressureLevel | null = null;
      let lastReliefMs = store.getMeta<number>("last-relief") ?? 0;
      let lastSteerMs = store.getMeta<number>("last-steer") ?? 0;
      let lastEscalationMs = store.getMeta<number>("last-escalation") ?? 0;

      while (!signal.aborted) {
        let level: PressureLevel = "ok";
        try {
          const config = await readConfig();

          // Tier one: totals only. Two short-lived reads, no process table, no
          // SDK call — a few milliseconds. This is all a healthy machine ever
          // pays, and it is the whole reason the guard can run on a short
          // interval without being part of the problem it monitors.
          const pressure = await readPressure(config);
          if (signal.aborted) break;
          level = pressure.level;
          store.recordSample(pressure.sample);
          store.recordMetricSample("local", pressure.sample);

          // Service probes (Phase 2): fire-and-forget, so a slow or
          // hanging target can never delay the pressure sampling above.
          // Each probe is bounded by its monitor's own timeout, due
          // probes run concurrently, and failures are logged inside the
          // tick rather than thrown into this loop.
          void tickProbes(pressure).catch((cause: unknown) =>
            bb.log.warn(`probes: ${cause instanceof Error ? cause.message : String(cause)}`),
          );

          // A level change has to survive one more sample before it counts.
          //
          // The UI is told immediately — a chip that lags reality is worse
          // than one that occasionally flickers — but the activity log and the
          // ladder wait for confirmation. Without this, a single burst of
          // paging writes a critical/warn pair into the log every couple of
          // minutes, and the reader learns nothing from a record of noise.
          if (level !== lastLevel) {
            bb.realtime.publish(CHANNEL_PRESSURE, { at: Date.now(), level });
            if (level === pendingLevel) {
              if (lastLevel !== null || level !== "ok") {
                record(pressure, "observed", pressure.reason);
              }
              bb.log.info(`pressure ${lastLevel ?? "unknown"} → ${level}: ${pressure.reason}`);
              lastLevel = level;
              store.setMeta("last-level", level);
              pendingLevel = null;
            } else {
              pendingLevel = level;
            }
          } else {
            pendingLevel = null;
          }

          // Recovered: put back anything reversible, then go back to sleep
          // without ever touching the process table.
          if (level === "ok") {
            if (store.getMeta<number>("throttle-previous") !== null) {
              const restored = await restoreThrottle();
              if (restored.ok) record(pressure, "restored", restored.message);
            }
            await sleep(cadenceMs(config, level), signal);
            continue;
          }

          // Tier two: who is holding it. Only reached at `watch` or above, and
          // only when a rung might actually act. Hand over the tier-1
          // pressure from this same tick (same config object, milliseconds
          // ago) instead of sampling again inside snapshot(): a second
          // readPressure would spawn a duplicate Go sample and, per the
          // readPressure comment, move the swap-rate cursor over a
          // near-zero window.
          const snap = await snapshot(config, 0, pressure);
          if (signal.aborted) break;

          const now = Date.now();

          // Rung 1 — throttle. Reversible, loses nothing, so it goes first and
          // fires a level earlier than anything that destroys state.
          if (
            (level === "warn" || level === "critical") &&
            config.throttleFleet &&
            store.getMeta<number>("throttle-previous") === null
          ) {
            const result = await throttle(config);
            record(pressure, result.ok ? "throttled" : "suppressed", result.message);
            if (result.ok) bb.log.info(`throttled: ${result.message}`);
          }

          // Rung 2 — ask. Costs a turn, so it is cooled down hard and only
          // targets threads actually holding memory.
          if (
            (level === "warn" || level === "critical") &&
            config.steerThreads &&
            now - lastSteerMs > STEER_COOLDOWN_MS
          ) {
            const { plan } = await makePlan(config, snap);
            const steers = plan.candidates.filter((row) => row.action === "steer").slice(0, 2);
            if (steers.length > 0) {
              lastSteerMs = now;
              store.setMeta("last-steer", now);
              const result = await runRelief(
                config,
                steers.map((row) => row.id),
                false,
              );
              for (const item of result.items) {
                record(pressure, item.ok ? "steered" : "suppressed", `${item.label}: ${item.detail}`);
              }
            }
          }

          // Rung 3 — relieve. The first rung that destroys something, so it
          // waits for `critical` unless the user asked for aggressive.
          const reliefLevel = config.autoRelieve === "aggressive" ? "warn" : "critical";
          const reliefDue =
            config.autoRelieve !== "off" &&
            (level === "critical" || (reliefLevel === "warn" && level === "warn")) &&
            now - lastReliefMs > RELIEF_COOLDOWN_MS;

          if (reliefDue) {
            const { plan } = await makePlan(config, snap);
            const ids = plan.candidates
              .filter(
                (row) =>
                  row.action === "terminate" &&
                  (row.risk === "safe" ||
                    (config.autoRelieve === "aggressive" && row.risk === "disruptive")),
              )
              .map((row) => row.id);
            if (ids.length > 0) {
              lastReliefMs = now;
              store.setMeta("last-relief", now);
              const result = await runRelief(config, ids, false);
              record(
                pressure,
                result.bytesFreed > 0 ? "relieved" : "suppressed",
                `${result.succeeded} stopped, ${result.failed} refused — ${formatBytes(result.bytesFreed)} released`,
                result.bytesFreed,
              );
              bb.log.info(`relieved ${formatBytes(result.bytesFreed)} from ${result.succeeded} trees`);
              bb.realtime.publish(CHANNEL_PRESSURE, { at: Date.now(), reason: "relieved" });
            }
          }

          // Rung 4 — escalate. Everything deterministic has been tried and the
          // machine is still critical, so hand it to something that can reason.
          if (
            level === "critical" &&
            config.agentEscalation &&
            now - lastEscalationMs > ESCALATION_COOLDOWN_MS
          ) {
            lastEscalationMs = now;
            store.setMeta("last-escalation", now);
            const result = await escalate(config, snap);
            record(
              pressure,
              result.started ? "escalated" : "suppressed",
              result.message,
              0,
              result.threadId,
            );
          }
        } catch (cause) {
          bb.log.warn(`guard: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
        const config = await readConfig().catch(() => null);
        await sleep(config === null ? 60_000 : cadenceMs(config, level), signal);
      }
    },
  });

  /* ---------------- agents ---------------- */

  /**
   * Tell every thread about memory pressure, as it happens.
   *
   * The tools are always registered, but an agent only reaches for one if
   * something prompts it — a thread debugging a failing test has no reason to
   * suspect the machine is paging. So when pressure is real, say so up front,
   * with the numbers and the tool names. Below `watch` this contributes
   * nothing at all: a healthy machine is not worth a line of anyone's context.
   */
  bb.agents.contributeInstructions(() => {
    const pressure = lastPressure;
    if (pressure === null || pressure.level === "ok") return null;
    const { sample } = pressure;
    return [
      `Memory pressure on this machine is ${pressure.level.toUpperCase()}: ` +
        `${formatBytes(sample.headroomBytes)} headroom, ${formatPercent(usedFraction(sample), 1)} used` +
        (sample.swapInRate > 0 ? `, paging in ${formatRate(sample.swapInRate)}` : "") +
        `. ${pressure.reason}.`,
      "Before starting anything memory-hungry here — a dev server, a build, a browser, a broad test " +
        "run — check `ronda_status`. Release what you are done with: close Playwright browsers and " +
        "contexts, stop dev servers you started, let watchers exit.",
      pressure.level === "critical"
        ? "At this level the machine is paging and new allocations may fail or hang. Use " +
          "`ronda_top` to see who is holding it before you add to it."
        : "",
    ]
      .filter((line) => line !== "")
      .join("\n");
  });

  bb.agents.registerTool({
    name: "ronda_status",
    description:
      "Report physical memory pressure on this machine: used, headroom, swap, compression, and the " +
      "processes holding the most, grouped by process tree and by BB thread. Use this instead of " +
      "top, vm_stat, ps or memory_pressure whenever a task involves memory, a slow machine, an " +
      "out-of-memory failure, or deciding whether it is safe to start something large.",
    instructions:
      "Use ronda_status before starting a dev server, a build, or a browser-driven test run on this " +
      "machine, and before proposing that anything be killed to free memory.",
    presentation: {
      label: { pending: "Reading memory pressure", completed: "Read memory pressure" },
    },
    parameters: z.object({
      machine: z
        .string()
        .optional()
        .describe(
          "Optional enrolled machine name or host id to sample remotely via bb.host (e.g. \"MacBook Pro Todayz\"). Omit for this machine.",
        ),
    }),
    async execute({ machine }) {
      const config = await readConfig();
      const target = await resolveRpcTarget(machine);
      const snap =
        target.kind === "local"
          ? await snapshot(config)
          : await snapshotRemote(config, target.hostId, target.name);
      const lines = [renderPressure(snap.pressure)];
      if (snap.machineId !== undefined && snap.machineId !== "local") {
        lines.push(
          "",
          `Machine: ${snap.machineName} (remote via bb.host, sampling: ${snap.samplingSource ?? "unknown"})`,
        );
      }
      lines.push(
        "",
        renderConsumers("Largest consumers", snap.consumers, 12),
        "",
        renderConsumers("By BB thread", snap.threads, 8),
      );
      return lines.join("\n");
    },
  });

  bb.agents.registerTool({
    name: "ronda_plan",
    description:
      "List processes that can be stopped to free memory, with byte counts and the ids ronda_relieve " +
      "takes. Candidates are graded safe only when nothing can still be waiting on them — orphaned, " +
      "or an abandoned headless browser — and disruptive otherwise. Anything protected is listed " +
      "with the reason it was refused.",
    presentation: {
      label: { pending: "Planning memory relief", completed: "Planned memory relief" },
    },
    parameters: z.object({
      refresh: z.boolean().optional().describe("Rebuild instead of serving the cached plan."),
    }),
    async execute({ refresh }) {
      const config = await readConfig();
      if (cachedPlan !== null && refresh !== true && Date.now() - cachedPlan.builtAtMs < 15_000) {
        return renderPlan(cachedPlan, { verbose: true });
      }
      const { plan } = await makePlan(config);
      return renderPlan(plan, { verbose: true });
    },
  });

  bb.agents.registerTool({
    name: "ronda_relieve",
    description:
      "Free memory by stopping candidate ids from ronda_plan, or by asking a BB thread to release " +
      "what it is holding. Always dry-run first and check the total.",
    instructions:
      "ronda_relieve only accepts ids minted by ronda_plan, and re-checks each one against the live " +
      "process table before signalling it. It never touches agents, editors, browsers, containers or " +
      "unclassified processes. Never use `kill` to work around that boundary.",
    presentation: {
      label: { pending: "Freeing memory", completed: "Freed memory" },
    },
    parameters: z.object({
      ids: z.array(z.string().min(1)).min(1).max(100),
      dryRun: z.boolean().describe("True reports what would be stopped without signalling anything."),
    }),
    async execute({ ids, dryRun }) {
      const config = await readConfig();
      const known = ids.filter((id) => cachedCandidates.has(id));
      if (known.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "None of those ids are in the current plan. Run ronda_plan with refresh: true.",
            },
          ],
          isError: true,
        };
      }
      const result = await runRelief(config, known, dryRun);
      const lines = [
        `${dryRun ? "Dry run" : "Applied"}: ${result.succeeded} succeeded, ${result.failed} failed, ` +
          `${formatBytes(result.bytesFreed)} ${dryRun ? "would be released" : "released"}.`,
      ];
      for (const item of result.items) lines.push(`  ${item.ok ? "ok" : "--"} ${item.label}: ${item.detail}`);
      if (known.length < ids.length) {
        lines.push(`  ${ids.length - known.length} ids were not in the current plan.`);
      }
      return lines.join("\n");
    },
  });

  /* ---------------- CLI ---------------- */

  bb.cli.register({
    name: "ronda",
    summary: "Show memory pressure, find what is holding it, and get it back",
    commands: [
      { name: "status", summary: "Memory pressure and the signals behind it", usage: "bb ronda status [--machine <name|hostId>] [--json]" },
      { name: "top", summary: "Largest consumers, by tree and by thread", usage: "bb ronda top [--limit 20] [--machine <name|hostId>] [--json]" },
      { name: "plan", summary: "Relief candidates with ids", usage: "bb ronda plan [--refresh] [--json]" },
      {
        name: "relieve",
        summary: "Free memory (dry run unless --yes)",
        usage: "bb ronda relieve [--id <id>]... [--safe] [--yes] [--json]",
      },
      { name: "log", summary: "What the guard has done", usage: "bb ronda log [--limit 20] [--json]" },
      { name: "restore", summary: "Undo a concurrency throttle", usage: "bb ronda restore" },
      {
        name: "export-metrics",
        summary: "Print the Prometheus text exposition (same payload as GET /metrics)",
        usage: "bb ronda export-metrics",
      },
    ],
    async run(argv) {
      const args = argv.filter((value) => value !== "");
      const json = args.includes("--json");
      const flag = (name: string): string | null => {
        const index = args.indexOf(name);
        return index >= 0 ? (args[index + 1] ?? null) : null;
      };
      const flagAll = (name: string): string[] => {
        const values: string[] = [];
        for (let index = 0; index < args.length; index += 1) {
          if (args[index] === name && args[index + 1] !== undefined) values.push(args[index + 1]);
        }
        return values;
      };
      const command = args.find((value) => !value.startsWith("--")) ?? "status";
      const config = await readConfig();
      const ok = (stdout: string) => ({
        exitCode: 0,
        stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n`,
      });
      const asJson = (value: unknown) => ok(JSON.stringify(value, null, 2));

      const machineFlag = flag("--machine");
      const snapshotForCli = async (): Promise<Snapshot> => {
        const target = await resolveRpcTarget(machineFlag ?? undefined);
        if (target.kind === "local") return snapshot(config);
        return snapshotRemote(config, target.hostId, target.name);
      };

      switch (command) {
        case "status": {
          let snap: Snapshot;
          try {
            snap = await snapshotForCli();
          } catch (cause) {
            return {
              exitCode: 1,
              stderr: `bb ronda status: ${cause instanceof Error ? cause.message : String(cause)}\n`,
            };
          }
          if (json) {
            return asJson(
              (snap.machineId === undefined || snap.machineId === "local")
                ? snap.pressure
                : { ...snap.pressure, machine: snap.machineName, samplingSource: snap.samplingSource ?? null },
            );
          }
          const text = renderPressure(snap.pressure);
          return ok(
            (snap.machineId === undefined || snap.machineId === "local")
              ? text
              : `${text}\n  Machine    ${snap.machineName} (remote via bb.host, sampling: ${snap.samplingSource ?? "unknown"})`,
          );
        }

        case "top": {
          const limit = Math.min(100, Math.max(1, Number(flag("--limit") ?? 20) || 20));
          let snap: Snapshot;
          try {
            snap = await snapshotForCli();
          } catch (cause) {
            return {
              exitCode: 1,
              stderr: `bb ronda top: ${cause instanceof Error ? cause.message : String(cause)}\n`,
            };
          }
          if (json) {
            return asJson({
              consumers: snap.consumers.slice(0, limit),
              threads: snap.threads.slice(0, limit),
              ...((snap.machineId === undefined || snap.machineId === "local")
                ? {}
                : { machine: snap.machineName, samplingSource: snap.samplingSource ?? null }),
            });
          }
          return ok(
            [
              ...((snap.machineId === undefined || snap.machineId === "local")
                ? []
                : [`Machine: ${snap.machineName} (remote via bb.host, sampling: ${snap.samplingSource ?? "unknown"})`, ""]),
              renderConsumers("Largest consumers", snap.consumers, limit),
              "",
              renderConsumers("By BB thread", snap.threads, limit),
            ].join("\n"),
          );
        }

        case "plan": {
          const { plan } = await makePlan(config);
          if (json) return asJson(plan);
          return ok(renderPlan(plan, { verbose: true }));
        }

        case "relieve": {
          const { plan } = await makePlan(config);
          const planIds = new Set(plan.candidates.map((row) => row.id));
          const explicit = flagAll("--id");
          const wantsSafe = args.includes("--safe");
          if (explicit.length === 0 && !wantsSafe) {
            return {
              exitCode: 1,
              stderr: "Nothing selected. Pass --safe for every safe candidate, or --id <id>.\n",
            };
          }
          const ids =
            explicit.length > 0
              ? explicit
              : plan.candidates
                  .filter((row) => row.risk === "safe" && row.action === "terminate")
                  .map((row) => row.id);
          // Asking for every safe candidate and finding none is a healthy
          // answer, not a usage error — say so rather than repeating the flag
          // the user just passed back at them.
          if (ids.length === 0) {
            return ok("No safe candidates: nothing is orphaned or idle. Run `bb ronda plan` to see what is left.");
          }
          const dryRun = !args.includes("--yes");
          // An id the plan never minted is refused here rather than reported as
          // a silent zero. Saying "0 succeeded, 0 failed" to someone who just
          // asked to stop something reads like the command worked.
          const unknown = ids.filter((id) => !planIds.has(id));
          if (unknown.length === ids.length) {
            return {
              exitCode: 1,
              stderr:
                `Not in the current plan: ${unknown.join(", ")}\n` +
                "Ronda only acts on ids from `bb ronda plan`. Run it again for current ids.\n",
            };
          }
          const result = await runRelief(config, ids, dryRun);
          if (json) return asJson({ ...result, unknownIds: unknown });
          const lines = [
            `${dryRun ? "Dry run" : "Applied"}: ${result.succeeded} succeeded, ${result.failed} failed, ` +
              `${formatBytes(result.bytesFreed)} ${dryRun ? "would be released" : "released"}.`,
          ];
          for (const item of result.items) {
            lines.push(`  ${item.ok ? "ok" : "--"} ${item.label}: ${item.detail}`);
          }
          if (unknown.length > 0) {
            lines.push(`  -- ${unknown.length} id(s) were not in the current plan and were ignored.`);
          }
          if (dryRun) lines.push("", "Re-run with --yes to apply.");
          return ok(lines.join("\n"));
        }

        case "log": {
          const limit = Math.min(200, Math.max(1, Number(flag("--limit") ?? 20) || 20));
          const events = store.events(limit);
          if (json) return asJson(events);
          if (events.length === 0) return ok("The guard has not done anything yet.");
          const lines = events.map(
            (event) =>
              // Local time, not UTC. An activity log is read against the
              // user's own memory of what they were doing, and printing
              // "23:26" for something that happened at 19:26 made a stale
              // event look like it had just fired.
              `${formatLocalStamp(event.atMs)}  ` +
              `${event.level.padEnd(8)} ${event.action.padEnd(10)} ${event.detail}`,
          );
          return ok(lines.join("\n"));
        }

        case "restore": {
          const result = await restoreThrottle();
          return result.ok
            ? ok(result.message)
            : { exitCode: 1, stderr: `${result.message}\n` };
        }

        case "export-metrics": {
          // Same builder and same store reads as GET /metrics (Phase 3):
          // the CLI form needs no plugin token and no HTTP server, so an
          // operator can pipe it anywhere a scrape target cannot reach.
          return ok(currentExposition());
        }

        default:
          return { exitCode: 1, stderr: `Unknown command "${command}". Try: status, top, plan, relieve, log, restore, export-metrics.\n` };
      }
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}

export { renderPressure, renderPlan, renderConsumers };
export type { Config };
