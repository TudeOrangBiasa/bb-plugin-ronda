/**
 * Persisted multi-range metrics: migration idempotence, the 10 s sample
 * throttle, rollup correctness and idempotence, range/target clamps, and
 * the metric-to-dashboard point mapping.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  MIGRATIONS,
  Store,
  clampMetricsRangeMs,
  clampMetricsTargetPoints,
} from "../lib/store.ts";
import { metricsHistoryInputSchema, metricPointSchema } from "../lib/contract.ts";
import { dashboardPointFromMetricPoint } from "../lib/dashboard-history.ts";

function freshStore() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return { db, store: new Store(db) };
}

const sampleAt = (atMs, overrides = {}) => ({
  atMs,
  totalBytes: 1000,
  freeBytes: 0,
  appBytes: 0,
  wiredBytes: 0,
  compressedBytes: 100,
  cachedFileBytes: 0,
  purgeableBytes: 0,
  headroomBytes: 400,
  usedBytes: 600,
  swapTotalBytes: 0,
  swapUsedBytes: 50,
  swapInRate: 0,
  swapOutRate: 0,
  compressionRatio: 1,
  kernelPressure: null,
  cpu: {
    usedPercent: 42, userPercent: 1, systemPercent: 1, idlePercent: 58,
    load1: 1.5, load5: null, load15: null, cores: 4, counters: null,
  },
  temp: {
    cpuCelsius: 66.3, gpuCelsius: 50, source: "k10temp Tctl",
    gpuBusyPercent: 37, vcnBusyPercent: 12,
  },
  ...overrides,
});

function insertMetricRow(db, atMs, values) {
  db.prepare(
    `INSERT OR REPLACE INTO metric_samples
       (machine_key, at_ms, cpu_used_percent, load1, mem_used_percent, headroom_bytes,
        swap_used_bytes, compressed_bytes, cpu_celsius, gpu_celsius, gpu_busy_percent, vcn_busy_percent)
     VALUES ('local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    atMs,
    values.cpu ?? null,
    values.load1 ?? null,
    values.mem ?? null,
    values.headroom ?? null,
    values.swap ?? null,
    values.compressed ?? null,
    values.cpuTemp ?? null,
    values.gpuTemp ?? null,
    values.gpuBusy ?? null,
    values.vcnBusy ?? null,
  );
}

test("migrations are idempotent and leave existing rows intact", () => {
  const { db, store } = freshStore();
  const now = Date.now();
  store.recordSample(sampleAt(now - 1_000));
  store.recordMetricSample("local", sampleAt(now - 500));
  // Re-running every migration (the upgrade path for an old database) must
  // not touch data already stored, and must leave the new tables in place.
  for (const sql of MIGRATIONS) db.exec(sql);
  const sample = db.prepare(`SELECT COUNT(*) AS n FROM samples`).get();
  assert.equal(sample.n, 1);
  const metric = db.prepare(`SELECT COUNT(*) AS n FROM metric_samples`).get();
  assert.equal(metric.n, 1);
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .all()
    .map((row) => row.name);
  assert.ok(tables.includes("metric_samples"));
  assert.ok(tables.includes("metric_rollups"));
});

test("recordMetricSample throttles to one row per machine per 10s on sample time", () => {
  const { db, store } = freshStore();
  store.recordMetricSample("local", sampleAt(100_000));
  store.recordMetricSample("local", sampleAt(103_000));
  store.recordMetricSample("local", sampleAt(111_000));
  const rows = db
    .prepare(`SELECT at_ms, cpu_used_percent, mem_used_percent FROM metric_samples ORDER BY at_ms`)
    .all();
  assert.deepEqual(rows.map((row) => row.at_ms), [100_000, 111_000]);
  assert.equal(rows[0].cpu_used_percent, 42);
  assert.equal(rows[0].mem_used_percent, 60);
  // A different machine has its own throttle slot.
  store.recordMetricSample("host_mac", sampleAt(101_000));
  const remote = db.prepare(`SELECT COUNT(*) AS n FROM metric_samples WHERE machine_key = 'host_mac'`).get();
  assert.equal(remote.n, 1);
});

test("rollup sweep averages, peaks and mins a bucket exactly, keeps recent raw, and is idempotent", () => {
  const { db, store } = freshStore();
  const bucket0 = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  const bucket1 = bucket0 + 60_000;
  const recentBucket = bucket0 + 120_000;
  // now is set so the 48h cutoff lands exactly at recentBucket: buckets 0
  // and 1 are fully old, recentBucket stays raw.
  const now = recentBucket + 48 * 3_600_000;
  insertMetricRow(db, bucket0, { cpu: 10, mem: 20, headroom: 300, swap: 1, cpuTemp: 50, gpuTemp: 40, gpuBusy: 10, vcnBusy: 5 });
  insertMetricRow(db, bucket0 + 10_000, { cpu: 20, mem: 40, headroom: 100, swap: 5, cpuTemp: 70, gpuTemp: 45, gpuBusy: 90, vcnBusy: 7 });
  insertMetricRow(db, bucket0 + 20_000, { cpu: 30, mem: 60, headroom: 200, swap: 3, cpuTemp: 60, gpuTemp: 42, gpuBusy: 20, vcnBusy: 6 });
  insertMetricRow(db, bucket1 + 5_000, { cpu: 80, mem: 90, headroom: 50, swap: 9, cpuTemp: 91, gpuTemp: 88, gpuBusy: 99, vcnBusy: 98 });
  insertMetricRow(db, recentBucket + 5_000, { cpu: 1, mem: 2, headroom: 999, swap: 0, cpuTemp: 30, gpuTemp: 31, gpuBusy: 1, vcnBusy: 1 });

  store.sweepMetrics(now);

  const rollups = db
    .prepare(`SELECT * FROM metric_rollups ORDER BY bucket_start_ms`)
    .all();
  assert.equal(rollups.length, 2);
  const first = rollups[0];
  assert.equal(first.bucket_start_ms, bucket0);
  assert.equal(first.cpu_avg, 20);
  assert.equal(first.cpu_peak, 30);
  assert.equal(first.mem_avg, 40);
  assert.equal(first.headroom_min, 100);
  assert.equal(first.headroom_avg, 200);
  assert.equal(first.swap_used_max, 5);
  assert.equal(first.cpu_temp_max, 70);
  assert.equal(first.gpu_temp_max, 45);
  assert.equal(first.gpu_busy_peak, 90);
  assert.equal(first.vcn_busy_peak, 7);
  assert.equal(first.n, 3);

  const rawLeft = db.prepare(`SELECT at_ms FROM metric_samples ORDER BY at_ms`).all();
  assert.deepEqual(rawLeft.map((row) => row.at_ms), [recentBucket + 5_000]);

  // A second sweep recomputes from raw that is already gone: no double count.
  store.sweepMetrics(now);
  const again = db.prepare(`SELECT * FROM metric_rollups WHERE bucket_start_ms = ?`).get(bucket0);
  assert.equal(again.n, 3);
  assert.equal(again.cpu_avg, 20);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM metric_rollups`).get().n, 2);
});

test("metricsHistory raw path is capped, ascending, and reports resolution", () => {
  const { db, store } = freshStore();
  const now = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  for (let i = 0; i < 360; i += 1) {
    insertMetricRow(db, now - 3_540_000 + i * 10_000, {
      cpu: i % 100, mem: 50, headroom: 10_000 - i, swap: i, cpuTemp: 60,
    });
  }
  const result = store.metricsHistory("local", 3_600_000, 50, now);
  assert.equal(result.source, "raw");
  assert.equal(result.resolutionMs, Math.ceil(3_600_000 / 50));
  assert.ok(result.points.length <= 50);
  assert.ok(result.points.length > 1);
  for (let i = 1; i < result.points.length; i += 1) {
    assert.ok(result.points[i].atMs > result.points[i - 1].atMs);
  }
  assert.equal(metricPointSchema.safeParse(result.points[0]).success, true);
});

test("metricsHistory merged path uses headroom_min and 1m-bucket peaks on the rollup segment", () => {
  const { db, store } = freshStore();
  const bucket0 = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  const now = bucket0 + 7 * 24 * 3_600_000;
  insertMetricRow(db, bucket0, { cpu: 10, mem: 20, headroom: 300, swap: 1, cpuTemp: 50, gpuBusy: 10 });
  insertMetricRow(db, bucket0 + 10_000, { cpu: 20, mem: 40, headroom: 100, swap: 5, cpuTemp: 70, gpuBusy: 90 });
  store.sweepMetrics(bucket0 + 48 * 3_600_000 + 120_000);

  // Phase 2: a 7d query is "merged" (rollup segment + raw tail), not
  // rollup-only. The raw tail is empty here because the sweep rolled the
  // only rows, so the single rollup point still carries the exact values.
  // Rollup width is per-segment: ceil(5d / round(400 * 5d / 7d)) and
  // buckets are anchored at the range start, which is bucket0 itself.
  const result = store.metricsHistory("local", 7 * 24 * 3_600_000, 400, now);
  assert.equal(result.source, "merged");
  assert.equal(result.points.length, 1);
  const point = result.points[0];
  const width = Math.ceil(5 * 24 * 3_600_000 / Math.round(400 * 5 / 7));
  assert.equal(result.resolutionMs, width);
  assert.equal(point.atMs, bucket0);
  assert.equal(point.headroomBytes, 100);
  assert.equal(point.cpuUsedPercent, 15);
  assert.equal(point.memUsedPercent, 30);
  assert.equal(point.cpuCelsius, 70);
  assert.equal(point.gpuBusyPercent, 90);
  assert.equal(point.load1, null);
  assert.equal(point.compressedBytes, null);
});

test("range and target clamps bound every query", () => {
  assert.equal(clampMetricsRangeMs(1), 60_000);
  assert.equal(clampMetricsRangeMs(31 * 24 * 3_600_000), 2_592_000_000);
  assert.equal(clampMetricsRangeMs(3_600_000), 3_600_000);
  assert.equal(clampMetricsTargetPoints(1), 50);
  assert.equal(clampMetricsTargetPoints(99_999), 1000);
  assert.equal(clampMetricsTargetPoints(400.6), 401);

  assert.equal(metricsHistoryInputSchema.safeParse({ rangeMs: 59_999 }).success, false);
  assert.equal(metricsHistoryInputSchema.safeParse({ rangeMs: 2_592_000_001 }).success, false);
  assert.equal(metricsHistoryInputSchema.safeParse({ rangeMs: 3_600_000, targetPoints: 10 }).success, false);
  assert.equal(metricsHistoryInputSchema.safeParse({ rangeMs: 3_600_000, targetPoints: 5000 }).success, false);
  assert.equal(metricsHistoryInputSchema.safeParse({ rangeMs: 3_600_000, machine: "x".repeat(129) }).success, false);
  assert.equal(
    metricsHistoryInputSchema.safeParse({ rangeMs: 3_600_000, machine: "host_mac", targetPoints: 400 }).success,
    true,
  );
});

test("dashboardPointFromMetricPoint carries cpu, mem, temps and busy through", () => {
  const point = dashboardPointFromMetricPoint({
    atMs: 42,
    cpuUsedPercent: 33,
    memUsedPercent: 61,
    load1: 1.25,
    headroomBytes: 1000,
    swapUsedBytes: 5,
    compressedBytes: 6,
    cpuCelsius: 66.3,
    gpuCelsius: 50,
    gpuBusyPercent: 37,
    vcnBusyPercent: 12,
  });
  assert.deepEqual(point, {
    atMs: 42,
    cpuUsedPercent: 33,
    memUsedPercent: 61,
    load1: 1.25,
    tempCelsius: 66.3,
    thermalPressure: null,
    gpuTempCelsius: 50,
    gpuBusyPercent: 37,
    vcnBusyPercent: 12,
    // Phase 5: rates ride along, null when the metric point carries none.
    diskReadBps: null,
    diskWriteBps: null,
    netRxBps: null,
    netTxBps: null,
  });
});

test("metricsHistory merged path stitches rollup + raw tail at the 48h seam, ascending and capped", () => {
  const { db, store } = freshStore();
  const now = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  const rangeMs = 7 * 24 * 3_600_000;
  // One row per hour across the full 7 days, then sweep at `now`: rows
  // older than 48h roll up and their raw rows are deleted, the last 48h
  // stays raw. That is exactly the production shape the merge must join.
  for (let i = 0; i <= 168; i += 1) {
    insertMetricRow(db, now - rangeMs + i * 3_600_000, {
      cpu: i % 100, load1: 1.5, mem: 50, headroom: 10_000 - i, swap: i,
      compressed: 200, cpuTemp: 60, gpuTemp: 40,
    });
  }
  store.sweepMetrics(now);
  const rawLeft = db.prepare(`SELECT COUNT(*) AS n FROM metric_samples`).get().n;
  assert.ok(rawLeft > 0 && rawLeft < 100, `expected a raw tail to survive the sweep, got ${rawLeft}`);
  const rolled = db.prepare(`SELECT COUNT(*) AS n FROM metric_rollups`).get().n;
  assert.ok(rolled > 100, `expected rollup history to survive, got ${rolled}`);

  const target = 100;
  const result = store.metricsHistory("local", rangeMs, target, now);
  assert.equal(result.source, "merged");
  assert.ok(result.points.length <= target, `merged points ${result.points.length} exceed cap ${target}`);
  assert.ok(result.points.length > 50);

  // Strictly ascending, no duplicate atMs anywhere including the seam.
  const seen = new Set();
  for (let i = 0; i < result.points.length; i += 1) {
    const atMs = result.points[i].atMs;
    assert.ok(!seen.has(atMs), `duplicate atMs ${atMs} at index ${i}`);
    seen.add(atMs);
    if (i > 0) assert.ok(atMs > result.points[i - 1].atMs, `not ascending at index ${i}`);
  }

  // The seam: rollup points (load1/compressed null) all start before the
  // 48h cutoff, raw points (both present) all start at or after it, the
  // first raw point sits exactly on the cutoff anchor, and the series
  // reaches into the raw tail instead of ending 48h ago (Phase 1 gap).
  const rawCutoff = now - 48 * 3_600_000;
  const seamIndex = result.points.findIndex((point) => point.load1 !== null);
  assert.ok(seamIndex > 0, "merged series has no rollup segment prefix");
  for (let i = 0; i < seamIndex; i += 1) {
    assert.ok(result.points[i].atMs < rawCutoff, `rollup point ${i} at/after cutoff`);
    assert.equal(result.points[i].compressedBytes, null);
  }
  for (let i = seamIndex; i < result.points.length; i += 1) {
    assert.ok(result.points[i].atMs >= rawCutoff, `raw point ${i} before cutoff`);
    assert.notEqual(result.points[i].compressedBytes, null);
  }
  assert.equal(result.points[seamIndex].atMs, rawCutoff);
  const last = result.points[result.points.length - 1];
  assert.ok(last.atMs >= rawCutoff && last.atMs <= now, `tail ends at ${last.atMs}, expected within raw window`);
  // Rollup headroom on the merged path is still the bucket minimum.
  assert.equal(metricPointSchema.safeParse(result.points[0]).success, true);
});

test("metricsHistory raw path never exceeds targetPoints on unaligned nowMs with dense rows", () => {
  const { db, store } = freshStore();
  const rangeMs = 21_600_000;
  const target = 400;
  const widthMs = Math.ceil(rangeMs / target);
  // Choose an unaligned nowMs so [now - range, now] spans target + 1 aligned buckets.
  const now = 1_700_000_000_000 + Math.floor(widthMs / 2);
  const start = now - rangeMs;
  for (let t = start; t <= now; t += 10_000) {
    insertMetricRow(db, t, {
      cpu: 25, mem: 50, headroom: 10_000, swap: 0, cpuTemp: 55,
    });
  }
  const result = store.metricsHistory("local", rangeMs, target, now);
  assert.equal(result.source, "raw");
  assert.ok(
    result.points.length <= target,
    `raw points ${result.points.length} exceed target ${target}`,
  );
  for (let i = 1; i < result.points.length; i += 1) {
    assert.ok(result.points[i].atMs > result.points[i - 1].atMs);
  }
});
