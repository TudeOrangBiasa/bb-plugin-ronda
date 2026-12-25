/**
 * Ronda's bb.host entry: runs on the enrolled target machine (the Mac)
 * and answers two read-only RPCs for the server entry.
 *
 *   sample    memory totals + pressure grade for the target machine
 *   snapshot  attributed rows + consumers/threads/byKind for the target
 *
 * Primary path on each: the embedded darwin Go binary
 * (lib/host-binary-data.ts, extracted into the persistent dataDir by
 * lib/host-binary.ts; classify --group does read+attribute+group in one
 * spawn, exactly as the linux server path does). On ANY Go failure -
 * extraction, exec, timeout, malformed output - the handler falls back
 * to the TypeScript implementations imported here (lib/memory.ts
 * sampleDarwin, lib/procs.ts readProcesses + grouping), so a broken
 * binary degrades to slower-but-correct remote sampling, never to a
 * crashed handler and never to silently-local data. `samplingSource`
 * on every reply says which core answered ("go-darwin" | "ts-darwin").
 *
 * Rows cap: host RPC output is limited to 8 MiB, so `rows` is trimmed to
 * the HOST_ROWS_CAP largest rows by RSS. consumers/threads/byKind are
 * computed over the FULL table before trimming and are unaffected; only
 * the server's per-row lookups for low-RSS members see less (see
 * lib/host-contract.ts). rowsTotal/rowsTruncated report the trim.
 *
 * This module deliberately does not import lib/gocore.ts: that shim
 * resolves the linux bin/ronda-core path and would drag linux-only
 * strings into the host bundle. The two small mappings it needs are
 * duplicated here (goRowsToProcessRows equivalent below).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import {
  HOST_ROWS_CAP,
  hostContract,
  type HostSampleInput,
  type HostSampleOutput,
  type HostSnapshotInput,
  type HostSnapshotOutput,
} from "./lib/host-contract";
import { ensureHostBinary } from "./lib/host-binary";
import { sampleMemory, type RateCursor } from "./lib/memory";
import {
  attributeByPath,
  groupByThread,
  groupConsumers,
  helperThreadIdsFromTitles,
  readProcesses,
  stripHelperThreadConsumers,
  stripHelperThreadRows,
  totalsByKind,
} from "./lib/procs";
import { hostGoSamplingSource, hostTsSamplingSource } from "./lib/machine-target";
import { evaluatePressure, usedFraction } from "./lib/pressure";
import { cadenceMs } from "./lib/policy";
import { PROCESS_KINDS, type ProcessRow } from "./lib/contract";

const GO_SAMPLE_TIMEOUT_MS = 10_000;
const GO_SNAPSHOT_TIMEOUT_MS = 15_000;
/** Go stdout cap inside the host; the RPC output limit is also 8 MiB. */
const GO_STDOUT_CAP_BYTES = 8 * 1024 * 1024;
/** Retain first 64 KiB of stderr for diagnostics; excess drains. */
const GO_STDERR_RETAIN_BYTES = 64 * 1024;

const liveChildren = new Set<ChildProcess>();

function killAllChildren(): void {
  for (const child of liveChildren) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }
  liveChildren.clear();
}

interface GoResult {
  stdout: string;
}

/**
 * Spawn the extracted Go binary, feeding optional stdin JSON, with a hard
 * timeout, an abort signal, and an 8 MiB stdout cap. Rejects on any
 * failure; the caller decides the TS fallback.
 */
