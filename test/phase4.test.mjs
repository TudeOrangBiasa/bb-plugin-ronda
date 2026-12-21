/**
 * Phase 4 observability: TS grouping aggregation for instant CPU and
 * deletedExe, container detail suffixes, consumerRow sub-line content,
 * the Needs attention card, overview host-extra metrics, metric_extras
 * persistence and history join, and additive contract compatibility.
 * (Grouping has no dedicated pre-existing test file; these tests drive
 * groupConsumers/groupByThread from lib/procs.ts directly.)
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  consumerSchema,
  cpuSampleSchema,
  memorySampleSchema,
  metricPointSchema,
  processSchema,
  tempSampleSchema,
} from "../lib/contract.ts";
import { MIGRATIONS, Store } from "../lib/store.ts";
import { groupByThread, groupConsumers } from "../lib/procs.ts";
import {
  ATTENTION_INSTANT_CPU_PERCENT,
  ATTENTION_ORPHAN_AGE_SECONDS,
  CONSUMER_SUB_MAX_CHARS,
  buildOverviewSpec,
  consumerNeedsAttention,
  joinConsumerSub,
} from "../lib/ui-builder.ts";

const NOW = 1_700_000_100_000;

function rowFixture(overrides = {}) {
  return {
    pid: 100,
    ppid: 1,
    rssBytes: 100 * 1024 * 1024,
    ageSeconds: 120,
    cpuPercent: 5,
    user: "demo",
    command: "node server.js",
    name: "node",
    kind: "other",
    threadId: null,
    port: null,
    ...overrides,
  };
}

function consumerFixture(overrides = {}) {
  return {
    id: "pid:42",
    label: "node",
    detail: "node server.js",
    kind: "other",
    bytes: 800,
    processCount: 1,
    rootPid: 42,
    parentPid: 1,
    pids: [42],
    ageSeconds: 120,
    cpuPercent: 5,
    threadId: null,
    threadTitle: null,
    port: null,
    ...overrides,
  };
}

function pressureFixture(sampleOverrides = {}) {
  return {
    level: "warn",
    reason: "fixture",
    signals: [],
    thresholds: { watchPercent: 70, warnPercent: 85, criticalPercent: 95, minHeadroomGb: 1, swapRateMbPerMin: 10 },
    sample: {
      atMs: NOW,
      totalBytes: 1000,
      freeBytes: 0,
      appBytes: 500,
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
      ...sampleOverrides,
    },
  };
}

function collectRows(spec) {
  const found = [];
  const walk = (node) => {
    if (node.kind === "rows") found.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(spec);
  return found;
}

/* ---------------- grouping aggregation ---------------- */

test("groupConsumers sums present instants and nulls when none present", () => {
  const rows = [
    rowFixture({ pid: 100, ppid: 1, instantCpuPercent: 30.5, cpuPercent: 2 }),
    rowFixture({ pid: 101, ppid: 100, command: "node worker", instantCpuPercent: 9.5, cpuPercent: 1 }),
    rowFixture({ pid: 102, ppid: 100, command: "node helper" /* no instant field */ }),
    rowFixture({ pid: 200, ppid: 1, command: "plain server", cpuPercent: 4 /* no instant */ }),
  ];
  const consumers = groupConsumers(rows, new Map());
  const byId = Object.fromEntries(consumers.map((c) => [c.id, c]));
  assert.equal(byId["pid:100"].instantCpuPercent, 40); // 30.5 + 9.5, absent counts as 0 in the sum
  assert.equal(byId["pid:200"].instantCpuPercent, null); // no member had instant data
  // Lifetime aggregation is unchanged.
  assert.equal(byId["pid:100"].cpuPercent, 2 + 1 + 5);
  assert.equal(byId["pid:200"].cpuPercent, 4);
});

