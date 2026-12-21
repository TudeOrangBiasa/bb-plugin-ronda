/**
 * Phase 3 backend: 90-day monitor strip, Prometheus exposition builder,
 * status-page rendering/escaping, and the monitor-escalation decision seam.
 * All pure or in-memory store tests; no HTTP server, no plugin host.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  MIGRATIONS,
  MONITOR_ESCALATION_COOLDOWN_MS,
  Store,
  shouldEscalateMonitor,
} from "../lib/store.ts";
import { monitorWithUptimeSchema } from "../lib/contract.ts";
import {
  buildPrometheusExposition,
  escapePrometheusLabelValue,
  prometheusSampleFromMetricPoint,
} from "../lib/prometheus.ts";
import { renderStatusPage, statusOverallState } from "../lib/status-page.ts";

const DAY_MS = 86_400_000;

function freshStore() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  return { db, store: new Store(db) };
}

function probe(store, monitorId, atMs, ok = true) {
  return store.recordProbeResult(monitorId, {
    atMs,
    ok,
    statusCode: ok ? 200 : 500,
    latencyMs: 12,
    error: ok ? null : "boom",
  });
}

/* ---------------- 90-day strip ---------------- */

test("strip90: exactly 90 ascending day buckets, ok/failing/mixed/empty ends", () => {
  const { store } = freshStore();
  const now = 1_800_000_000_000;
  const monitor = store.upsertMonitor({ name: "Strip", url: "http://127.0.0.1:8080/health" });
  // Last day (bucket 89): one ok probe.
  probe(store, monitor.id, now - 1000, true);
  // Bucket 88: one ok and one failing probe on the same day -> false.
  probe(store, monitor.id, now - 2 * DAY_MS, true);
  probe(store, monitor.id, now - 2 * DAY_MS + 60_000, false);
  // Bucket 87: one failing probe -> false.
  probe(store, monitor.id, now - 3 * DAY_MS, false);
  // Bucket 0 stays empty -> null.

  const [entry] = store.monitorsWithUptime(now);
  assert.equal(entry.strip90.length, 90);
  assert.equal(entry.strip90[0].ok, null);
  assert.equal(entry.strip90[87].ok, false);
  assert.equal(entry.strip90[88].ok, false);
  assert.equal(entry.strip90[89].ok, true);
  assert.equal(entry.strip90[89].atMs, now - DAY_MS);
  for (let i = 1; i < entry.strip90.length; i += 1) {
    assert.ok(entry.strip90[i].atMs > entry.strip90[i - 1].atMs, `bucket ${i} ascending`);
    assert.equal(entry.strip90[i].atMs - entry.strip90[i - 1].atMs, DAY_MS);
  }
  // Additive contract field: parses with strip90, and still parses without it.
  assert.equal(monitorWithUptimeSchema.safeParse(entry).success, true);
  const { strip90: _omitted, ...withoutStrip90 } = entry;
  assert.equal(monitorWithUptimeSchema.safeParse(withoutStrip90).success, true);
  // The default 60-bucket strip is unchanged.
  assert.equal(entry.strip60.length, 60);
});

test("latestMetricSample returns the newest stored row, or null when empty", () => {
  const { store } = freshStore();
  assert.equal(store.latestMetricSample("local"), null);
  const base = {
    totalBytes: 16_000_000_000,
    freeBytes: 1_000_000_000,
    appBytes: 8_000_000_000,
    wiredBytes: 2_000_000_000,
    compressedBytes: 500_000_000,
    cachedFileBytes: 3_000_000_000,
    purgeableBytes: 0,
    swapTotalBytes: 4_000_000_000,
    swapUsedBytes: 250_000_000,
    swapInRate: 0,
    swapOutRate: 0,
    compressionRatio: 2,
    kernelPressure: null,
    cpu: { usedPercent: 42.5, load1: 1.75 },
    temp: { cpuCelsius: 61, gpuCelsius: null, source: "test" },
  };
  store.recordMetricSample("local", { ...base, atMs: 1_000_000, usedBytes: 10_500_000_000, headroomBytes: 4_500_000_000 });
  store.recordMetricSample("local", { ...base, atMs: 1_020_000, usedBytes: 11_000_000_000, headroomBytes: 4_000_000_000 });
  const latest = store.latestMetricSample("local");
  assert.equal(latest.atMs, 1_020_000);
  assert.equal(latest.headroomBytes, 4_000_000_000);
  assert.equal(latest.cpuUsedPercent, 42.5);
  assert.equal(latest.load1, 1.75);
  assert.equal(latest.cpuCelsius, 61);
  assert.equal(latest.gpuCelsius, null);
  // Stored rows carry no usedBytes column; the mapping keeps it null (omitted).
  assert.equal(prometheusSampleFromMetricPoint(latest).usedBytes, null);
});

