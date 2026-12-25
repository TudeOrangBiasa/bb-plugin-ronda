/**
 * What Ronda keeps between samples.
 *
 * Almost nothing, deliberately. Memory is a live quantity — the process table
 * is re-read every sample and never cached — so the only things worth
 * persisting are the two that would otherwise be lost across a reload: a
 * downsampled history so the chart survives a restart, and the guard's own
 * activity log, which is the record of every automatic decision the plugin
 * made on the user's behalf.
 */
import type { Database, Statement } from "better-sqlite3";
import {
  MONITOR_MAX_COUNT,
  type GuardEvent,
  type HistoryPoint,
  type MemorySample,
  type MetricPoint,
  type Monitor,
  type MonitorState,
  type MonitorStripPoint,
  type MonitorUpsertInput,
  type MonitorWithUptime,
  type PressureLevel,
  type ProbeResult,
} from "./contract";
import { truncateProbeError, validateMonitorUrl } from "./probes";

export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS samples (
     at_ms INTEGER PRIMARY KEY,
     used_bytes INTEGER NOT NULL,
     headroom_bytes INTEGER NOT NULL,
     swap_used_bytes INTEGER NOT NULL,
     compressed_bytes INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS samples_at ON samples (at_ms DESC)`,
  `CREATE TABLE IF NOT EXISTS guard_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at_ms INTEGER NOT NULL,
     level TEXT NOT NULL,
     headroom_bytes INTEGER NOT NULL,
     used_fraction REAL NOT NULL,
     action TEXT NOT NULL,
     detail TEXT NOT NULL,
     bytes_freed INTEGER NOT NULL,
     thread_id TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS guard_events_at ON guard_events (at_ms DESC)`,
  // Multi-range metrics (Phase 1): full-fidelity raw samples, then 1-minute
  // rollups. Append-only at the end so existing databases upgrade untouched.
  // Future retention settings belong in lib/contract.ts configSchema, wired
  // through server.ts settings; Phase 1 keeps them as constants below.
  `CREATE TABLE IF NOT EXISTS metric_samples (
     machine_key TEXT NOT NULL,
     at_ms INTEGER NOT NULL,
     cpu_used_percent REAL,
     load1 REAL,
     mem_used_percent REAL,
     headroom_bytes INTEGER,
     swap_used_bytes INTEGER,
     compressed_bytes INTEGER,
     cpu_celsius REAL,
     gpu_celsius REAL,
     gpu_busy_percent REAL,
     vcn_busy_percent REAL,
     PRIMARY KEY (machine_key, at_ms)
   )`,
  `CREATE TABLE IF NOT EXISTS metric_rollups (
     machine_key TEXT NOT NULL,
     bucket_start_ms INTEGER NOT NULL,
     cpu_avg REAL,
     cpu_peak REAL,
     mem_avg REAL,
     headroom_min INTEGER,
     headroom_avg INTEGER,
     swap_used_max INTEGER,
     cpu_temp_max REAL,
     gpu_temp_max REAL,
     gpu_busy_peak REAL,
     vcn_busy_peak REAL,
     n INTEGER NOT NULL,
     PRIMARY KEY (machine_key, bucket_start_ms)
   )`,
  `CREATE INDEX IF NOT EXISTS metric_samples_machine_at ON metric_samples (machine_key, at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS metric_rollups_machine_bucket ON metric_rollups (machine_key, bucket_start_ms DESC)`,
  // Service monitors (Phase 2): user-defined HTTP(S) targets the guard
  // probes on their own interval, plus the bounded probe history the
  // uptime percentages and 60-bucket strips are computed from. Append-only
  // at the end, CREATE IF NOT EXISTS, like every migration above.
  `CREATE TABLE IF NOT EXISTS monitors (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT,
     url TEXT,
     interval_sec INTEGER,
     expected_min INTEGER,
     expected_max INTEGER,
     timeout_sec INTEGER,
     enabled INTEGER,
     created_at_ms INTEGER,
     last_status_code INTEGER,
     last_latency_ms INTEGER,
     last_ok INTEGER,
     consecutive_failures INTEGER,
     down_since_ms INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS probe_results (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     monitor_id INTEGER,
     at_ms INTEGER,
     ok INTEGER,
     status_code INTEGER,
     latency_ms INTEGER,
     error TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS probe_results_monitor_at ON probe_results (monitor_id, at_ms DESC)`,
  // Phase 4 extras: per-sample host telemetry that does not earn a column
  // on metric_samples (iowait, cpu freq, fan, disk use). One row per
  // accepted metric sample, same 10s throttle; swept at the 48h raw
  // retention with no rollup, so points older than that read null extras.
  `CREATE TABLE IF NOT EXISTS metric_extras (
     machine_key TEXT NOT NULL,
     at_ms INTEGER NOT NULL,
     io_wait_percent REAL,
     avg_freq_mhz REAL,
     fan_rpm REAL,
     disk_root_use_percent REAL,
     disk_storage_use_percent REAL,
     PRIMARY KEY (machine_key, at_ms)
   )`,
  // Phase 5 bandwidth rates: one row per accepted metric sample that had a
  // previous IO counter reading to delta against (the first sample for a
  // machine only seeds the in-memory counters and writes no row). Rates are
  // averages over the guard interval between the two samples, so short
  // bursts smooth out. Swept at the 48h raw retention with no rollup, so
  // older history points read null rates.
  `CREATE TABLE IF NOT EXISTS metric_rates (
     machine_key TEXT NOT NULL,
     at_ms INTEGER NOT NULL,
     disk_read_bps REAL,
     disk_write_bps REAL,
     net_rx_bps REAL,
     net_tx_bps REAL,
     PRIMARY KEY (machine_key, at_ms)
   )`,
];

/** Six hours at a ten-second sample. Enough to see a build tip the machine over. */
const HISTORY_RETENTION_MS = 6 * 3_600_000;
const EVENT_RETENTION = 500;

/* Multi-range metrics retention (Phase 1 constants; a future settings toggle
 * would surface these through configSchema in lib/contract.ts). */
export const METRIC_RAW_RETENTION_MS = 48 * 3_600_000;
export const METRIC_ROLLUP_RETENTION_MS = 90 * 24 * 3_600_000;
export const METRIC_BUCKET_MS = 60_000;
export const METRIC_SAMPLE_THROTTLE_MS = 10_000;
export const METRIC_RANGE_MIN_MS = 60_000;
export const METRIC_RANGE_MAX_MS = 2_592_000_000; // 30 days
export const METRIC_TARGET_MIN = 50;
export const METRIC_TARGET_MAX = 1000;
const METRIC_MACHINE_KEY_MAX = 128;

/* Service-monitor bounds (Phase 2). The zod boundary schema in
 * lib/contract.ts rejects out-of-range input; these clamps are the store's
 * defensive second line for internal callers, same layering as the metric
 * clamps above. */
export const PROBE_RETENTION_MS = 90 * 24 * 3_600_000;
export const MONITOR_INTERVAL_MIN_SEC = 30;
export const MONITOR_INTERVAL_MAX_SEC = 3600;
export const MONITOR_TIMEOUT_MIN_SEC = 2;
export const MONITOR_TIMEOUT_MAX_SEC = 60;
export const MONITOR_NAME_MAX_CHARS = 80;
/** Consecutive failures at which a monitor transitions to down (and the
 * guard writes its monitor-down event). One failure reddens the strip and
 * clears lastOk, but does not yet declare the service down. */
export const MONITOR_DOWN_THRESHOLD = 2;
/** Cooldown for monitor-down agent escalation (Phase 3), separate from the
 * 20-minute memory-pressure escalation cooldown meta. A flapping monitor
 * transitions down repeatedly; 15 minutes bounds the thread spam it can cause. */
export const MONITOR_ESCALATION_COOLDOWN_MS = 15 * 60_000;
/** Meta key holding the last monitor-escalation time (epoch ms). */
export const MONITOR_ESCALATION_META_KEY = "last-monitor-escalation";

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Derived display state for one monitor row (see MonitorState in contract). */
export function monitorStateOf(monitor: Monitor): MonitorState {
  if (!monitor.enabled) return "paused";
  if (monitor.lastOk === null) return "pending";
  if (monitor.consecutiveFailures >= MONITOR_DOWN_THRESHOLD) return "down";
  if (monitor.lastOk === false) return "pending";
  return "up";
}

export interface MonitorEscalationDecisionInput {
  /** True only on the probe that transitions a monitor to down. */
  transitionedDown: boolean;
  /** The agentEscalation setting: the operator opted in to agent threads. */
  agentEscalation: boolean;
  /** The configured escalation project id, or null when unset. */
  escalationProjectId: string | null;
  /** Last monitor-escalation time from meta, or null when never escalated. */
  lastMonitorEscalationMs: number | null;
  nowMs: number;
  cooldownMs?: number;
}

/**
 * Pure decision seam for monitor-down escalation (Phase 3): escalate only on
 * a down transition, only when escalation is enabled and a project is
 * configured, and only outside the monitor cooldown window. Kept pure so the
 * wiring in server.ts can be tested without spawning real threads.
 */
export function shouldEscalateMonitor(input: MonitorEscalationDecisionInput): boolean {
  if (!input.transitionedDown) return false;
  if (!input.agentEscalation) return false;
  if (input.escalationProjectId === null || input.escalationProjectId === "") return false;
  const cooldownMs = input.cooldownMs ?? MONITOR_ESCALATION_COOLDOWN_MS;
  if (input.lastMonitorEscalationMs !== null && input.nowMs - input.lastMonitorEscalationMs <= cooldownMs) {
    return false;
  }
  return true;
}

/** Defensive clamp for internal callers; the RPC boundary rejects out-of-range input via zod. */
export function clampMetricsRangeMs(rangeMs: number): number {
  if (!Number.isFinite(rangeMs)) return METRIC_RANGE_MIN_MS;
  return Math.min(METRIC_RANGE_MAX_MS, Math.max(METRIC_RANGE_MIN_MS, Math.round(rangeMs)));
}

export function clampMetricsTargetPoints(targetPoints: number): number {
  if (!Number.isFinite(targetPoints)) return 400;
  return Math.min(METRIC_TARGET_MAX, Math.max(METRIC_TARGET_MIN, Math.round(targetPoints)));
}

export function normalizeMachineKey(machineKey: string): string {
  const trimmed = String(machineKey ?? "").trim().slice(0, METRIC_MACHINE_KEY_MAX);
  return trimmed.length > 0 ? trimmed : "local";
}

export interface MetricsHistoryResult {
  points: MetricPoint[];
  resolutionMs: number;
  source: "raw" | "rollup" | "merged";
}

export interface RecordProbeInput {
  atMs: number;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
}

export interface RecordProbeOutcome {
  ok: boolean;
  /** True only on the failure that reaches MONITOR_DOWN_THRESHOLD consecutive failures. */
  transitionedDown: boolean;
  /** True on the first success after a down state (>= threshold failures). */
  transitionedUp: boolean;
  consecutiveFailures: number;
}

export interface MonitorUptimeResult {
  uptimePercent: number | null;
  /** Exactly the requested bucket count (default 60), oldest first, over the requested window. */
  points: MonitorStripPoint[];
}

function extrasNumOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

/** Phase 5: most recent bandwidth rates for one machine, for the overview tiles. */
export interface LatestRates {
  atMs: number;
  /** Milliseconds between atMs and the caller's now (never negative). */
  ageMs: number;
  diskReadBps: number | null;
  diskWriteBps: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
}

interface IoCounterReading {
  atMs: number;
  diskReadBytesTotal: number | null;
  diskWriteBytesTotal: number | null;
  netRxBytesTotal: number | null;
  netTxBytesTotal: number | null;
}

/** A cumulative counter becomes a rate only over a forward delta; reset/wrap reads null. */
function counterRateBps(current: number | null, previous: number | null, deltaMs: number): number | null {
  if (current === null || previous === null || deltaMs <= 0) return null;
  const deltaBytes = current - previous;
  if (deltaBytes < 0) return null;
  return (deltaBytes * 1000) / deltaMs;
}

/** Counter sanitizer for the store boundary: finite, non-negative numbers only. */
function ioCounterOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Disk use percent for one path from a sample's disks list, or null. */
export function diskUsePercentForPath(
  disks: MemorySample["disks"] | undefined,
  path: string,
): number | null {
  if (disks === null || disks === undefined) return null;
  const entry = disks.find((disk) => disk.path === path);
  return entry === undefined ? null : extrasNumOrNull(entry.usePercent);
}

export class Store {
  private readonly insertSample: Statement;
  private readonly insertEvent: Statement;
  private readonly insertMetric: Statement;
  private readonly insertExtras: Statement;
  private readonly insertRates: Statement;
  /** Last accepted metric sample time per machine, keyed on sample.atMs (never wall clock). */
  private readonly lastMetricAtMs = new Map<string, number>();
  /** Previous IO counters per machine (Phase 5), in-memory only: a restart reseeds with null rates. */
  private readonly prevIoCounters = new Map<string, IoCounterReading>();

  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.insertSample = db.prepare(
      `INSERT OR REPLACE INTO samples (at_ms, used_bytes, headroom_bytes, swap_used_bytes, compressed_bytes)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.insertEvent = db.prepare(
      `INSERT INTO guard_events (at_ms, level, headroom_bytes, used_fraction, action, detail, bytes_freed, thread_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertMetric = db.prepare(
      `INSERT OR REPLACE INTO metric_samples
         (machine_key, at_ms, cpu_used_percent, load1, mem_used_percent, headroom_bytes,
          swap_used_bytes, compressed_bytes, cpu_celsius, gpu_celsius, gpu_busy_percent, vcn_busy_percent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertExtras = db.prepare(
      `INSERT OR REPLACE INTO metric_extras
         (machine_key, at_ms, io_wait_percent, avg_freq_mhz, fan_rpm,
          disk_root_use_percent, disk_storage_use_percent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertRates = db.prepare(
      `INSERT OR REPLACE INTO metric_rates
         (machine_key, at_ms, disk_read_bps, disk_write_bps, net_rx_bps, net_tx_bps)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
  }

  getMeta<T>(key: string): T | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    if (row === undefined) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: unknown): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`)
      .run(key, JSON.stringify(value));
  }

  deleteMeta(key: string): void {
    this.db.prepare(`DELETE FROM meta WHERE key = ?`).run(key);
  }

  /**
   * Retention is swept on a timer, not on every insert.
   *
   * The sweep costs more than the insert it would accompany, and running it
   * every sample would mean a scan-and-delete every few seconds to remove rows
   * that are only expiring once an hour. Sweeping every ten minutes bounds the
   * table just as well.
   */
  private lastPruneMs = 0;

  recordSample(sample: MemorySample): void {
    this.insertSample.run(
      sample.atMs,
      sample.usedBytes,
      sample.headroomBytes,
      sample.swapUsedBytes,
      sample.compressedBytes,
    );
    this.pruneIfDue(Date.now());
  }

  /** The existing ten-minute prune, extended to the metric tables. */
  private pruneIfDue(nowMs: number): void {
    if (nowMs - this.lastPruneMs <= 600_000) return;
    this.lastPruneMs = nowMs;
    this.db.prepare(`DELETE FROM samples WHERE at_ms < ?`).run(nowMs - HISTORY_RETENTION_MS);
    this.sweepMetrics(nowMs);
  }

  /**
   * Record one full-fidelity metric row for a machine.
   *
   * Throttled to at most one row per machine per 10 s, judged on sample.atMs
   * (not wall clock) so replays and tests are deterministic. The guard loop
   * cadence is the normal caller; this is only a backstop.
   */
  recordMetricSample(machineKey: string, sample: MemorySample): void {
    const key = normalizeMachineKey(machineKey);
    const last = this.lastMetricAtMs.get(key);
    if (last !== undefined && sample.atMs - last < METRIC_SAMPLE_THROTTLE_MS) return;
    this.insertMetric.run(
      key,
      sample.atMs,
      sample.cpu?.usedPercent ?? null,
      sample.cpu?.load1 ?? null,
      sample.totalBytes > 0 ? (sample.usedBytes / sample.totalBytes) * 100 : null,
      sample.headroomBytes,
      sample.swapUsedBytes,
      sample.compressedBytes,
      sample.temp?.cpuCelsius ?? null,
      sample.temp?.gpuCelsius ?? null,
      sample.temp?.gpuBusyPercent ?? null,
      sample.temp?.vcnBusyPercent ?? null,
    );
    // Phase 4: one extras row per accepted metric sample (the throttle
    // above gates both writes). Nulls are kept as nulls, never invented.
    this.insertExtras.run(
      key,
      sample.atMs,
      extrasNumOrNull(sample.cpu?.ioWaitPercent),
      extrasNumOrNull(sample.cpu?.avgFreqMHz),
      extrasNumOrNull(sample.temp?.fanRpm),
      diskUsePercentForPath(sample.disks, "/"),
      diskUsePercentForPath(sample.disks, "/mnt/storage"),
    );
    // Phase 5 rates: delta the cumulative IO counters against the previous
    // accepted sample for this machine. The first sample with IO data only
    // seeds the counters (no rate row, so no fabricated first rate). A
    // sample with no usable counter at all (TS fallback nulls, darwin)
    // writes no row and leaves the previous reading untouched. A counter
    // that went backwards (reset/wrap/reboot) reads null for that channel
    // and the new value becomes the next delta base.
    if (sample.io !== null && sample.io !== undefined) {
      const current: IoCounterReading = {
        atMs: sample.atMs,
        diskReadBytesTotal: ioCounterOrNull(sample.io.diskReadBytesTotal),
        diskWriteBytesTotal: ioCounterOrNull(sample.io.diskWriteBytesTotal),
        netRxBytesTotal: ioCounterOrNull(sample.io.netRxBytesTotal),
        netTxBytesTotal: ioCounterOrNull(sample.io.netTxBytesTotal),
      };
      const hasUsableCounter =
        current.diskReadBytesTotal !== null ||
        current.diskWriteBytesTotal !== null ||
        current.netRxBytesTotal !== null ||
        current.netTxBytesTotal !== null;
      if (hasUsableCounter) {
        const previous = this.prevIoCounters.get(key);
        if (previous !== undefined) {
          const deltaMs = current.atMs - previous.atMs;
          this.insertRates.run(
            key,
            current.atMs,
            counterRateBps(current.diskReadBytesTotal, previous.diskReadBytesTotal, deltaMs),
            counterRateBps(current.diskWriteBytesTotal, previous.diskWriteBytesTotal, deltaMs),
            counterRateBps(current.netRxBytesTotal, previous.netRxBytesTotal, deltaMs),
            counterRateBps(current.netTxBytesTotal, previous.netTxBytesTotal, deltaMs),
          );
        }
        this.prevIoCounters.set(key, current);
      }
    }
    this.lastMetricAtMs.set(key, sample.atMs);
    this.pruneIfDue(sample.atMs);
  }

  /**
   * Roll raw rows older than the raw retention window into 1-minute buckets,
   * then expire old rollups. Idempotent by construction: each bucket is
   * recomputed from the raw rows still present (INSERT OR REPLACE), and raw
   * rows are deleted only after their bucket is written, in one statement.
   * Only buckets fully before the cutoff are rolled, so a bucket straddling
   * the cutoff is never half-written and half-deleted.
   */
  sweepMetrics(nowMs: number): void {
    const cutoffMs = nowMs - METRIC_RAW_RETENTION_MS;
    const rollupBeforeBucketMs = Math.floor(cutoffMs / METRIC_BUCKET_MS) * METRIC_BUCKET_MS;
    if (rollupBeforeBucketMs > 0) {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO metric_rollups
             (machine_key, bucket_start_ms, cpu_avg, cpu_peak, mem_avg, headroom_min,
              headroom_avg, swap_used_max, cpu_temp_max, gpu_temp_max, gpu_busy_peak, vcn_busy_peak, n)
           SELECT machine_key,
                  CAST(at_ms / ? AS INTEGER) * ? AS bucket_start_ms,
                  AVG(cpu_used_percent), MAX(cpu_used_percent), AVG(mem_used_percent),
                  MIN(headroom_bytes), AVG(headroom_bytes), MAX(swap_used_bytes),
                  MAX(cpu_celsius), MAX(gpu_celsius), MAX(gpu_busy_percent), MAX(vcn_busy_percent),
                  COUNT(*)
           FROM metric_samples
           WHERE at_ms < ?
           GROUP BY machine_key, bucket_start_ms`,
        )
        .run(METRIC_BUCKET_MS, METRIC_BUCKET_MS, rollupBeforeBucketMs);
      this.db.prepare(`DELETE FROM metric_samples WHERE at_ms < ?`).run(rollupBeforeBucketMs);
    }
    this.db
      .prepare(`DELETE FROM metric_rollups WHERE bucket_start_ms < ?`)
      .run(nowMs - METRIC_ROLLUP_RETENTION_MS);
    // Probe history retires on the same 90-day horizon as the rollups, in
    // the same sweep (which the ten-minute prune drives). One statement.
    this.db
      .prepare(`DELETE FROM probe_results WHERE at_ms < ?`)
      .run(nowMs - PROBE_RETENTION_MS);
    // Phase 4 extras retire at the raw retention (48h) with no rollup:
    // metricsHistory points older than that therefore read null extras.
    this.db
      .prepare(`DELETE FROM metric_extras WHERE at_ms < ?`)
      .run(nowMs - METRIC_RAW_RETENTION_MS);
    // Phase 5 rates retire with the extras, same 48h horizon, no rollup:
    // rollup history points therefore read null rates.
    this.db
      .prepare(`DELETE FROM metric_rates WHERE at_ms < ?`)
      .run(nowMs - METRIC_RAW_RETENTION_MS);
  }

  /**
   * Range query for the charts. Raw rows for ranges up to 48 h. Beyond
   * 48 h (Phase 2 merge): the rollup segment covers [start, rawCutoff) and
   * the raw segment covers [rawCutoff, now], where rawCutoff is now minus
   * the 48 h raw retention, stitched into one ascending series. Each
   * segment is downsampled proportionally to its share of the range
   * (rollupTarget = round(target * rollupLen / range), rawTarget = the
   * remainder), so the total never exceeds targetPoints. Bucket widths
   * are per segment: rollup buckets are anchored at the range start with
   * width ceil(rollupLen / rollupTarget), raw buckets are anchored at
   * rawCutoff with width ceil(rawLen / rawTarget). Anchoring both segments
   * at their own starts is what guarantees the seam: every rollup bucket
   * starts strictly before rawCutoff, every raw bucket starts at or after
   * it, so the merged series is strictly ascending with no duplicate or
   * out-of-order point at the join. The <= 48 h raw path keeps its
   * Phase 1 epoch-aligned buckets unchanged.
   *
   * Rollup point semantics (documented choice): cpu/mem use bucket averages,
   * temps and busy use bucket peaks (the worst a minute got), and headroom
   * uses headroom_min, because the headroom chart is a safety line and the
   * honest series is the lowest headroom in the bucket, not its average.
   * load1 and compressed are only stored raw, so they are null on rollup
   * points and present on raw points, including the raw tail of a merged
   * series. `resolutionMs` on a merged result is the rollup segment width
   * (the coarser of the two); the raw tail is finer.
   */
  metricsHistory(
    machineKey: string,
    rangeMs: number,
    targetPoints = 400,
    nowMs: number = Date.now(),
  ): MetricsHistoryResult {
    const key = normalizeMachineKey(machineKey);
    const range = clampMetricsRangeMs(rangeMs);
    const target = clampMetricsTargetPoints(targetPoints);
    const startMs = nowMs - range;

    if (range <= METRIC_RAW_RETENTION_MS) {
      const widthMs = Math.max(1, Math.ceil(range / target));
      const rows = this.db
        .prepare(
          `SELECT ? + MIN(?, CAST((s.at_ms - ?) / ? AS INTEGER)) * ? AS bucket_ms,
                  AVG(s.cpu_used_percent) AS cpu_used_percent,
                  AVG(s.load1) AS load1,
                  AVG(s.mem_used_percent) AS mem_used_percent,
                  MIN(s.headroom_bytes) AS headroom_bytes,
                  MAX(s.swap_used_bytes) AS swap_used_bytes,
                  AVG(s.compressed_bytes) AS compressed_bytes,
                  MAX(s.cpu_celsius) AS cpu_celsius,
                  MAX(s.gpu_celsius) AS gpu_celsius,
                  MAX(s.gpu_busy_percent) AS gpu_busy_percent,
                  MAX(s.vcn_busy_percent) AS vcn_busy_percent,
                  AVG(e.io_wait_percent) AS io_wait_percent,
                  AVG(e.avg_freq_mhz) AS avg_freq_mhz,
                  AVG(e.fan_rpm) AS fan_rpm,
                  AVG(e.disk_root_use_percent) AS disk_root_use_percent,
                  AVG(e.disk_storage_use_percent) AS disk_storage_use_percent,
                  AVG(r.disk_read_bps) AS disk_read_bps,
                  AVG(r.disk_write_bps) AS disk_write_bps,
                  AVG(r.net_rx_bps) AS net_rx_bps,
                  AVG(r.net_tx_bps) AS net_tx_bps
           FROM metric_samples s
           LEFT JOIN metric_extras e ON e.machine_key = s.machine_key AND e.at_ms = s.at_ms
           LEFT JOIN metric_rates r ON r.machine_key = s.machine_key AND r.at_ms = s.at_ms
           WHERE s.machine_key = ? AND s.at_ms >= ? AND s.at_ms <= ?
           GROUP BY bucket_ms ORDER BY bucket_ms ASC`,
        )
        .all(startMs, target - 1, startMs, widthMs, widthMs, key, startMs, nowMs) as Array<Record<string, number | null>>;
      return {
        points: rows.map((row) => ({
          atMs: row.bucket_ms ?? 0,
          cpuUsedPercent: row.cpu_used_percent,
          load1: row.load1,
          memUsedPercent: row.mem_used_percent,
          headroomBytes: row.headroom_bytes,
          swapUsedBytes: row.swap_used_bytes,
          compressedBytes: row.compressed_bytes,
          cpuCelsius: row.cpu_celsius,
          gpuCelsius: row.gpu_celsius,
          gpuBusyPercent: row.gpu_busy_percent,
          vcnBusyPercent: row.vcn_busy_percent,
          ioWaitPercent: row.io_wait_percent,
          avgFreqMHz: row.avg_freq_mhz,
          fanRpm: row.fan_rpm,
          diskRootUsePercent: row.disk_root_use_percent,
          diskStorageUsePercent: row.disk_storage_use_percent,
          diskReadBps: row.disk_read_bps,
          diskWriteBps: row.disk_write_bps,
          netRxBps: row.net_rx_bps,
          netTxBps: row.net_tx_bps,
        })),
        resolutionMs: widthMs,
        source: "raw",
      };
    }

    // Merged path (range > 48 h): rollup segment + raw tail, per the doc
    // comment above. Segment-relative bucket anchoring keeps each segment
    // within its proportional share of targetPoints and the seam strict.
    const rawCutoffMs = nowMs - METRIC_RAW_RETENTION_MS;
    const rollupLenMs = rawCutoffMs - startMs;
    const rawLenMs = range - rollupLenMs;
    let rollupTarget = Math.max(1, Math.round((target * rollupLenMs) / range));
    let rawTarget = target - rollupTarget;
    if (rawTarget < 1) {
      rawTarget = 1;
      rollupTarget = target - 1;
    }
    const rollupWidthMs = Math.max(1, Math.ceil(rollupLenMs / rollupTarget));
    const rawWidthMs = Math.max(1, Math.ceil(rawLenMs / rawTarget));

    const rollupRows = this.db
      .prepare(
        `SELECT ? + CAST((bucket_start_ms - ?) / ? AS INTEGER) * ? AS bucket_ms,
                AVG(cpu_avg) AS cpu_used_percent,
                AVG(mem_avg) AS mem_used_percent,
                MIN(headroom_min) AS headroom_bytes,
                MAX(swap_used_max) AS swap_used_bytes,
                MAX(cpu_temp_max) AS cpu_celsius,
                MAX(gpu_temp_max) AS gpu_celsius,
                MAX(gpu_busy_peak) AS gpu_busy_percent,
                MAX(vcn_busy_peak) AS vcn_busy_percent
         FROM metric_rollups
         WHERE machine_key = ? AND bucket_start_ms >= ? AND bucket_start_ms < ?
         GROUP BY bucket_ms ORDER BY bucket_ms ASC`,
      )
      .all(
        startMs,
        startMs,
        rollupWidthMs,
        rollupWidthMs,
        key,
        startMs,
        rawCutoffMs,
      ) as Array<Record<string, number | null>>;

    const rawRows = this.db
      .prepare(
        `SELECT ? + MIN(?, CAST((s.at_ms - ?) / ? AS INTEGER)) * ? AS bucket_ms,
                AVG(s.cpu_used_percent) AS cpu_used_percent,
                AVG(s.load1) AS load1,
                AVG(s.mem_used_percent) AS mem_used_percent,
                MIN(s.headroom_bytes) AS headroom_bytes,
                MAX(s.swap_used_bytes) AS swap_used_bytes,
                AVG(s.compressed_bytes) AS compressed_bytes,
                MAX(s.cpu_celsius) AS cpu_celsius,
                MAX(s.gpu_celsius) AS gpu_celsius,
                MAX(s.gpu_busy_percent) AS gpu_busy_percent,
                MAX(s.vcn_busy_percent) AS vcn_busy_percent,
                AVG(e.io_wait_percent) AS io_wait_percent,
                AVG(e.avg_freq_mhz) AS avg_freq_mhz,
                AVG(e.fan_rpm) AS fan_rpm,
                AVG(e.disk_root_use_percent) AS disk_root_use_percent,
                AVG(e.disk_storage_use_percent) AS disk_storage_use_percent,
                AVG(r.disk_read_bps) AS disk_read_bps,
                AVG(r.disk_write_bps) AS disk_write_bps,
                AVG(r.net_rx_bps) AS net_rx_bps,
                AVG(r.net_tx_bps) AS net_tx_bps
         FROM metric_samples s
         LEFT JOIN metric_extras e ON e.machine_key = s.machine_key AND e.at_ms = s.at_ms
         LEFT JOIN metric_rates r ON r.machine_key = s.machine_key AND r.at_ms = s.at_ms
         WHERE s.machine_key = ? AND s.at_ms >= ? AND s.at_ms <= ?
         GROUP BY bucket_ms ORDER BY bucket_ms ASC`,
      )
      .all(
        rawCutoffMs,
        rawTarget - 1,
        rawCutoffMs,
        rawWidthMs,
        rawWidthMs,
        key,
        rawCutoffMs,
        nowMs,
      ) as Array<Record<string, number | null>>;

    return {
      points: [
        ...rollupRows.map((row) => ({
          atMs: row.bucket_ms ?? 0,
          cpuUsedPercent: row.cpu_used_percent,
          load1: null,
          memUsedPercent: row.mem_used_percent,
          headroomBytes: row.headroom_bytes,
          swapUsedBytes: row.swap_used_bytes,
          compressedBytes: null,
          cpuCelsius: row.cpu_celsius,
          gpuCelsius: row.gpu_celsius,
          gpuBusyPercent: row.gpu_busy_percent,
          vcnBusyPercent: row.vcn_busy_percent,
          // Extras are not rolled up (Phase 4): rollup points read null.
          ioWaitPercent: null,
          avgFreqMHz: null,
          fanRpm: null,
          diskRootUsePercent: null,
          diskStorageUsePercent: null,
          // Rates are not rolled up either (Phase 5): null on rollup points.
          diskReadBps: null,
          diskWriteBps: null,
          netRxBps: null,
          netTxBps: null,
        })),
        ...rawRows.map((row) => ({
          atMs: row.bucket_ms ?? 0,
          cpuUsedPercent: row.cpu_used_percent,
          load1: row.load1,
          memUsedPercent: row.mem_used_percent,
          headroomBytes: row.headroom_bytes,
          swapUsedBytes: row.swap_used_bytes,
          compressedBytes: row.compressed_bytes,
          cpuCelsius: row.cpu_celsius,
          gpuCelsius: row.gpu_celsius,
          gpuBusyPercent: row.gpu_busy_percent,
          vcnBusyPercent: row.vcn_busy_percent,
          ioWaitPercent: row.io_wait_percent,
          avgFreqMHz: row.avg_freq_mhz,
          fanRpm: row.fan_rpm,
          diskRootUsePercent: row.disk_root_use_percent,
          diskStorageUsePercent: row.disk_storage_use_percent,
          diskReadBps: row.disk_read_bps,
          diskWriteBps: row.disk_write_bps,
          netRxBps: row.net_rx_bps,
          netTxBps: row.net_tx_bps,
        })),
      ],
      resolutionMs: rollupWidthMs,
      source: "merged",
    };
  }

  /* ---------------------------------------------------------------- */
  /* Service monitors (Phase 2)                                        */
  /* ---------------------------------------------------------------- */

  private monitorFromRow(row: {
    id: number;
    name: string | null;
    url: string | null;
    interval_sec: number | null;
    expected_min: number | null;
    expected_max: number | null;
    timeout_sec: number | null;
    enabled: number | null;
    created_at_ms: number | null;
    last_status_code: number | null;
    last_latency_ms: number | null;
    last_ok: number | null;
    consecutive_failures: number | null;
    down_since_ms: number | null;
  }): Monitor {
    return {
      id: row.id,
      name: row.name ?? "",
      url: row.url ?? "",
      intervalSec: row.interval_sec ?? 60,
      expectedMin: row.expected_min ?? 200,
      expectedMax: row.expected_max ?? 399,
      timeoutSec: row.timeout_sec ?? 10,
      enabled: row.enabled === 1,
      createdAtMs: row.created_at_ms ?? 0,
      lastStatusCode: row.last_status_code,
      lastLatencyMs: row.last_latency_ms,
      lastOk: row.last_ok === null ? null : row.last_ok === 1,
      consecutiveFailures: row.consecutive_failures ?? 0,
      downSinceMs: row.down_since_ms,
    };
  }

  private monitorRowById(id: number): Monitor | null {
    const row = this.db.prepare(`SELECT * FROM monitors WHERE id = ?`).get(id) as
      | Parameters<Store["monitorFromRow"]>[0]
      | undefined;
    return row === undefined ? null : this.monitorFromRow(row);
  }

  listMonitors(): Monitor[] {
    const rows = this.db.prepare(`SELECT * FROM monitors ORDER BY id ASC`).all() as Array<
      Parameters<Store["monitorFromRow"]>[0]
    >;
    return rows.map((row) => this.monitorFromRow(row));
  }

  /**
   * Insert a monitor, or update it when `id` is given. Validation proper
   * lives at the RPC boundary (zod in lib/contract.ts); the clamps here
   * are defensive for internal callers: interval 30..3600 s, timeout
   * 2..60 s, expected range 100..599 with min<=max (swapped if reversed),
   * name trimmed and bounded to 80 chars, URL re-validated with the same
   * rule the boundary uses (http/https, no embedded credentials). New
   * monitors start enabled; updates preserve the enabled flag (toggle is
   * its own RPC). Inserting past MONITOR_MAX_COUNT throws.
   */
  upsertMonitor(input: MonitorUpsertInput): Monitor {
    const name = String(input.name ?? "").trim().slice(0, MONITOR_NAME_MAX_CHARS);
    if (name.length === 0) throw new Error("Monitor name is required.");
    const url = String(input.url ?? "").trim();
    const urlError = validateMonitorUrl(url);
    if (urlError !== null) throw new Error(urlError);
    const intervalSec = clampInt(input.intervalSec, 60, MONITOR_INTERVAL_MIN_SEC, MONITOR_INTERVAL_MAX_SEC);
    const timeoutSec = clampInt(input.timeoutSec, 10, MONITOR_TIMEOUT_MIN_SEC, MONITOR_TIMEOUT_MAX_SEC);
    let expectedMin = clampInt(input.expectedMin, 200, 100, 599);
    let expectedMax = clampInt(input.expectedMax, 399, 100, 599);
    if (expectedMin > expectedMax) [expectedMin, expectedMax] = [expectedMax, expectedMin];

    if (input.id !== undefined) {
      const existing = this.monitorRowById(input.id);
      if (existing === null) throw new Error(`Monitor ${input.id} not found.`);
      this.db
        .prepare(
          `UPDATE monitors SET name = ?, url = ?, interval_sec = ?, expected_min = ?,
             expected_max = ?, timeout_sec = ? WHERE id = ?`,
        )
        .run(name, url, intervalSec, expectedMin, expectedMax, timeoutSec, input.id);
      return this.monitorRowById(input.id) ?? existing;
    }

    const count = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM monitors`).get() as { n: number }
    ).n;
    if (count >= MONITOR_MAX_COUNT) {
      throw new Error(`Maximum of ${MONITOR_MAX_COUNT} monitors reached. Delete one before adding another.`);
    }
    const info = this.db
      .prepare(
        `INSERT INTO monitors
           (name, url, interval_sec, expected_min, expected_max, timeout_sec, enabled,
            created_at_ms, last_status_code, last_latency_ms, last_ok, consecutive_failures, down_since_ms)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, 0, NULL)`,
      )
      .run(name, url, intervalSec, expectedMin, expectedMax, timeoutSec, Date.now());
    const created = this.monitorRowById(Number(info.lastInsertRowid));
    if (created === null) throw new Error("Monitor insert did not persist.");
    return created;
  }

  /** Delete a monitor and every probe result it owns. Returns whether a row went away. */
  deleteMonitor(id: number): boolean {
    const run = this.db.transaction((monitorId: number) => {
      this.db.prepare(`DELETE FROM probe_results WHERE monitor_id = ?`).run(monitorId);
      const info = this.db.prepare(`DELETE FROM monitors WHERE id = ?`).run(monitorId);
      return info.changes > 0;
    });
    return run(id);
  }

  setMonitorEnabled(id: number, enabled: boolean): Monitor {
    const info = this.db
      .prepare(`UPDATE monitors SET enabled = ? WHERE id = ?`)
      .run(enabled ? 1 : 0, id);
    if (info.changes === 0) throw new Error(`Monitor ${id} not found.`);
    const updated = this.monitorRowById(id);
    if (updated === null) throw new Error(`Monitor ${id} not found.`);
    return updated;
  }

  /**
   * Record one probe outcome and fold it into the monitor's last-* fields,
   * atomically. Transition rule (documented choice): the monitor
   * transitions to down on the failure that reaches
   * MONITOR_DOWN_THRESHOLD (2) consecutive failures, and back up on the
   * first success after that. A single failure is visible in the strip and
   * in lastOk immediately, but fires no transition; `downSinceMs` starts
   * at the first failure of the current streak and clears on success.
   */
  recordProbeResult(monitorId: number, result: RecordProbeInput): RecordProbeOutcome {
    const run = this.db.transaction((input: RecordProbeInput): RecordProbeOutcome => {
      const row = this.db.prepare(`SELECT * FROM monitors WHERE id = ?`).get(monitorId) as
        | Parameters<Store["monitorFromRow"]>[0]
        | undefined;
      if (row === undefined) throw new Error(`Monitor ${monitorId} not found.`);
      const previous = this.monitorFromRow(row);
      const consecutiveFailures = input.ok ? 0 : previous.consecutiveFailures + 1;
      const transitionedDown =
        !input.ok &&
        previous.consecutiveFailures < MONITOR_DOWN_THRESHOLD &&
        consecutiveFailures >= MONITOR_DOWN_THRESHOLD;
      const transitionedUp = input.ok && previous.consecutiveFailures >= MONITOR_DOWN_THRESHOLD;
      const downSinceMs = input.ok
        ? null
        : previous.consecutiveFailures > 0 && previous.downSinceMs !== null
          ? previous.downSinceMs
          : input.atMs;
      const latencyMs =
        input.latencyMs === null || !Number.isFinite(input.latencyMs)
          ? null
          : Math.max(0, Math.round(input.latencyMs));
      this.db
        .prepare(
          `INSERT INTO probe_results (monitor_id, at_ms, ok, status_code, latency_ms, error)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          monitorId,
          input.atMs,
          input.ok ? 1 : 0,
          input.statusCode,
          latencyMs,
          input.error === null ? null : truncateProbeError(input.error),
        );
      this.db
        .prepare(
          `UPDATE monitors SET last_status_code = ?, last_latency_ms = ?, last_ok = ?,
             consecutive_failures = ?, down_since_ms = ? WHERE id = ?`,
        )
        .run(input.statusCode, latencyMs, input.ok ? 1 : 0, consecutiveFailures, downSinceMs, monitorId);
      return { ok: input.ok, transitionedDown, transitionedUp, consecutiveFailures };
    });
    return run(result);
  }

  private uptimePercent(monitorId: number, windowMs: number, nowMs: number): number | null {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(ok), 0) AS s FROM probe_results
         WHERE monitor_id = ? AND at_ms >= ? AND at_ms <= ?`,
      )
      .get(monitorId, nowMs - windowMs, nowMs) as { n: number; s: number };
    if (row.n === 0) return null;
    return Math.round((row.s / row.n) * 1000) / 10;
  }

  /**
   * Uptime over a window, plus a fixed-count bucket strip for it: the
   * window is divided into `bucketCount` equal buckets ending at nowMs
   * (default 60, the 24h strip60; Phase 3 passes 90 for the 90-day strip).
   * A bucket is false if any probe in it failed, true if at least one
   * probe ran and none failed, and null if none ran. Percent is ok probes
   * over all probes in the window, rounded to one decimal, null when
   * nothing was probed.
   *
   * Buckets are aggregated in SQL (one row per non-empty bucket), never
   * by scanning every probe row into JS: a 90-day window at a 60-second
   * cadence is ~130k rows per monitor, and the list payload is polled.
   */
  monitorUptime(
    monitorId: number,
    windowMs: number,
    nowMs: number = Date.now(),
    bucketCount = 60,
  ): MonitorUptimeResult {
    const window = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 86_400_000;
    const buckets = Number.isFinite(bucketCount) ? Math.min(366, Math.max(1, Math.round(bucketCount))) : 60;
    const startMs = nowMs - window;
    const widthMs = window / buckets;
    const rows = this.db
      .prepare(
        `SELECT CAST((at_ms - ?) / ? AS INTEGER) AS bucket_idx,
                COUNT(*) AS n, COALESCE(SUM(ok), 0) AS s
         FROM probe_results
         WHERE monitor_id = ? AND at_ms >= ? AND at_ms <= ?
         GROUP BY bucket_idx ORDER BY bucket_idx ASC`,
      )
      .all(startMs, widthMs, monitorId, startMs, nowMs) as Array<{
      bucket_idx: number;
      n: number;
      s: number;
    }>;
    const anyProbe = new Array<boolean>(buckets).fill(false);
    const anyFailure = new Array<boolean>(buckets).fill(false);
    for (const row of rows) {
      const index = Math.min(buckets - 1, Math.max(0, row.bucket_idx));
      anyProbe[index] = true;
      if (row.s < row.n) anyFailure[index] = true;
    }
    return {
      uptimePercent: this.uptimePercent(monitorId, window, nowMs),
      points: anyProbe.map((probed, index) => ({
        atMs: Math.round(startMs + index * widthMs),
        ok: !probed ? null : anyFailure[index] ? false : true,
      })),
    };
  }

  /**
   * Most recent bandwidth rates for a machine (Phase 5), or null when no
   * rate row exists yet (fewer than two IO samples, or no IO source).
   * `ageMs` ages the row against the caller's clock so the overview can
   * tell a fresh guard interval from a stale one after a restart.
   */
  latestRates(machineKey: string, nowMs: number = Date.now()): LatestRates | null {
    const key = normalizeMachineKey(machineKey);
    const row = this.db
      .prepare(
        `SELECT at_ms, disk_read_bps, disk_write_bps, net_rx_bps, net_tx_bps
         FROM metric_rates WHERE machine_key = ? ORDER BY at_ms DESC LIMIT 1`,
      )
      .get(key) as
      | {
          at_ms: number;
          disk_read_bps: number | null;
          disk_write_bps: number | null;
          net_rx_bps: number | null;
          net_tx_bps: number | null;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      atMs: row.at_ms,
      ageMs: Math.max(0, nowMs - row.at_ms),
      diskReadBps: row.disk_read_bps,
      diskWriteBps: row.disk_write_bps,
      netRxBps: row.net_rx_bps,
      netTxBps: row.net_tx_bps,
    };
  }

  /**
   * The newest stored metric row for a machine, as a MetricPoint, or null
   * when nothing has been recorded yet. Used by the Prometheus export when
   * no live sample is in memory (see lib/prometheus.ts). This is a single
   * row from metric_samples, not a bucket aggregate.
   */
  latestMetricSample(machineKey: string): MetricPoint | null {
    const key = normalizeMachineKey(machineKey);
    const row = this.db
      .prepare(
        `SELECT s.at_ms AS at_ms, s.cpu_used_percent AS cpu_used_percent, s.load1 AS load1,
                s.mem_used_percent AS mem_used_percent, s.headroom_bytes AS headroom_bytes,
                s.swap_used_bytes AS swap_used_bytes, s.compressed_bytes AS compressed_bytes,
                s.cpu_celsius AS cpu_celsius, s.gpu_celsius AS gpu_celsius,
                s.gpu_busy_percent AS gpu_busy_percent, s.vcn_busy_percent AS vcn_busy_percent,
                e.io_wait_percent AS io_wait_percent, e.avg_freq_mhz AS avg_freq_mhz,
                e.fan_rpm AS fan_rpm, e.disk_root_use_percent AS disk_root_use_percent,
                e.disk_storage_use_percent AS disk_storage_use_percent
         FROM metric_samples s
         LEFT JOIN metric_extras e ON e.machine_key = s.machine_key AND e.at_ms = s.at_ms
         WHERE s.machine_key = ? ORDER BY s.at_ms DESC LIMIT 1`,
      )
      .get(key) as
      | {
          at_ms: number;
          cpu_used_percent: number | null;
          load1: number | null;
          mem_used_percent: number | null;
          headroom_bytes: number | null;
          swap_used_bytes: number | null;
          compressed_bytes: number | null;
          cpu_celsius: number | null;
          gpu_celsius: number | null;
          gpu_busy_percent: number | null;
          vcn_busy_percent: number | null;
          io_wait_percent: number | null;
          avg_freq_mhz: number | null;
          fan_rpm: number | null;
          disk_root_use_percent: number | null;
          disk_storage_use_percent: number | null;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      atMs: row.at_ms,
      cpuUsedPercent: row.cpu_used_percent,
      memUsedPercent: row.mem_used_percent,
      load1: row.load1,
      headroomBytes: row.headroom_bytes,
      swapUsedBytes: row.swap_used_bytes,
      compressedBytes: row.compressed_bytes,
      cpuCelsius: row.cpu_celsius,
      gpuCelsius: row.gpu_celsius,
      gpuBusyPercent: row.gpu_busy_percent,
      vcnBusyPercent: row.vcn_busy_percent,
      ioWaitPercent: row.io_wait_percent,
      avgFreqMHz: row.avg_freq_mhz,
      fanRpm: row.fan_rpm,
      diskRootUsePercent: row.disk_root_use_percent,
      diskStorageUsePercent: row.disk_storage_use_percent,
    };
  }

  recentProbeResults(monitorId: number, limit = 50): ProbeResult[] {
    const bounded = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.round(limit))) : 50;
    const rows = this.db
      .prepare(`SELECT * FROM probe_results WHERE monitor_id = ? ORDER BY at_ms DESC, id DESC LIMIT ?`)
      .all(monitorId, bounded) as Array<{
      id: number;
      monitor_id: number;
      at_ms: number;
      ok: number;
      status_code: number | null;
      latency_ms: number | null;
      error: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      monitorId: row.monitor_id,
      atMs: row.at_ms,
      ok: row.ok === 1,
      statusCode: row.status_code,
      latencyMs: row.latency_ms,
      error: row.error,
    }));
  }

  /** Every monitor with its derived state, 24h/7d uptime, 60-bucket strip, and 90-day strip. */
  monitorsWithUptime(nowMs: number = Date.now()): MonitorWithUptime[] {
    const dayMs = 86_400_000;
    return this.listMonitors().map((monitor) => {
      const strip = this.monitorUptime(monitor.id, dayMs, nowMs);
      const strip90 = this.monitorUptime(monitor.id, 90 * dayMs, nowMs, 90);
      const lastChecked = this.recentProbeResults(monitor.id, 1)[0];
      return {
        monitor,
        state: monitorStateOf(monitor),
        uptime24h: strip.uptimePercent,
        uptime7d: this.uptimePercent(monitor.id, 7 * dayMs, nowMs),
        strip60: strip.points,
        strip90: strip90.points,
        lastLatencyMs: monitor.lastLatencyMs,
        lastCheckedAtMs: lastChecked?.atMs ?? null,
        lastError: lastChecked?.error ?? null,
      };
    });
  }

  /**
   * History for the chart, thinned to a target point count.
   *
   * Six hours of ten-second samples is 2160 rows for a sparkline a few hundred
   * pixels wide. Bucketing by nth-row keeps the shape and the extremes without
   * shipping twenty times more data than the chart can draw.
   */
  history(limit = 240): HistoryPoint[] {
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM samples`).get() as { n: number }
    ).n;
    const stride = Math.max(1, Math.ceil(total / limit));
    const rows = this.db
      .prepare(
        `SELECT at_ms, used_bytes, headroom_bytes, swap_used_bytes, compressed_bytes
         FROM (SELECT *, ROW_NUMBER() OVER (ORDER BY at_ms) AS rn FROM samples)
         WHERE rn % ? = 0 ORDER BY at_ms`,
      )
      .all(stride) as Array<{
      at_ms: number;
      used_bytes: number;
      headroom_bytes: number;
      swap_used_bytes: number;
      compressed_bytes: number;
    }>;
    return rows.map((row) => ({
      atMs: row.at_ms,
      usedBytes: row.used_bytes,
      headroomBytes: row.headroom_bytes,
      swapUsedBytes: row.swap_used_bytes,
      compressedBytes: row.compressed_bytes,
    }));
  }

  recordGuardEvent(event: Omit<GuardEvent, "id">): void {
    this.insertEvent.run(
      event.atMs,
      event.level,
      event.headroomBytes,
      event.usedFraction,
      event.action,
      event.detail,
      event.bytesFreed,
      event.threadId,
    );
    this.db
      .prepare(
        `DELETE FROM guard_events WHERE id NOT IN
           (SELECT id FROM guard_events ORDER BY at_ms DESC LIMIT ?)`,
      )
      .run(EVENT_RETENTION);
  }

  events(limit = 50): GuardEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM guard_events ORDER BY at_ms DESC LIMIT ?`)
      .all(limit) as Array<{
      id: number;
      at_ms: number;
      level: string;
      headroom_bytes: number;
      used_fraction: number;
      action: string;
      detail: string;
      bytes_freed: number;
      thread_id: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      atMs: row.at_ms,
      level: row.level as PressureLevel,
      headroomBytes: row.headroom_bytes,
      usedFraction: row.used_fraction,
      action: row.action as GuardEvent["action"],
      detail: row.detail,
      bytesFreed: row.bytes_freed,
      threadId: row.thread_id,
    }));
  }
}