test("groupByThread sums instants and flags deletedExe across consumers", () => {
  const tid = "thr_phase40001";
  const rows = [
    rowFixture({ pid: 300, ppid: 1, threadId: tid, instantCpuPercent: 12, deletedExe: true }),
    rowFixture({ pid: 400, ppid: 1, threadId: tid, command: "other proc", name: "other", instantCpuPercent: 3 }),
    rowFixture({ pid: 500, ppid: 1, command: "unthreaded", name: "unthreaded" }),
  ];
  const consumers = groupConsumers(rows, new Map([[tid, "Phase4 thread"]]));
  const threads = groupByThread(consumers, new Map([[tid, "Phase4 thread"]]));
  assert.equal(threads.length, 1);
  assert.equal(threads[0].instantCpuPercent, 15);
  assert.equal(threads[0].deletedExe, true);
  const unthreaded = consumers.find((c) => c.rootPid === 500);
  assert.equal(unthreaded.instantCpuPercent, null);
  assert.equal(unthreaded.deletedExe, false);
});

test("grouping details carry container and deleted-exe suffixes only when earned", () => {
  const cid = "abc123def456";
  const shimRows = [
    rowFixture({
      pid: 600,
      ppid: 1,
      command: "/usr/bin/containerd-shim-runc-v2 -namespace moby",
      name: "containerd-shim-runc-v2",
      kind: "container",
      containerIdShort: cid,
      deletedExe: true,
    }),
    rowFixture({ pid: 601, ppid: 600, command: "/app/server", name: "server", kind: "container", containerIdShort: cid }),
  ];
  const [shim] = groupConsumers(shimRows, new Map());
  assert.ok(shim.detail.endsWith(` · ${cid} (deleted exe)`), shim.detail);
  assert.equal(shim.deletedExe, true);

  const [plain] = groupConsumers([rowFixture({ pid: 700, ppid: 1 })], new Map());
  assert.equal(plain.detail, "node server.js"); // unchanged without either flag

  // Two distinct container ids with no majority: no suffix.
  const tied = groupConsumers(
    [
      rowFixture({ pid: 800, ppid: 1, containerIdShort: cid }),
      rowFixture({ pid: 801, ppid: 800, command: "child proc", containerIdShort: "fff000fff000" }),
    ],
    new Map(),
  );
  assert.equal(tied[0].detail, "node server.js");
});

/* ---------------- consumerRow sub line ---------------- */

test("consumer rows show instant CPU, lifetime avg fallback, port and orphan conditionally", () => {
  const consumers = [
    consumerFixture({ id: "pid:1", rootPid: 1, parentPid: 0, instantCpuPercent: 12.34, cpuPercent: 99, port: 5173 }),
    consumerFixture({ id: "pid:2", rootPid: 2, parentPid: 1, instantCpuPercent: null, cpuPercent: 3.25, port: null }),
    consumerFixture({ id: "pid:3", rootPid: 3, parentPid: 1, instantCpuPercent: null, cpuPercent: 0, port: null }),
    consumerFixture({ id: "pid:4", rootPid: 4, parentPid: 99, instantCpuPercent: 0, cpuPercent: 7 }),
  ];
  const spec = buildOverviewSpec({
    pressure: pressureFixture(),
    consumers,
    byKind: [],
    dashboardPoints: [],
  });
  const largest = collectRows(spec).find((node) => node.title === "Largest consumers");
  const subs = Object.fromEntries(largest.rows.map((row) => [row.label, row.sub]));
  // All four share label "node"; key by position instead.
  const bySub = largest.rows.map((row) => row.sub);
  assert.ok(bySub[0].includes("CPU 12.3%"), bySub[0]); // instant wins over lifetime 99
  assert.ok(!bySub[0].includes("avg"), bySub[0]);
  assert.ok(bySub[0].includes("port 5173"), bySub[0]);
  assert.ok(!bySub[0].includes("orphan"), bySub[0]); // rootPid 1 is not an orphan
  assert.ok(bySub[1].includes("CPU 3.3% avg"), bySub[1]); // lifetime fallback, one decimal
  assert.ok(bySub[1].includes("orphan"), bySub[1]); // parentPid 1, rootPid 2
  assert.ok(!bySub[2].includes("CPU"), bySub[2]); // zero lifetime, no instant: no CPU token
  assert.ok(bySub[3].includes("CPU 0.0%"), bySub[3]); // instant 0 is present data, shown
  assert.ok(!bySub[3].includes("orphan"), bySub[3]); // parentPid 99
  assert.ok(subs); // (rows are order-preserved above)
});