/* ---------------- Prometheus builder ---------------- */

const fullSample = {
  headroomBytes: 4_000_000_000,
  usedBytes: 11_000_000_000,
  swapUsedBytes: 250_000_000,
  compressedBytes: 500_000_000,
  cpuUsedPercent: 42.5,
  load1: 1.75,
  cpuCelsius: 61,
  gpuCelsius: 55,
  gpuBusyPercent: 30,
  vcnBusyPercent: 0,
};

test("prometheus builder emits every gauge and monitor family once with HELP/TYPE", () => {
  const out = buildPrometheusExposition(fullSample, [
    { name: "api", up: true, latencyMs: 34, uptime24hPercent: 99.5 },
    { name: "db", up: false, latencyMs: 2000, uptime24hPercent: 50 },
  ]);
  for (const name of [
    "ronda_headroom_bytes",
    "ronda_used_bytes",
    "ronda_swap_used_bytes",
    "ronda_compressed_bytes",
    "ronda_cpu_used_percent",
    "ronda_load1",
    "ronda_cpu_temp_celsius",
    "ronda_gpu_temp_celsius",
    "ronda_gpu_busy_percent",
    "ronda_vcn_busy_percent",
  ]) {
    assert.equal(out.split(`# HELP ${name} `).length - 1, 1, `${name} HELP once`);
    assert.equal(out.split(`# TYPE ${name} gauge`).length - 1, 1, `${name} TYPE once`);
    assert.ok(new RegExp(`^${name} -?[^\\n]+$`, "m").test(out), `${name} series present`);
  }
  assert.ok(out.includes("ronda_headroom_bytes 4000000000"));
  assert.ok(out.includes("ronda_cpu_used_percent 42.5"));
  assert.ok(out.includes('ronda_monitor_up{monitor="api"} 1'));
  assert.ok(out.includes('ronda_monitor_up{monitor="db"} 0'));
  assert.ok(out.includes('ronda_monitor_latency_ms{monitor="api"} 34'));
  assert.ok(out.includes('ronda_monitor_uptime_24h_percent{monitor="db"} 50'));
  assert.equal(out.split("# HELP ronda_monitor_up ").length - 1, 1);
  assert.ok(out.endsWith("\n") && !out.endsWith("\n\n"), "single trailing newline");
});

test("prometheus builder omits null and non-finite series instead of exporting 0", () => {
  const out = buildPrometheusExposition(
    { ...fullSample, cpuCelsius: null, gpuCelsius: Number.NaN, load1: null },
    [
      { name: "never-probed", up: null, latencyMs: null, uptime24hPercent: null },
      { name: "down-one", up: false, latencyMs: null, uptime24hPercent: null },
    ],
  );
  assert.ok(!out.includes("ronda_cpu_temp_celsius"));
  assert.ok(!out.includes("ronda_gpu_temp_celsius"));
  assert.ok(!out.includes("ronda_load1"));
  assert.ok(!out.includes('monitor="never-probed"'), "unknown monitor exports nothing at all");
  assert.ok(out.includes('ronda_monitor_up{monitor="down-one"} 0'));
  assert.ok(!out.includes("ronda_monitor_latency_ms"));
  assert.ok(!out.includes("ronda_monitor_uptime_24h_percent"));
  // Nothing known at all: empty body, no orphan HELP/TYPE.
  assert.equal(buildPrometheusExposition(null, []), "");
  assert.equal(
    buildPrometheusExposition({ ...fullSample, headroomBytes: null, usedBytes: null, swapUsedBytes: null, compressedBytes: null, cpuUsedPercent: null, load1: null, cpuCelsius: null, gpuCelsius: null, gpuBusyPercent: null, vcnBusyPercent: null }, []),
    "",
  );
});