function runGoBinary(
  bin: string,
  args: string[],
  options: { stdin?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<GoResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    liveChildren.add(child);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    const cleanup = (): void => {
      liveChildren.delete(child);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (cause: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill("SIGKILL");
      } catch {
        // Already reaped.
      }
      rejectPromise(cause instanceof Error ? cause : new Error(String(cause)));
    };
    const onAbort = (): void => fail(new Error(`ronda-core ${args[0]} aborted`));
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        fail(new Error(`ronda-core ${args[0]} aborted before spawn`));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(
      () => fail(new Error(`ronda-core ${args[0]} timed out after ${options.timeoutMs}ms`)),
      options.timeoutMs,
    );
    child.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > GO_STDOUT_CAP_BYTES) {
        fail(new Error(`ronda-core ${args[0]} exceeded ${GO_STDOUT_CAP_BYTES} byte stdout cap`));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      // Retain first 64 KiB for diagnostics; keep draining so a verbose child never blocks.
      if (settled || errBytes >= GO_STDERR_RETAIN_BYTES) return;
      const keep = Math.min(chunk.length, GO_STDERR_RETAIN_BYTES - errBytes);
      errChunks.push(chunk.subarray(0, keep));
      errBytes += keep;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString("utf8").trim().slice(0, 200);
        rejectPromise(
          new Error(
            `ronda-core ${args[0]} exited ${code}${stderr === "" ? "" : ` (${stderr})`}`,
          ),
        );
        return;
      }
      resolvePromise({ stdout: Buffer.concat(outChunks).toString("utf8") });
    });
    child.stdin.on("error", () => {
      // The close/error handlers own the verdict.
    });
    if (options.stdin === undefined) child.stdin.end();
    else child.stdin.end(options.stdin);
  });
}

function parseGoJsonObject(args0: string, stdout: string): Record<string, unknown> {
  const line = stdout.trim().split("\n")[0] ?? "";
  const parsed: unknown = JSON.parse(line);
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`ronda-core ${args0} returned a non-object`);
  }
  return parsed as Record<string, unknown>;
}

const KIND_SET: ReadonlySet<string> = new Set(PROCESS_KINDS);

function nullableRowNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Go classify rows -> panel ProcessRow shape (gocore.goRowsToProcessRows twin). */
function goRowsToProcessRows(processes: unknown[]): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const raw of processes) {
    const row = raw as Partial<ProcessRow> & { kind?: unknown };
    if (typeof row.pid !== "number" || !Number.isFinite(row.pid)) continue;
    const kind =
      typeof row.kind === "string" && KIND_SET.has(row.kind)
        ? (row.kind as ProcessRow["kind"])
        : "other";
    rows.push({
      pid: row.pid,
      ppid: typeof row.ppid === "number" && Number.isFinite(row.ppid) ? row.ppid : 0,
      rssBytes:
        typeof row.rssBytes === "number" && Number.isFinite(row.rssBytes) ? row.rssBytes : 0,
      ageSeconds:
        typeof row.ageSeconds === "number" && Number.isFinite(row.ageSeconds)
          ? row.ageSeconds
          : 0,
      cpuPercent:
        typeof row.cpuPercent === "number" && Number.isFinite(row.cpuPercent)
          ? row.cpuPercent
          : 0,
      user: typeof row.user === "string" ? row.user : "",
      command: typeof row.command === "string" ? row.command : "",
      name: typeof row.name === "string" && row.name !== "" ? row.name : (row.command ?? ""),
      kind,
      threadId: typeof row.threadId === "string" ? row.threadId : null,
      port: typeof row.port === "number" && Number.isFinite(row.port) ? row.port : null,
      instantCpuPercent: nullableRowNum(row.instantCpuPercent),
      deletedExe: row.deletedExe === true,
      containerIdShort: typeof row.containerIdShort === "string" ? row.containerIdShort : null,
    });
  }
  return rows;
}

/**
 * Cap returned rows to the HOST_ROWS_CAP largest by RSS. consumers/
 * threads/byKind were computed over the full table before this runs, so
 * trimming rows does not change the plan's candidates; it only limits
 * per-row detail the server can look up for members below the cap.
 */
function capRows(rows: ProcessRow[]): { rows: ProcessRow[]; total: number; truncated: boolean } {
  if (rows.length <= HOST_ROWS_CAP) return { rows, total: rows.length, truncated: false };
  const sorted = [...rows].sort((a, b) => b.rssBytes - a.rssBytes);
  return { rows: sorted.slice(0, HOST_ROWS_CAP), total: rows.length, truncated: true };
}