test("joinConsumerSub drops the caption first and hard-truncates past the cap", () => {
  const rest = ["CPU 12.3%", "port 5173", "orphan", "2m"];
  const longCaption = "x".repeat(120);
  const joined = joinConsumerSub(longCaption, rest);
  assert.ok(!joined.includes("xxxx"), joined);
  assert.ok(joined.startsWith("CPU 12.3%"), joined);
  assert.ok(joined.length <= CONSUMER_SUB_MAX_CHARS, joined.length);

  const huge = joinConsumerSub(null, ["y".repeat(200)]);
  assert.ok(huge.length <= CONSUMER_SUB_MAX_CHARS);
  assert.ok(huge.endsWith("…"), huge);

  assert.equal(joinConsumerSub("cap", rest), ["cap", ...rest].join(" · "));
});

/* ---------------- Needs attention card ---------------- */

test("Needs attention card appears only above thresholds and sits before Largest consumers", () => {
  const hot = consumerFixture({ id: "pid:hot", label: "hotproc", instantCpuPercent: ATTENTION_INSTANT_CPU_PERCENT });
  const orphanedOld = consumerFixture({
    id: "pid:old",
    label: "oldproc",
    rootPid: 77,
    parentPid: 1,
    ageSeconds: ATTENTION_ORPHAN_AGE_SECONDS + 1,
  });
  const deleted = consumerFixture({ id: "pid:del", label: "delproc", deletedExe: true, rootPid: 88, parentPid: 55 });

  assert.equal(consumerNeedsAttention(hot), true);
  assert.equal(consumerNeedsAttention(orphanedOld), true);
  assert.equal(consumerNeedsAttention(deleted), true);

  const spec = buildOverviewSpec({
    pressure: pressureFixture(),
    consumers: [consumerFixture({ label: "calmproc" }), hot, orphanedOld, deleted],
    byKind: [],
    dashboardPoints: [],
  });
  const rowsNodes = collectRows(spec);
  const titles = rowsNodes.map((node) => node.title).filter((t) => t !== undefined);
  assert.ok(titles.includes("Needs attention"), titles.join(","));
  assert.ok(titles.indexOf("Needs attention") < titles.indexOf("Largest consumers"), titles.join(","));
  const attention = rowsNodes.find((node) => node.title === "Needs attention");
  assert.deepEqual(
    attention.rows.map((row) => row.label).sort(),
    ["delproc", "hotproc", "oldproc"],
  );

  // Nothing matches: card omitted entirely.
  const calm = consumerFixture({
    label: "calmproc",
    instantCpuPercent: ATTENTION_INSTANT_CPU_PERCENT - 1,
    ageSeconds: ATTENTION_ORPHAN_AGE_SECONDS, // exactly at the bound: not > bound
    rootPid: 90,
    parentPid: 1,
  });
  assert.equal(consumerNeedsAttention(calm), false);
  const calmSpec = buildOverviewSpec({
    pressure: pressureFixture(),
    consumers: [calm],
    byKind: [],
    dashboardPoints: [],
  });
  assert.ok(!collectRows(calmSpec).some((node) => node.title === "Needs attention"));
});

/* ---------------- overview host-extra metrics ---------------- */