test("prometheus label escaping covers backslash, quote, and newline", () => {
  assert.equal(escapePrometheusLabelValue('a"b\\c\nd'), 'a\\"b\\\\c\\nd');
  assert.equal(escapePrometheusLabelValue("plain"), "plain");
  const out = buildPrometheusExposition(null, [
    { name: 'we"ird\\name\nline', up: true, latencyMs: 1, uptime24hPercent: 100 },
  ]);
  assert.ok(out.includes('ronda_monitor_up{monitor="we\\"ird\\\\name\\nline"} 1'));
  // The raw newline inside the name must not survive as a line break in the label.
  assert.ok(!out.includes('name\nline'));
});

/* ---------------- Status page ---------------- */

function fakeMonitor(overrides = {}) {
  const state = overrides.state ?? "up";
  return {
    monitor: {
      id: 1,
      name: overrides.name ?? "api",
      url: overrides.url ?? "http://127.0.0.1:8080/health",
      intervalSec: 60,
      expectedMin: 200,
      expectedMax: 399,
      timeoutSec: 10,
      enabled: state !== "paused",
      createdAtMs: 0,
      lastStatusCode: 200,
      lastLatencyMs: overrides.lastLatencyMs ?? 34,
      lastOk: state === "up" ? true : state === "down" ? false : null,
      consecutiveFailures: state === "down" ? 3 : 0,
      downSinceMs: null,
    },
    state,
    uptime24h: overrides.uptime24h ?? 100,
    uptime7d: 100,
    strip60: [],
    lastLatencyMs: overrides.lastLatencyMs ?? 34,
    lastCheckedAtMs: overrides.lastCheckedAtMs ?? 1_800_000_000_000,
  };
}

test("status page escapes hostile monitor names and urls, derives overall state", () => {
  const hostile = fakeMonitor({
    name: "<script>alert(1)</script>",
    url: 'http://x/?a="1"&b=<2>',
    state: "down",
  });
  const page = renderStatusPage([hostile], 1_800_000_000_000);
  assert.ok(!page.includes("<script>alert"), "no raw script tag from the monitor name");
  assert.ok(page.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(page.includes("&quot;1&quot;"));
  assert.ok(page.includes("overall-down"));
  assert.ok(!page.includes("<script src"), "no external scripts");
  assert.ok(page.includes("<style>"));

  assert.equal(statusOverallState([fakeMonitor({ state: "up" })]), "up");
  assert.equal(statusOverallState([fakeMonitor({ state: "pending" })]), "degraded");
  assert.equal(statusOverallState([fakeMonitor({ state: "paused" })]), "degraded");
  assert.equal(
    statusOverallState([fakeMonitor({ state: "up" }), fakeMonitor({ state: "down" })]),
    "down",
  );
  assert.equal(statusOverallState([]), "up");
  assert.ok(renderStatusPage([], 1_800_000_000_000).includes("No service monitors configured."));
});

/* ---------------- Monitor escalation decision ---------------- */

test("shouldEscalateMonitor gates on transition, opt-in, project, and cooldown", () => {
  const now = 1_800_000_000_000;
  const base = {
    transitionedDown: true,
    agentEscalation: true,
    escalationProjectId: "prj_1",
    lastMonitorEscalationMs: null,
    nowMs: now,
  };
  assert.equal(shouldEscalateMonitor(base), true);
  assert.equal(shouldEscalateMonitor({ ...base, transitionedDown: false }), false);
  assert.equal(shouldEscalateMonitor({ ...base, agentEscalation: false }), false);
  assert.equal(shouldEscalateMonitor({ ...base, escalationProjectId: null }), false);
  assert.equal(shouldEscalateMonitor({ ...base, escalationProjectId: "" }), false);
  // Inside the window (including exactly at the boundary): suppressed.
  assert.equal(
    shouldEscalateMonitor({ ...base, lastMonitorEscalationMs: now - 1000 }),
    false,
  );
  assert.equal(
    shouldEscalateMonitor({ ...base, lastMonitorEscalationMs: now - MONITOR_ESCALATION_COOLDOWN_MS }),
    false,
  );
  // One millisecond past the window: allowed again (flap recovery).
  assert.equal(
    shouldEscalateMonitor({ ...base, lastMonitorEscalationMs: now - MONITOR_ESCALATION_COOLDOWN_MS - 1 }),
    true,
  );
  // Custom cooldown is honored.
  assert.equal(
    shouldEscalateMonitor({ ...base, lastMonitorEscalationMs: now - 5000, cooldownMs: 1000 }),
    true,
  );
});