/** Go sample `cpu` object -> host contract cpu, or null when absent/misshapen. */
function mapGoCpu(raw: unknown): HostSampleOutput["cpu"] {
  if (raw === null || typeof raw !== "object") return null;
  const cpu = raw as Record<string, unknown>;
  const nullableNum = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const countersRaw = cpu.counters;
  const counters =
    countersRaw !== null && typeof countersRaw === "object"
      ? (() => {
          const c = countersRaw as Record<string, unknown>;
          const fields = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"] as const;
          const values = fields.map((field) => nullableNum(c[field]));
          if (values.some((value) => value === null)) return null;
          return {
            user: values[0] as number,
            nice: values[1] as number,
            system: values[2] as number,
            idle: values[3] as number,
            iowait: values[4] as number,
            irq: values[5] as number,
            softirq: values[6] as number,
            steal: values[7] as number,
          };
        })()
      : null;
  return {
    usedPercent: nullableNum(cpu.usedPercent),
    userPercent: nullableNum(cpu.userPercent),
    systemPercent: nullableNum(cpu.systemPercent),
    idlePercent: nullableNum(cpu.idlePercent),
    load1: nullableNum(cpu.load1),
    load5: nullableNum(cpu.load5),
    load15: nullableNum(cpu.load15),
    cores: nullableNum(cpu.cores),
    counters,
    ioWaitPercent: nullableNum(cpu.ioWaitPercent),
    avgFreqMHz: nullableNum(cpu.avgFreqMHz),
  };
}

/** Go sample `temp` object -> host contract temp, or null when absent/misshapen. */
function mapGoTemp(raw: unknown): HostSampleOutput["temp"] {
  if (raw === null || typeof raw !== "object") return null;
  const temp = raw as Record<string, unknown>;
  const nullableNum = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  // Busy percents cross a trust boundary here (subprocess stdout), so
  // anything outside 0..100 is dropped to null rather than trusted.
  const busyNum = (value: unknown): number | null => {
    const n = nullableNum(value);
    return n !== null && n >= 0 && n <= 100 ? n : null;
  };
  return {
    cpuCelsius: nullableNum(temp.cpuCelsius),
    gpuCelsius: nullableNum(temp.gpuCelsius),
    source: typeof temp.source === "string" ? temp.source : null,
    thermalPressure: typeof temp.thermalPressure === "string" ? temp.thermalPressure : null,
    cpuSpeedLimitPercent: nullableNum(temp.cpuSpeedLimitPercent),
    gpuBusyPercent: busyNum(temp.gpuBusyPercent),
    vcnBusyPercent: busyNum(temp.vcnBusyPercent),
    fanRpm: nullableNum(temp.fanRpm),
  };
}

/** Go sample `io` object -> host contract io, or null when absent/misshapen (darwin Go). */
function mapGoIo(raw: unknown): HostSampleOutput["io"] {
  if (raw === null || typeof raw !== "object") return null;
  const io = raw as Record<string, unknown>;
  const counter = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    diskReadBytesTotal: counter(io.diskReadBytesTotal),
    diskWriteBytesTotal: counter(io.diskWriteBytesTotal),
    netRxBytesTotal: counter(io.netRxBytesTotal),
    netTxBytesTotal: counter(io.netTxBytesTotal),
  };
}

