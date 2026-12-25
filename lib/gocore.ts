/**
 * Thin shim over the read-only Go core (`bin/ronda-core`, sources in
 * `go/ronda-core/`). Per-call spawn: the binary exits when done, so it
 * costs nothing while idle. Every function here throws `GoCoreError` on any
 * failure (missing binary, timeout, bad output) and the caller falls back
 * to the TypeScript paths in `lib/memory.ts` / `lib/procs.ts`.
 *
 * This module only ever reads: `sample` reads /proc totals, `classify`
 * reads the live process table, `group` rolls classified rows into
 * consumers/threads, and `classify --group` (via `liveGroupGoCore`) does
 * the live read, path attribution, and grouping in one spawn. Nothing here
 * acts on a process; authorization and relief stay in TypeScript
 * (`lib/relieve.ts`), and every Go path falls back to its TypeScript twin
 * in `lib/procs.ts` / `lib/memory.ts`.
 */
import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PRESSURE_LEVELS,
  PROCESS_KINDS,
  type Consumer,
  type CpuCounters,
  type CpuSample,
  type MemorySample,
  type PressureLevel,
  type ProcessRow,
  type TempSample,
  type Thresholds,
} from "./contract";

const execFileAsync = promisify(execFile);

export class GoCoreError extends Error {
  override readonly name = "GoCoreError";
}

export const SAMPLE_TIMEOUT_MS = 5_000;
export const CLASSIFY_TIMEOUT_MS = 15_000;
export const GROUP_TIMEOUT_MS = 10_000;
/** Live classify+attribute+group does classify's /proc read plus grouping; classify's ceiling covers it. */
export const LIVEGROUP_TIMEOUT_MS = CLASSIFY_TIMEOUT_MS;
/** Live classify JSON for a full process table; keep comfortably above it. */
export const GO_CORE_MAX_BUFFER = 16 * 1024 * 1024;
/** Stderr retained for diagnostics on the stdin spawn path; excess drains. */
const STDERR_RETAIN_BYTES = 64 * 1024;
/** Grace after SIGTERM before SIGKILL escalation on the stdin spawn path. */
const KILL_GRACE_MS = 500;

export interface GoSampleOutput {
  atMs: number;
  totalBytes: number;
  freeBytes: number;
  appBytes: number;
  wiredBytes: number;
  compressedBytes: number;
  cachedFileBytes: number;
  purgeableBytes: number;
  headroomBytes: number;
  availableBytes: number;
  usedBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  swapInRate: number;
  swapOutRate: number;
  compressionRatio: number;
  kernelPressure: MemorySample["kernelPressure"];
  usedFraction: number;
  level: PressureLevel;
  reason: string;
  signals: Array<{ level: PressureLevel; detail: string; source: string }>;
  thresholds: Thresholds;
  cadenceMs: number;
  sampleSeconds: number;
  needsProcessTable: boolean;
  /** Additive CPU field; absent when an older binary answers. */
  cpu?: CpuSample;
  /** Additive temp field; absent when an older binary answers. */
  temp?: TempSample;
  /** Phase 4: statfs disks (Go Linux core); absent on older binaries/darwin. */
  disks?: MemorySample["disks"];
  /** Phase 5: cumulative IO counters (Go Linux core); absent on older binaries/darwin. */
  io?: MemorySample["io"];
  loadavg?: { load1: number; load5: number; load15: number } | null;
}

export interface GoProcessRow {
  pid: number;
  ppid: number;
  rssBytes: number;
  ageSeconds: number;
  cpuPercent: number;
  user: string;
  command: string;
  name: string;
  kind: string;
  threadId: string | null;
  port: number | null;
  /** Phase 4: null/absent on ps/darwin paths and older binaries. */
  instantCpuPercent?: number | null;
  deletedExe?: boolean;
  containerIdShort?: string | null;
}

export interface GoClassifyOutput {
  source: string;
  count: number;
  totalRssBytes: number;
  processes: GoProcessRow[];
}

let cachedBin: string | null = null;
let cachedEnvBin: string | undefined;

/**
 * Find the Go binary. Order: `RONDA_CORE_BIN`, then `bin/ronda-core`
 * relative to this module (covers both source layout `lib/` and the bundled
 * `dist/` layout), then `./bin/ronda-core` under the working directory.
 * A successful probe is cached for the life of the plugin load; failures
 * are re-probed on the next call so building the binary late still works.
 */