test("overview adds IO wait, Disk / and CPU freq metrics only when the sample carries them", () => {
  const withExtras = buildOverviewSpec({
    pressure: pressureFixture({
      cpu: { usedPercent: 10, userPercent: 5, systemPercent: 5, idlePercent: 90, load1: 1, load5: 1, load15: 1, cores: 4, ioWaitPercent: 2.5, avgFreqMHz: 3421.6 },
      disks: [
        { path: "/", usePercent: 63.4, totalBytes: 1000, freeBytes: 366 },
        { path: "/mnt/storage", usePercent: 10, totalBytes: 1000, freeBytes: 900 },
      ],
    }),
    consumers: [],
    byKind: [],
    dashboardPoints: [],
  });
  const metrics = [];
  const walk = (node) => {
    if (node.kind === "metric") metrics.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(withExtras);
  const byLabel = Object.fromEntries(metrics.map((m) => [m.label, m.value]));
  assert.equal(byLabel["IO wait"], "2.5%");
  assert.equal(byLabel["Disk /"], "63.4%");
  assert.equal(byLabel["CPU freq"], "3422 MHz");

  const plain = buildOverviewSpec({
    pressure: pressureFixture({ cpu: { usedPercent: 10, userPercent: 5, systemPercent: 5, idlePercent: 90, load1: 1, load5: 1, load15: 1, cores: 4, ioWaitPercent: null, avgFreqMHz: null }, disks: null }),
    consumers: [],
    byKind: [],
    dashboardPoints: [],
  });
  const plainLabels = [];
  const walk2 = (node) => {
    if (node.kind === "metric") plainLabels.push(node.label);
    for (const child of node.children ?? []) walk2(child);
  };
  walk2(plain);
  assert.ok(!plainLabels.includes("IO wait"));
  assert.ok(!plainLabels.includes("Disk /"));
  assert.ok(!plainLabels.includes("CPU freq"));
});

/* ---------------- store extras ---------------- */

function freshStore() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return { db, store: new Store(db) };
}

function sampleWithExtras(atMs, overrides = {}) {
  return {
    atMs,
    totalBytes: 16384000,
    freeBytes: 1000000,
    appBytes: 8000000,
    wiredBytes: 2000000,
    compressedBytes: 100,
    cachedFileBytes: 3000000,
    purgeableBytes: 0,
    headroomBytes: 5000000,
    usedBytes: 10000000,
    swapTotalBytes: 4000000,
    swapUsedBytes: 1000000,
    swapInRate: 0,
    swapOutRate: 0,
    compressionRatio: 1,
    kernelPressure: null,
    cpu: {
      usedPercent: 42, userPercent: 10, systemPercent: 32, idlePercent: 58,
      load1: 1.5, load5: 1, load15: 1, cores: 8, counters: null,
      ioWaitPercent: 3.5, avgFreqMHz: 3100,
    },
    temp: { cpuCelsius: 66, gpuCelsius: null, source: "k10temp Tctl", fanRpm: 1400 },
    disks: [
      { path: "/", usePercent: 71.2, totalBytes: 1000, freeBytes: 288 },
      { path: "/mnt/storage", usePercent: 44.4, totalBytes: 2000, freeBytes: 1112 },
    ],
    ...overrides,
  };
}

test("recordMetricSample writes one extras row per accepted sample; history raw joins, rollup nulls", () => {
  const { db, store } = freshStore();
  const base = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  store.recordMetricSample("local", sampleWithExtras(base));
  // Throttled sample: neither a metric row nor an extras row.
  store.recordMetricSample("local", sampleWithExtras(base + 3_000, { cpu: { ...sampleWithExtras(base).cpu, ioWaitPercent: 99 } }));
  store.recordMetricSample("local", sampleWithExtras(base + 20_000, {
    cpu: { usedPercent: 50, userPercent: 10, systemPercent: 40, idlePercent: 50, load1: 2, load5: 1, load15: 1, cores: 8, counters: null, ioWaitPercent: null, avgFreqMHz: null },
    temp: { cpuCelsius: 70, gpuCelsius: null, source: "k10temp Tctl", fanRpm: null },
    disks: null,
  }));

  const extras = db.prepare(`SELECT * FROM metric_extras ORDER BY at_ms`).all();
  assert.equal(extras.length, 2, "one extras row per accepted (unthrottled) sample");
  assert.equal(extras[0].io_wait_percent, 3.5);
  assert.equal(extras[0].avg_freq_mhz, 3100);
  assert.equal(extras[0].fan_rpm, 1400);
  assert.equal(extras[0].disk_root_use_percent, 71.2);
  assert.equal(extras[0].disk_storage_use_percent, 44.4);
  assert.equal(extras[1].io_wait_percent, null);
  assert.equal(extras[1].disk_root_use_percent, null);

  const now = base + 20_000;
  const raw = store.metricsHistory("local", 3_600_000, 50, now);
  assert.equal(raw.source, "raw");
  const first = raw.points.find((p) => p.ioWaitPercent !== null);
  assert.ok(first, `expected a raw point carrying extras: ${JSON.stringify(raw.points)}`);
  assert.equal(first.avgFreqMHz, 3100);
  assert.equal(first.fanRpm, 1400);
  assert.equal(first.diskRootUsePercent, 71.2);
  assert.equal(first.diskStorageUsePercent, 44.4);

  // After a sweep past 48h the same samples roll up and extras expire:
  // rollup points read null extras.
  const sweepNow = base + 49 * 3_600_000;
  store.sweepMetrics(sweepNow);
  const remaining = db.prepare(`SELECT COUNT(*) AS n FROM metric_extras`).get();
  assert.equal(remaining.n, 0);
  const merged = store.metricsHistory("local", 7 * 24 * 3_600_000, 400, sweepNow);
  assert.ok(merged.points.length > 0);
  for (const point of merged.points) {
    assert.equal(point.ioWaitPercent, null);
    assert.equal(point.avgFreqMHz, null);
    assert.equal(point.fanRpm, null);
    assert.equal(point.diskRootUsePercent, null);
    assert.equal(point.diskStorageUsePercent, null);
  }
});