async function sampleViaGo(
  binPath: string,
  input: HostSampleInput,
  signal?: AbortSignal,
): Promise<HostSampleOutput> {
  const t = input.thresholds;
  const args = [
    "sample",
    "--sample-seconds",
    String(input.sampleSeconds),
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
  if (input.prevSwapInPages !== undefined && input.prevSwapOutPages !== undefined) {
    args.push(
      "--prev-swapin-pages",
      String(input.prevSwapInPages),
      "--prev-swapout-pages",
      String(input.prevSwapOutPages),
      "--prev-elapsed-ms",
      String(input.prevElapsedMs ?? 0),
    );
  }
  if (input.prevCpu !== undefined && input.prevCpu !== "") {
    // Forwarded for contract parity; the darwin binary ignores it
    // (its percents come from `top -l 2`, no cursor needed).
    args.push("--prev-cpu", input.prevCpu, "--prev-cpu-elapsed-ms", String(input.prevElapsedMs ?? 0));
  }
  const { stdout } = await runGoBinary(binPath, args, {
    timeoutMs: GO_SAMPLE_TIMEOUT_MS,
    signal,
  });
  const out = parseGoJsonObject("sample", stdout);
  const num = (key: string): number => {
    const value = out[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`ronda-core sample missing numeric ${key}`);
    }
    return value;
  };
  const signalsRaw = out.signals;
  if (!Array.isArray(signalsRaw) || typeof out.level !== "string" || typeof out.reason !== "string") {
    throw new Error("ronda-core sample returned an incomplete object");
  }
  const signals = signalsRaw.map((raw) => {
    const s = raw as { level?: unknown; detail?: unknown };
    return {
      level: s.level as HostSampleOutput["signals"][number]["level"],
      detail: typeof s.detail === "string" ? s.detail : "",
    };
  });
  return {
    atMs: num("atMs"),
    totalBytes: num("totalBytes"),
    freeBytes: num("freeBytes"),
    appBytes: num("appBytes"),
    wiredBytes: num("wiredBytes"),
    compressedBytes: num("compressedBytes"),
    cachedFileBytes: num("cachedFileBytes"),
    purgeableBytes: num("purgeableBytes"),
    headroomBytes: num("headroomBytes"),
    usedBytes: num("usedBytes"),
    swapTotalBytes: num("swapTotalBytes"),
    swapUsedBytes: num("swapUsedBytes"),
    swapInRate: num("swapInRate"),
    swapOutRate: num("swapOutRate"),
    compressionRatio: num("compressionRatio"),
    kernelPressure:
      out.kernelPressure === "normal" || out.kernelPressure === "warn" || out.kernelPressure === "critical"
        ? out.kernelPressure
        : null,
    level: out.level as HostSampleOutput["level"],
    reason: out.reason,
    signals,
    usedFraction: typeof out.usedFraction === "number" ? out.usedFraction : 0,
    cadenceMs: typeof out.cadenceMs === "number" ? out.cadenceMs : 0,
    sampleSeconds: typeof out.sampleSeconds === "number" ? out.sampleSeconds : input.sampleSeconds,
    needsProcessTable: out.needsProcessTable === true,
    samplingSource: hostGoSamplingSource(process.platform),
    swapInPages: typeof out.swapInPages === "number" ? out.swapInPages : null,
    swapOutPages: typeof out.swapOutPages === "number" ? out.swapOutPages : null,
    pageSize: typeof out.pageSize === "number" ? out.pageSize : null,
    cpu: mapGoCpu(out.cpu),
    temp: mapGoTemp(out.temp),
    io: mapGoIo(out.io),
  };
}

async function sampleViaTs(
  input: HostSampleInput,
  signal?: AbortSignal,
): Promise<HostSampleOutput> {
  void signal;
  const previous: RateCursor | null =
    input.prevSwapInPages !== undefined && input.prevSwapOutPages !== undefined
      ? {
          atMs: Date.now() - (input.prevElapsedMs ?? 0),
          swapInPages: input.prevSwapInPages,
          swapOutPages: input.prevSwapOutPages,
          pageSize: 4096,
        }
      : null;
  const { sample, cursor } = await sampleMemory(previous);
  const pressure = evaluatePressure(sample, input.thresholds);
  // Phase 4: the host-contract sample has no disks field (darwin hosts
  // never statfs); drop it so the strict output shape stays exact.
  const { disks: _disks, ...hostSample } = sample;
  return {
    ...hostSample,
    level: pressure.level,
    reason: pressure.reason,
    signals: pressure.signals,
    usedFraction: usedFraction(sample),
    cadenceMs: cadenceMs({ sampleSeconds: input.sampleSeconds }, pressure.level),
    sampleSeconds: input.sampleSeconds,
    needsProcessTable: pressure.level !== "ok",
    samplingSource: hostTsSamplingSource(process.platform),
    swapInPages: cursor.swapInPages,
    swapOutPages: cursor.swapOutPages,
    pageSize: cursor.pageSize,
  };
}

