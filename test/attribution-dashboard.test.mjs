/**
 * Attribution ambiguity guard, helper exclusion helpers, temperature
 * parsers, local-machine detection and the dashboard history ring buffer.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  attributeByPath,
  isComposerHelperTitle,
  stripHelperThreadConsumers,
  stripHelperThreadRows,
} from "../lib/procs.ts";
import { parseHwmonSensors, parsePmsetTherm, readHwmonTemp } from "../lib/memory.ts";
import {
  detectLocalHostId,
  hostGoSamplingSource,
  hostTsSamplingSource,
} from "../lib/machine-target.ts";
import { DashboardHistory, dashboardPointFromSample } from "../lib/dashboard-history.ts";
import { dashboardPointSchema, memorySampleSchema, rpcShape, tempSampleSchema } from "../lib/contract.ts";

const row = (command, threadId = null) => ({
  pid: 1,
  ppid: 0,
  rssBytes: 1024,
  ageSeconds: 1,
  cpuPercent: 0,
  user: "u",
  command,
  name: "node",
  kind: "other",
  threadId,
  port: null,
});

test("attributeByPath drops a path shared by two threads instead of picking one", () => {
  const shared = "/home/u/.bb/workspaces/personal";
  const rows = [row(`node ${shared}/thr_a/app.js`)];
  const out = attributeByPath(rows, [
    { threadId: "thr_helper01", path: shared },
    { threadId: "thr_real0001", path: shared },
  ]);
  assert.equal(out[0].threadId, null);
});

test("attributeByPath: unique nested path wins over ambiguous shared parent", () => {
  const rows = [row("node /ws/nested/app.js"), row("node /ws/other.js")];
  const out = attributeByPath(rows, [
    { threadId: "thr_a0000001", path: "/ws" },
    { threadId: "thr_b0000001", path: "/ws" },
    { threadId: "thr_nested01", path: "/ws/nested" },
  ]);
  assert.equal(out[0].threadId, "thr_nested01");
  assert.equal(out[1].threadId, null);
});

test("attributeByPath: longest unique path wins, argv threadId untouched, duplicate same-thread path fine", () => {
  const rows = [
    row("node /home/u/work/nested/app.js"),
    row("node /home/u/work/nested/app.js thr_keep0001", "thr_keep0001"),
  ];
  const out = attributeByPath(rows, [
    { threadId: "thr_parent001", path: "/home/u/work" },
    { threadId: "thr_parent001", path: "/home/u/work" },
    { threadId: "thr_nested999", path: "/home/u/work/nested" },
  ]);
  assert.equal(out[0].threadId, "thr_nested999");
  assert.equal(out[1].threadId, "thr_keep0001");
});

test("helper titles are recognised by prefix and stripped from rows and consumers", () => {
  assert.equal(isComposerHelperTitle("Composer prediction helper"), true);
  assert.equal(isComposerHelperTitle("Composer prediction helper (2)"), true);
  assert.equal(isComposerHelperTitle("Real thread"), false);
  assert.equal(isComposerHelperTitle(null), false);
  const rows = stripHelperThreadRows(
    [row("node x thr_helper01", "thr_helper01"), row("node y", "thr_real0001")],
    new Set(["thr_helper01"]),
  );
  assert.equal(rows[0].threadId, null);
  assert.equal(rows[1].threadId, "thr_real0001");
  const consumers = stripHelperThreadConsumers(
    [{ threadId: "thr_helper01", threadTitle: "Composer prediction helper", label: "x" }],
    new Set(["thr_helper01"]),
  );
  assert.equal(consumers[0].threadId, null);
  assert.equal(consumers[0].threadTitle, null);
});

test("hwmon selection prefers k10temp Tctl over coretemp package, and finds amdgpu edge", () => {
  const temp = parseHwmonSensors([
    { name: "coretemp", sensors: [{ label: "Package id 0", milliCelsius: 55000 }] },
    {
      name: "k10temp",
      sensors: [
        { label: "Tctl", milliCelsius: 66300 },
        { label: "Tdie", milliCelsius: 60000 },
      ],
    },
    { name: "amdgpu", sensors: [{ label: "edge", milliCelsius: 50000 }] },
    { name: "nvme", sensors: [{ label: "Composite", milliCelsius: 31850 }] },
  ]);
  assert.deepEqual(temp, {
    cpuCelsius: 66.3, gpuCelsius: 50, source: "k10temp Tctl",
    gpuBusyPercent: null, vcnBusyPercent: null, fanRpm: null,
  });
});

test("hwmon selection falls back to coretemp package label, and nulls when no sensor", () => {
  assert.deepEqual(
    parseHwmonSensors([{ name: "coretemp", sensors: [{ label: "Core 0", milliCelsius: 48000 }] }]),
    {
      cpuCelsius: 48, gpuCelsius: null, source: "coretemp Core 0",
      gpuBusyPercent: null, vcnBusyPercent: null, fanRpm: null,
    },
  );
  assert.deepEqual(parseHwmonSensors([]), {
    cpuCelsius: null, gpuCelsius: null, source: null,
    gpuBusyPercent: null, vcnBusyPercent: null, fanRpm: null,
  });
  assert.deepEqual(
    parseHwmonSensors([{ name: "nvme", sensors: [{ label: "Composite", milliCelsius: 31000 }] }]),
    {
      cpuCelsius: null, gpuCelsius: null, source: null,
      gpuBusyPercent: null, vcnBusyPercent: null, fanRpm: null,
    },
  );
});

test("readHwmonTemp reads a fixture hwmon tree and degrades on a missing root", async () => {
  const root = mkdtempSync(join(tmpdir(), "ronda-hwmon-"));
  const dev = join(root, "hwmon3");
  mkdirSync(dev);
  writeFileSync(join(dev, "name"), "k10temp\n");
  writeFileSync(join(dev, "temp1_label"), "Tctl\n");
  writeFileSync(join(dev, "temp1_input"), "58125\n");
  assert.deepEqual(await readHwmonTemp(root), {
    cpuCelsius: 58.125,
    gpuCelsius: null,
    source: "k10temp Tctl",
    gpuBusyPercent: null,
    vcnBusyPercent: null, fanRpm: null,
  });
  assert.deepEqual(await readHwmonTemp(join(root, "nope")), {
    cpuCelsius: null,
    gpuCelsius: null,
    source: null,
    gpuBusyPercent: null,
    vcnBusyPercent: null, fanRpm: null,
  });
});

test("parsePmsetTherm reads pressure and speed, and degrades to nulls on garbage", () => {
  assert.deepEqual(
    parsePmsetTherm("Note:...\nThermal Pressure: nominal\nCPU_Speed_Limit: 100\n"),
    {
      cpuCelsius: null,
      gpuCelsius: null,
      source: "pmset",
      thermalPressure: "nominal",
      cpuSpeedLimitPercent: 100,
      gpuBusyPercent: null,
      vcnBusyPercent: null, fanRpm: null,
    },
  );
  // Healthy Mac that never recorded a warning prints only Note lines:
  // thermal nominal, speed unknown (null, not invented as 100).
  assert.deepEqual(
    parsePmsetTherm(
      "Note: No thermal warning level has been recorded\n" +
        "Note: No performance warning level has been recorded\n" +
        "Note: No CPU power status has been recorded\n",
    ),
    {
      cpuCelsius: null,
      gpuCelsius: null,
      source: "pmset",
      thermalPressure: "nominal",
      cpuSpeedLimitPercent: null,
      gpuBusyPercent: null,
      vcnBusyPercent: null, fanRpm: null,
    },
  );
  assert.deepEqual(parsePmsetTherm("Thermal Pressure: fair\nCPU_Speed_Limit: 85\n"), {
    cpuCelsius: null,
    gpuCelsius: null,
    source: "pmset",
    thermalPressure: "fair",
    cpuSpeedLimitPercent: 85,
    gpuBusyPercent: null,
    vcnBusyPercent: null, fanRpm: null,
  });
  assert.deepEqual(parsePmsetTherm("something else entirely"), {
    cpuCelsius: null,
    gpuCelsius: null,
    source: "pmset",
    thermalPressure: null,
    cpuSpeedLimitPercent: null,
    gpuBusyPercent: null,
    vcnBusyPercent: null, fanRpm: null,
  });
});

test("temp rides the memory sample schema optionally (old payloads still validate)", () => {
  const base = {
    atMs: 1, totalBytes: 10, freeBytes: 1, appBytes: 2, wiredBytes: 1, compressedBytes: 1,
    cachedFileBytes: 1, purgeableBytes: 0, headroomBytes: 3, usedBytes: 4, swapTotalBytes: 0,
    swapUsedBytes: 0, swapInRate: 0, swapOutRate: 0, compressionRatio: 1, kernelPressure: null,
  };
  assert.equal(memorySampleSchema.safeParse(base).success, true);
  assert.equal(
    memorySampleSchema.safeParse({
      ...base,
      temp: { cpuCelsius: 66.3, gpuCelsius: 50, source: "k10temp Tctl" },
    }).success,
    true,
  );
  // New payloads with GPU/iGPU busy fields validate too.
  assert.equal(
    memorySampleSchema.safeParse({
      ...base,
      temp: {
        cpuCelsius: 66.3, gpuCelsius: 50, source: "k10temp Tctl",
        gpuBusyPercent: 37, vcnBusyPercent: 12,
      },
    }).success,
    true,
  );
  assert.equal(
    tempSampleSchema.safeParse({
      cpuCelsius: null, gpuCelsius: null, source: null,
      gpuBusyPercent: null, vcnBusyPercent: null, fanRpm: null,
    }).success,
    true,
  );
  // Dashboard points: old shape without GPU fields still validates.
  const oldPoint = {
    atMs: 1, cpuUsedPercent: 42, memUsedPercent: 60, load1: 1.5, tempCelsius: 66.3,
  };
  assert.equal(dashboardPointSchema.safeParse(oldPoint).success, true);
  assert.equal(
    dashboardPointSchema.safeParse({
      ...oldPoint, gpuTempCelsius: 50, gpuBusyPercent: 37, vcnBusyPercent: 12,
    }).success,
    true,
  );
  assert.equal(
    dashboardPointSchema.safeParse({
      ...oldPoint, gpuTempCelsius: null, gpuBusyPercent: null, vcnBusyPercent: null,
    }).success,
    true,
  );
});

test("rpc pressure/overview/history accept null input like {}, reject other non-objects", () => {
  for (const method of ["pressure", "overview", "history"]) {
    const input = rpcShape[method].input;
    assert.equal(input.safeParse(null).success, true, `${method} must accept null`);
    assert.equal(input.safeParse(undefined).success, true, `${method} must accept undefined`);
    assert.equal(input.safeParse({}).success, true, `${method} must accept {}`);
    assert.equal(
      input.safeParse({ machine: "host_mac" }).success,
      true,
      `${method} must accept { machine }`,
    );
    assert.equal(input.safeParse("nope").success, false, `${method} must reject a string`);
    assert.equal(input.safeParse(42).success, false, `${method} must reject a number`);
    assert.equal(input.safeParse([]).success, false, `${method} must reject an array`);
    assert.equal(input.safeParse({ bogus: 1 }).success, false, `${method} must reject unknown keys`);
    // null parses to null, which handlers read as input?.machine === undefined.
    assert.equal(input.safeParse(null).data?.machine, undefined);
  }
});

test("detectLocalHostId matches hostname prefix and unique providerless host, refuses ambiguity", () => {
  const hosts = [
    { id: "host_mac", name: "MacBook Pro", machineProviderId: "manual" },
    { id: "host_server", name: "demo", machineProviderId: null },
  ];
  assert.equal(detectLocalHostId(hosts, "demo-host"), "host_server");
  assert.equal(detectLocalHostId(hosts, "unrelated-host"), "host_server");
  assert.equal(
    detectLocalHostId(
      [
        { id: "h1", name: "alpha", machineProviderId: null },
        { id: "h2", name: "beta", machineProviderId: null },
        { id: "h3", name: "gamma", machineProviderId: "manual" },
      ],
      "unrelated-host",
    ),
    null,
  );
  assert.equal(detectLocalHostId([{ id: "h1", name: "demo", machineProviderId: "manual" }], "demo-host"), "h1");
});

test("host sampling sources are platform-derived, never hardcoded darwin on linux", () => {
  assert.equal(hostTsSamplingSource("linux"), "ts-linux");
  assert.equal(hostTsSamplingSource("darwin"), "ts-darwin");
  assert.equal(hostGoSamplingSource("darwin"), "go-darwin");
  assert.equal(hostGoSamplingSource("linux"), "go-linux");
});

const sampleAt = (atMs) => ({
  atMs, totalBytes: 1000, freeBytes: 0, appBytes: 0, wiredBytes: 0, compressedBytes: 0,
  cachedFileBytes: 0, purgeableBytes: 0, headroomBytes: 400, usedBytes: 600,
  swapTotalBytes: 0, swapUsedBytes: 0, swapInRate: 0, swapOutRate: 0,
  compressionRatio: 1, kernelPressure: null,
  cpu: {
    usedPercent: 42, userPercent: 1, systemPercent: 1, idlePercent: 58,
    load1: 1.5, load5: null, load15: null, cores: 4, counters: null,
  },
  temp: { cpuCelsius: 66.3, gpuCelsius: null, source: "k10temp Tctl" },
});

test("dashboard history keeps the last 120 points, dedupes atMs, and maps sample fields", () => {
  assert.deepEqual(dashboardPointFromSample(sampleAt(7)), {
    atMs: 7,
    cpuUsedPercent: 42,
    memUsedPercent: 60,
    load1: 1.5,
    tempCelsius: 66.3,
    thermalPressure: null,
    gpuTempCelsius: null,
    gpuBusyPercent: null,
    vcnBusyPercent: null,
  });
  const history = new DashboardHistory();
  for (let i = 0; i < 125; i += 1) history.append("local", sampleAt(i), "go-linux");
  history.append("local", sampleAt(124), "go-linux");
  const points = history.points("local");
  assert.equal(points.length, 120);
  assert.equal(points[0].atMs, 5);
  assert.equal(points[points.length - 1].atMs, 124);
  assert.equal(history.samplingSource("local"), "go-linux");
  assert.deepEqual(history.points("nope"), []);
});

test("dashboard point maps missing cpu/temp to nulls and darwin thermal through", () => {
  const bare = sampleAt(1);
  delete bare.cpu;
  delete bare.temp;
  assert.deepEqual(dashboardPointFromSample(bare), {
    atMs: 1, cpuUsedPercent: null, memUsedPercent: 60, load1: null,
    tempCelsius: null, thermalPressure: null,
    gpuTempCelsius: null, gpuBusyPercent: null, vcnBusyPercent: null,
  });
  const darwin = {
    ...sampleAt(2),
    temp: {
      cpuCelsius: null, gpuCelsius: null, source: "pmset",
      thermalPressure: "fair", cpuSpeedLimitPercent: 85,
    },
  };
  assert.equal(dashboardPointFromSample(darwin).thermalPressure, "fair");
});

test("dashboard point carries gpu temp and gpu/vcn busy through, defaulting nulls", () => {
  const withGpu = {
    ...sampleAt(3),
    temp: {
      cpuCelsius: 66.3, gpuCelsius: 50, source: "k10temp Tctl",
      gpuBusyPercent: 37, vcnBusyPercent: 12,
    },
  };
  const point = dashboardPointFromSample(withGpu);
  assert.equal(point.gpuTempCelsius, 50);
  assert.equal(point.gpuBusyPercent, 37);
  assert.equal(point.vcnBusyPercent, 12);
  // Temp present but busy absent (older Go binary): defaults to nulls.
  const legacy = { ...sampleAt(4), temp: { cpuCelsius: 66.3, gpuCelsius: 50, source: "k10temp Tctl" } };
  const legacyPoint = dashboardPointFromSample(legacy);
  assert.equal(legacyPoint.gpuTempCelsius, 50);
  assert.equal(legacyPoint.gpuBusyPercent, null);
  assert.equal(legacyPoint.vcnBusyPercent, null);
});