/* ---------------- contract compatibility ---------------- */

test("old payloads without Phase 4 fields still validate; new fields validate too", () => {
  // Old shapes (no instant/deletedEi, no ioWait/avgFreq/fan/disks).
  assert.equal(
    processSchema.safeParse({
      pid: 1, ppid: 0, rssBytes: 1, ageSeconds: 1, cpuPercent: 1,
      command: "x", name: "x", user: "u", kind: "other", threadId: null, port: null,
    }).success,
    true,
  );
  assert.equal(
    consumerSchema.safeParse({
      id: "pid:1", label: "x", detail: "x", kind: "other", bytes: 1, processCount: 1,
      rootPid: 1, parentPid: 0, pids: [1], ageSeconds: 1, cpuPercent: 1,
      threadId: null, threadTitle: null, port: null,
    }).success,
    true,
  );
  assert.equal(
    cpuSampleSchema.safeParse({
      usedPercent: 1, userPercent: 1, systemPercent: 1, idlePercent: 98,
      load1: 1, load5: 1, load15: 1, cores: 4,
    }).success,
    true,
  );
  assert.equal(
    tempSampleSchema.safeParse({ cpuCelsius: 60, gpuCelsius: null, source: "x" }).success,
    true,
  );
  assert.equal(
    metricPointSchema.safeParse({
      atMs: 1, cpuUsedPercent: 1, memUsedPercent: 1, load1: 1, headroomBytes: 1,
      swapUsedBytes: 1, compressedBytes: null, cpuCelsius: null, gpuCelsius: null,
      gpuBusyPercent: null, vcnBusyPercent: null,
    }).success,
    true,
  );

  // New shapes validate with the Phase 4 fields present.
  assert.equal(
    consumerSchema.safeParse({
      id: "pid:1", label: "x", detail: "x · abc123def456", kind: "other", bytes: 1, processCount: 1,
      rootPid: 1, parentPid: 0, pids: [1], ageSeconds: 1, cpuPercent: 1,
      threadId: null, threadTitle: null, port: null, instantCpuPercent: 12.5, deletedExe: true,
    }).success,
    true,
  );
  assert.equal(
    cpuSampleSchema.safeParse({
      usedPercent: 1, userPercent: 1, systemPercent: 1, idlePercent: 98,
      load1: 1, load5: 1, load15: 1, cores: 4, ioWaitPercent: 0.5, avgFreqMHz: 3100,
    }).success,
    true,
  );
  assert.equal(
    tempSampleSchema.safeParse({ cpuCelsius: 60, gpuCelsius: null, source: "x", fanRpm: 1400 }).success,
    true,
  );
  assert.equal(
    memorySampleSchema.safeParse(sampleWithExtras(1)).success,
    true,
  );
});