async function snapshotViaGo(
  binPath: string,
  input: HostSnapshotInput,
  signal?: AbortSignal,
): Promise<HostSnapshotOutput> {
  const stdin = JSON.stringify({ titles: input.titles, paths: input.paths });
  const { stdout } = await runGoBinary(
    binPath,
    ["classify", "--group", "--top", "0"],
    { stdin, timeoutMs: GO_SNAPSHOT_TIMEOUT_MS, signal },
  );
  const out = parseGoJsonObject("classify", stdout);
  if (!Array.isArray(out.rows) || !Array.isArray(out.consumers) || !Array.isArray(out.threads)) {
    throw new Error("ronda-core classify --group returned an incomplete object");
  }
  if (out.rows.length === 0) throw new Error("ronda-core classify --group returned no rows");
  const helperThreadIds = helperThreadIdsFromTitles(new Map(Object.entries(input.titles)));
  const fullRows = stripHelperThreadRows(
    goRowsToProcessRows(out.rows as unknown[]),
    helperThreadIds,
  );
  let consumers = stripHelperThreadConsumers(
    out.consumers as HostSnapshotOutput["consumers"],
    helperThreadIds,
  );
  let threads = (out.threads as HostSnapshotOutput["threads"]).filter(
    (consumer) => consumer.threadId === null || !helperThreadIds.has(consumer.threadId),
  );
  if (input.minBytes !== undefined) {
    // The Go live-group spawn groups at the default floor; regroup in TS
    // over the full (pre-cap) rows when the server asked for a custom one.
    const titles = new Map(Object.entries(input.titles));
    consumers = groupConsumers(fullRows, titles, { minBytes: input.minBytes });
    threads = groupByThread(consumers, titles);
  }
  const capped = capRows(fullRows);
  return {
    rows: capped.rows,
    consumers,
    threads,
    byKind: (Array.isArray(out.byKind) ? out.byKind : []) as HostSnapshotOutput["byKind"],
    samplingSource: hostGoSamplingSource(process.platform),
    rowsTotal: capped.total,
    rowsTruncated: capped.truncated,
  };
}

async function snapshotViaTs(input: HostSnapshotInput): Promise<HostSnapshotOutput> {
  const titles = new Map(Object.entries(input.titles));
  const helperThreadIds = helperThreadIdsFromTitles(titles);
  const rawRows = await readProcesses();
  const rows = stripHelperThreadRows(attributeByPath(rawRows, input.paths), helperThreadIds);
  const consumers =
    input.minBytes === undefined
      ? groupConsumers(rows, titles)
      : groupConsumers(rows, titles, { minBytes: input.minBytes });
  const threads = groupByThread(consumers, titles);
  const capped = capRows(rows);
  return {
    rows: capped.rows,
    consumers,
    threads,
    byKind: totalsByKind(consumers),
    samplingSource: hostTsSamplingSource(process.platform),
    rowsTotal: capped.total,
    rowsTruncated: capped.truncated,
  };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    sample: async (input, context) => {
      // The embedded binary is darwin-only. On any other platform never
      // extract or exec it (it would fail and mislabel the reply): sample
      // via the TS core directly, labelled by this platform ("ts-linux").
      if (process.platform !== "darwin") return sampleViaTs(input, context.signal);
      if (input.useGoCore === false) return sampleViaTs(input, context.signal);
      try {
        const binPath = await ensureHostBinary(context.experimental_paths.dataDir);
        return await sampleViaGo(binPath, input, context.signal);
      } catch {
        return sampleViaTs(input, context.signal);
      }
    },
    snapshot: async (input, context) => {
      if (process.platform !== "darwin") return snapshotViaTs(input);
      if (input.useGoCore === false) return snapshotViaTs(input);
      try {
        const binPath = await ensureHostBinary(context.experimental_paths.dataDir);
        return await snapshotViaGo(binPath, input, context.signal);
      } catch {
        return snapshotViaTs(input);
      }
    },
  },
  dispose: () => killAllChildren(),
});