export function resolveGoCoreBin(): string {
  const envBin = process.env.RONDA_CORE_BIN;
  if (envBin !== undefined && envBin !== "") {
    if (cachedBin !== null && cachedEnvBin === envBin) return cachedBin;
    cachedEnvBin = envBin;
    cachedBin = resolve(envBin);
    return cachedBin;
  }
  if (cachedBin !== null && cachedEnvBin === undefined) return cachedBin;

  if (platform() !== "linux") {
    throw new GoCoreError(`ronda-core is linux-only (this host is ${platform()})`);
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, "..", "bin", "ronda-core"),
    join(moduleDir, "bin", "ronda-core"),
    join(moduleDir, "..", "..", "bin", "ronda-core"),
    join(process.cwd(), "bin", "ronda-core"),
  ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.R_OK | constants.X_OK);
      cachedEnvBin = undefined;
      cachedBin = candidate;
      return candidate;
    } catch {
      // Keep probing the next candidate.
    }
  }
  throw new GoCoreError(`ronda-core binary not found (looked in ${candidates.join(", ")})`);
}

function parseGoCoreOutput<T>(args: string[], stdout: string): T {
  const line = stdout.trim().split("\n")[0] ?? "";
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object") {
      throw new Error("stdout was not a JSON object");
    }
    return parsed as T;
  } catch (cause) {
    throw new GoCoreError(
      `ronda-core ${args[0] ?? ""} returned unparseable output: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
}

async function runGoCore<T>(args: string[], timeoutMs: number): Promise<T> {
  const bin = resolveGoCoreBin();
  let stdout: string;
  try {
    const result = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: GO_CORE_MAX_BUFFER,
      encoding: "utf8",
    });
    stdout = result.stdout;
  } catch (cause) {
    if (
      cause !== null &&
      typeof cause === "object" &&
      "code" in cause &&
      ((cause as { code?: unknown }).code === "ENOENT" ||
        (cause as { code?: unknown }).code === "EACCES")
    ) {
      cachedBin = null;
      cachedEnvBin = undefined;
    }
    const stderr =
      cause !== null && typeof cause === "object" && "stderr" in cause
        ? String((cause as { stderr?: unknown }).stderr ?? "").trim()
        : "";
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new GoCoreError(
      `ronda-core ${args[0] ?? ""} failed: ${message}${stderr === "" ? "" : ` (${stderr.slice(0, 200)})`}`,
    );
  }
  return parseGoCoreOutput<T>(args, stdout);
}

/**
 * Like `runGoCore`, but writes `input` to the child's stdin first.
 * `execFile`'s `input` option is not honoured by this Node version (the
 * child blocks reading an inherited stdin instead), so stdin is written
 * explicitly via `spawn`, with the same timeout and buffer ceiling
 * enforced by hand.
 */
async function runGoCoreWithStdin<T>(
  args: string[],
  input: string,
  timeoutMs: number,
): Promise<T> {
  const bin = resolveGoCoreBin();
  const stdout = await new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const killChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Child already gone; the close handler owns final cleanup.
      }
      // Escalate if the child ignores SIGTERM. This timer deliberately
      // outlives settlement: fail() only stops the timeout timer, and
      // close() clears this one, so a hung child cannot leak past grace.
      if (killTimer !== null) return;
      killTimer = setTimeout(() => {
        killTimer = null;
        if (!closed) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already reaped between the check and the kill.
          }
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const fail = (cause: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        cause instanceof GoCoreError
          ? cause
          : new GoCoreError(
              `ronda-core ${args[0] ?? ""} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
      );
    };
    const timer = setTimeout(() => {
      killChild();
      fail(new GoCoreError(`ronda-core ${args[0] ?? ""} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", (cause) => {
      if (
        cause !== null &&
        typeof cause === "object" &&
        "code" in cause &&
        ((cause as { code?: unknown }).code === "ENOENT" ||
          (cause as { code?: unknown }).code === "EACCES")
      ) {
        cachedBin = null;
        cachedEnvBin = undefined;
      }
      killChild();
      fail(cause);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      outBytes += chunk.length;
      if (outBytes > GO_CORE_MAX_BUFFER) {
        killChild();
        fail(new GoCoreError(`ronda-core ${args[0] ?? ""} exceeded max output buffer`));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      // Retain only the first 64 KiB for diagnostics (the exit path slices
      // 200 chars); keep draining so a flooding child never blocks on the
      // pipe, and stop retaining entirely once settled.
      if (settled || errBytes >= STDERR_RETAIN_BYTES) return;
      const keep = Math.min(chunk.length, STDERR_RETAIN_BYTES - errBytes);
      errChunks.push(chunk.subarray(0, keep));
      errBytes += keep;
    });
    child.on("close", (code) => {
      closed = true;
      clearTimeout(timer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (settled) return;
      settled = true;
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString("utf8").trim().slice(0, 200);
        rejectPromise(
          new GoCoreError(
            `ronda-core ${args[0] ?? ""} failed with exit code ${code}${stderr === "" ? "" : ` (${stderr})`}`,
          ),
        );
        return;
      }
      resolvePromise(Buffer.concat(outChunks).toString("utf8"));
    });
    child.stdin.on("error", (cause) => {
      killChild();
      fail(cause);
    });
    child.stdin.end(input);
  });
  return parseGoCoreOutput<T>(args, stdout);
}

export interface GoSampleOptions {
  sampleSeconds: number;
  thresholds: Thresholds;
  /** Previous swap counters, so the Go rate matches the TS cursor rule. */
  previous: { swapInPages: number; swapOutPages: number; elapsedMs: number } | null;
  /**
   * Previous /proc/stat counters for the CPU delta (cpu.go). The shim
   * owns this per machine, exactly like the swap cursor: it stores the
   * counters a reply emitted and passes them back with an elapsed window.
   */
  previousCpu: { counters: CpuCounters; elapsedMs: number } | null;
}

/** The `--prev-cpu` wire form: eight counters in /proc/stat order. */
export function formatCpuCounters(counters: CpuCounters): string {
  return [
    counters.user,
    counters.nice,
    counters.system,
    counters.idle,
    counters.iowait,
    counters.irq,
    counters.softirq,
    counters.steal,
  ].join(" ");
}

export async function sampleGoCore(options: GoSampleOptions): Promise<GoSampleOutput> {
  const t = options.thresholds;
  const args = [
    "sample",
    "--sample-seconds",
    String(options.sampleSeconds),
    "--watch-percent",
    String(t.watchPercent),
    "--warn-percent",
    String(t.warnPercent),
    "--critical-percent",
    String(t.criticalPercent),
    "--min-headroom-gb",
    String(t.minHeadroomGb),
    "--swap-rate-mb-per-min",
    String(t.swapRateMbPerMin),
  ];
  if (options.previous !== null) {
    args.push(
      "--prev-swapin-pages",
      String(options.previous.swapInPages),
      "--prev-swapout-pages",
      String(options.previous.swapOutPages),
      "--prev-elapsed-ms",
      String(options.previous.elapsedMs),
    );
  }
  if (options.previousCpu !== null) {
    args.push(
      "--prev-cpu",
      formatCpuCounters(options.previousCpu.counters),
      "--prev-cpu-elapsed-ms",
      String(options.previousCpu.elapsedMs),
    );
  }
  const out = await runGoCore<GoSampleOutput>(args, SAMPLE_TIMEOUT_MS);
  if (
    typeof out.level !== "string" ||
    !(PRESSURE_LEVELS as readonly string[]).includes(out.level) ||
    !Array.isArray(out.signals) ||
    typeof out.reason !== "string" ||
    typeof out.totalBytes !== "number" ||
    !Number.isFinite(out.totalBytes) ||
    out.thresholds === null ||
    typeof out.thresholds !== "object"
  ) {
    throw new GoCoreError("ronda-core sample returned an incomplete object");
  }
  return out;
}

export interface GoGroupOutput {
  consumers: Consumer[];
  threads: Consumer[];
  byKind: Array<{ kind: string; bytes: number; count: number }>;
}

/**
 * Roll classified rows into consumers/threads with the Go `group`
 * subcommand, mirroring `groupConsumers`/`groupByThread` in
 * `lib/procs.ts`. The rows and thread titles go in on stdin as one JSON
 * object; the reply is one JSON object with the same `Consumer` shape the
 * TypeScript grouping produces. Any failure throws `GoCoreError` and the
 * caller falls back to the TypeScript grouping.
 */
export async function groupGoCore(
  rows: ProcessRow[],
  titles: Map<string, string>,
): Promise<GoGroupOutput> {
  const input = JSON.stringify({ rows, titles: Object.fromEntries(titles) });
  const out = await runGoCoreWithStdin<GoGroupOutput>(["group"], input, GROUP_TIMEOUT_MS);
  if (!Array.isArray(out.consumers) || !Array.isArray(out.threads) || !Array.isArray(out.byKind)) {
    throw new GoCoreError("ronda-core group returned an incomplete object");
  }
  return out;
}

export interface GoLiveGroupOutput {
  source: string;
  count: number;
  rows: GoProcessRow[];
  consumers: Consumer[];
  threads: Consumer[];
  byKind: Array<{ kind: string; bytes: number; count: number }>;
}

/**
 * One-spawn live path: `classify --group` reads /proc, attributes threadIds
 * by worktree path, and groups, all in the Go core. The thread catalog
 * (titles + pathsByThread from the snapshot's thread cache) goes in on
 * stdin as one JSON object; the reply carries the attributed classify rows
 * plus the group triple in the usual shapes. Any failure (including an old
 * binary that does not know `--group`) throws `GoCoreError` and the caller
 * falls back to the classify + attribute + group spawns.
 */
export async function liveGroupGoCore(
  titles: Map<string, string>,
  paths: Array<{ threadId: string; path: string }>,
): Promise<GoLiveGroupOutput> {
  const input = JSON.stringify({ titles: Object.fromEntries(titles), paths });
  const out = await runGoCoreWithStdin<GoLiveGroupOutput>(
    ["classify", "--group", "--top", "0"],
    input,
    LIVEGROUP_TIMEOUT_MS,
  );
  if (!Array.isArray(out.rows) || !Array.isArray(out.consumers) || !Array.isArray(out.threads)) {
    throw new GoCoreError("ronda-core classify --group returned an incomplete object");
  }
  return out;
}

export async function classifyGoCore(): Promise<GoClassifyOutput> {
  const out = await runGoCore<GoClassifyOutput>(["classify", "--top", "0"], CLASSIFY_TIMEOUT_MS);
  if (!Array.isArray(out.processes)) {
    throw new GoCoreError("ronda-core classify returned no process list");
  }
  return out;
}

/** One Go IO counter, narrowed defensively: finite non-negative numbers only. */
function goIoCounterOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The Go sample fields, narrowed to the `MemorySample` contract. */
export function goSampleToMemorySample(out: GoSampleOutput): MemorySample {
  return {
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
    swapInRate: out.swapInRate,
    swapOutRate: out.swapOutRate,
    compressionRatio: out.compressionRatio,
    kernelPressure: out.kernelPressure ?? null,
    ...(out.cpu !== undefined && out.cpu !== null ? { cpu: out.cpu } : {}),
    ...(out.temp !== undefined && out.temp !== null ? { temp: out.temp } : {}),
    ...(out.disks !== undefined && out.disks !== null ? { disks: out.disks } : {}),
    ...(out.io !== undefined && out.io !== null
      ? {
          io: {
            diskReadBytesTotal: goIoCounterOrNull(out.io.diskReadBytesTotal),
            diskWriteBytesTotal: goIoCounterOrNull(out.io.diskWriteBytesTotal),
            netRxBytesTotal: goIoCounterOrNull(out.io.netRxBytesTotal),
            netTxBytesTotal: goIoCounterOrNull(out.io.netTxBytesTotal),
          },
        }
      : {}),
  };
}

const KIND_SET: ReadonlySet<string> = new Set(PROCESS_KINDS);

/**
 * Map Go rows into the `ProcessRow` shape `groupConsumers` consumes.
 * Kinds the contract does not know become `other` (never a candidate),
 * and rows without a usable pid are dropped.
 */
export function goProcessesToRows(out: GoClassifyOutput): ProcessRow[] {
  return goRowsToProcessRows(out.processes);
}

/** Map a `classify --group` reply's rows into the `ProcessRow` shape. */
export function goLiveGroupToRows(out: GoLiveGroupOutput): ProcessRow[] {
  return goRowsToProcessRows(out.rows);
}

function goRowsToProcessRows(processes: GoProcessRow[]): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const row of processes) {
    if (typeof row.pid !== "number" || !Number.isFinite(row.pid)) continue;
    rows.push({
      pid: row.pid,
      ppid: typeof row.ppid === "number" && Number.isFinite(row.ppid) ? row.ppid : 0,
      rssBytes: typeof row.rssBytes === "number" && Number.isFinite(row.rssBytes) ? row.rssBytes : 0,
      ageSeconds:
        typeof row.ageSeconds === "number" && Number.isFinite(row.ageSeconds) ? row.ageSeconds : 0,
      cpuPercent:
        typeof row.cpuPercent === "number" && Number.isFinite(row.cpuPercent) ? row.cpuPercent : 0,
      user: typeof row.user === "string" ? row.user : "",
      command: typeof row.command === "string" ? row.command : "",
      name: typeof row.name === "string" && row.name !== "" ? row.name : (row.command ?? ""),
      kind: KIND_SET.has(row.kind) ? (row.kind as ProcessRow["kind"]) : "other",
      threadId: typeof row.threadId === "string" ? row.threadId : null,
      port: typeof row.port === "number" && Number.isFinite(row.port) ? row.port : null,
      instantCpuPercent:
        typeof row.instantCpuPercent === "number" && Number.isFinite(row.instantCpuPercent)
          ? row.instantCpuPercent
          : null,
      deletedExe: row.deletedExe === true,
      containerIdShort: typeof row.containerIdShort === "string" ? row.containerIdShort : null,
    });
  }
  return rows;
}
