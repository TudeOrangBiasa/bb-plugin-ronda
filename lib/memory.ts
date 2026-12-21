/**
 * Reading physical memory, without the lie.
 *
 * The obvious source on macOS is `memory_pressure`, whose "System-wide memory
 * free percentage" is what most scripts reach for. It should not be trusted:
 * on the machine this plugin was written for it reported **61% free** while
 * the box held 5.2 GB of swap, 6 GB of compressed pages and had 1.4 GB
 * genuinely unused. It counts inactive and speculative pages as free, so it
 * stays reassuring right up until the machine starts paging.
 *
 * So Ronda reads `vm_stat` page classes directly and reconstructs the four
 * numbers Activity Monitor shows, plus the two rates that actually predict
 * trouble: swap-in and compression. On Linux the same shape comes out of
 * /proc/meminfo, where `MemAvailable` is the kernel's own answer to the
 * question this module exists to ask.
 */
import { exec } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { cpus, platform } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CpuCounters, CpuSample, MemorySample, TempSample } from "./contract";

const run = promisify(exec);

/** Counters that only mean something as a delta between two samples. */
export interface RateCursor {
  atMs: number;
  swapInPages: number;
  swapOutPages: number;
  pageSize: number;
  /** Previous /proc/stat aggregate counters (Linux TS fallback); null on darwin. */
  cpuCounters?: CpuCounters | null;
}

export interface SampleResult {
  sample: MemorySample;
  cursor: RateCursor;
}

/** `vm_stat` prints `Pages free: 11887.` — keys vary by OS version, values don't. */
export function parseVmStat(text: string): { pageSize: number; pages: Map<string, number> } {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096);
  const pages = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (match === null) continue;
    pages.set(match[1].trim().toLowerCase(), Number(match[2]));
  }
  return { pageSize, pages };
}

/** `vm.swapusage: total = 6144.00M  used = 5192.50M  free = 951.50M` */
export function parseSwapUsage(text: string): { totalBytes: number; usedBytes: number } {
  const scale = (value: string, unit: string): number => {
    const n = Number(value);
    if (unit === "G") return n * 1024 ** 3;
    if (unit === "M") return n * 1024 ** 2;
    if (unit === "K") return n * 1024;
    return n;
  };
  const total = /total\s*=\s*([\d.]+)([KMG])/.exec(text);
  const used = /used\s*=\s*([\d.]+)([KMG])/.exec(text);
  return {
    totalBytes: total === null ? 0 : scale(total[1], total[2]),
    usedBytes: used === null ? 0 : scale(used[1], used[2]),
  };
}

/**
 * macOS grades its own memory pressure and exposes the verdict. 1 is normal,
 * 2 warn, 4 critical — the same ladder that drives the kernel's jetsam
 * notifications, which is to say the ladder that decides when the OS starts
 * killing things on its own. Worth more than any threshold we could invent.
 */
export function parseKernelPressure(text: string): MemorySample["kernelPressure"] {
  const value = Number(/:\s*(\d+)/.exec(text)?.[1] ?? NaN);
  if (value === 4) return "critical";
  if (value === 2) return "warn";
  if (value === 1) return "normal";
  return null;
}

/**
 * The swap traffic counters, in pages.
 *
 * Swapins/Swapouts only. Pageins counts every file-backed page fault —
 * launching a binary, reading an mmap'd file, refilling the file cache — and
 * runs at hundreds of MB a minute on a healthy machine with no swap at all.
 * A zero swap counter is a real zero, so test for the key rather than falling
 * back on falsiness; Pageins is only a stand-in when vm_stat has no swap rows.
 */
export function swapCounters(pages: Map<string, number>): { swapInPages: number; swapOutPages: number } {
  const pick = (swap: string, page: string): number =>
    pages.has(swap) ? (pages.get(swap) ?? 0) : (pages.get(page) ?? 0);
  return { swapInPages: pick("swapins", "pageins"), swapOutPages: pick("swapouts", "pageouts") };
}

/* ------------------------------------------------------------------ */
/* CPU                                                                  */
/*                                                                      */
/* Stateless per call, like the swap cursor above: percents are a     */
/* delta between this reading and the previous counters the caller    */
/* stored. Linux formulas (also in go/ronda-core/cpu.go):           */
/* userPercent includes nice, systemPercent is system+irq+softirq     */
/* +steal, iowait counts as idle-side, usedPercent is user+system.    */
/* No previous counters, zero elapsed, or a backwards counter yields  */
/* null percents (the rate() rule), counters still emitted. Darwin    */
/* has no cursor: `top -l 2` reports the second CPU usage line itself */
/* over its own 1s window (about 1s extra on remote samples only).    */
/* ------------------------------------------------------------------ */

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

type CpuPercents = Pick<
  CpuSample,
  "usedPercent" | "userPercent" | "systemPercent" | "idlePercent" | "ioWaitPercent"
>;

const NULL_CPU_PERCENTS: CpuPercents = {
  usedPercent: null,
  userPercent: null,
  systemPercent: null,
  idlePercent: null,
  ioWaitPercent: null,
};

/** First aggregate `cpu` line of /proc/stat text (the `cpuN` lines are per-core). */
export function parseProcStatCpu(text: string): CpuCounters | null {
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== "cpu" || fields.length < 9) continue;
    const values = fields.slice(1, 9).map(Number);
    if (values.some((value) => !Number.isFinite(value))) return null;
    const [user, nice, system, idle, iowait, irq, softirq, steal] = values;
    return { user, nice, system, idle, iowait, irq, softirq, steal };
  }
  return null;
}

/** Linux delta percents, or all null when the delta is not computable. */
export function cpuPercentsFromCounters(
  current: CpuCounters | null,
  previous: CpuCounters | null | undefined,
  elapsedMs: number,
): CpuPercents {
  if (current === null || previous === null || previous === undefined || elapsedMs <= 0) {
    return NULL_CPU_PERCENTS;
  }
  const keys = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"] as const;
  const deltas = new Map<(typeof keys)[number], number>();
  let total = 0;
  for (const key of keys) {
    const delta = current[key] - previous[key];
    if (delta < 0) return NULL_CPU_PERCENTS;
    deltas.set(key, delta);
    total += delta;
  }
  if (total <= 0) return NULL_CPU_PERCENTS;
  const pct = (value: number): number => round1((value / total) * 100);
  const userDelta = (deltas.get("user") ?? 0) + (deltas.get("nice") ?? 0);
  const systemDelta =
    (deltas.get("system") ?? 0) +
    (deltas.get("irq") ?? 0) +
    (deltas.get("softirq") ?? 0) +
    (deltas.get("steal") ?? 0);
  const idleDelta = (deltas.get("idle") ?? 0) + (deltas.get("iowait") ?? 0);
  return {
    usedPercent: pct(userDelta + systemDelta),
    userPercent: pct(userDelta),
    systemPercent: pct(systemDelta),
    idlePercent: pct(idleDelta),
    // Phase 4: iowait share of the same delta window (Go twin cpu.go).
    ioWaitPercent: pct(deltas.get("iowait") ?? 0),
  };
}

/** `top -l 2` output: percents from the SECOND "CPU usage:" line; nulls when absent. */
export function parseTopCpu(text: string): CpuPercents {
  const matches = [...text.matchAll(/CPU usage:\s*([\d.]+)%\s*user,\s*([\d.]+)%\s*sys,\s*([\d.]+)%\s*idle/g)];
  if (matches.length < 2) return NULL_CPU_PERCENTS;
  const [, userText, systemText, idleText] = matches[1];
  const user = Number(userText);
  const system = Number(systemText);
  const idle = Number(idleText);
  if (![user, system, idle].every(Number.isFinite)) return NULL_CPU_PERCENTS;
  return {
    usedPercent: round1(user + system),
    userPercent: round1(user),
    systemPercent: round1(system),
    idlePercent: round1(idle),
    ioWaitPercent: null,
  };
}

/** Linux /proc/loadavg first three fields, or nulls. */
export function parseLoadavgText(
  text: string,
): Pick<CpuSample, "load1" | "load5" | "load15"> {
  const fields = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (fields.length < 3 || fields.some((value) => !Number.isFinite(value))) {
    return { load1: null, load5: null, load15: null };
  }
  return { load1: fields[0], load5: fields[1], load15: fields[2] };
}

/** Darwin `sysctl -n vm.loadavg`: "{ 1.23 4.56 7.89 }", or nulls. */
export function parseVmLoadavg(text: string): Pick<CpuSample, "load1" | "load5" | "load15"> {
  const match = /\{\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\}/.exec(text);
  if (match === null) return { load1: null, load5: null, load15: null };
  return { load1: Number(match[1]), load5: Number(match[2]), load15: Number(match[3]) };
}

/* ------------------------------------------------------------------ */
/* Temperature                                                          */
/*                                                                      */
/* Linux: /sys/class/hwmon sensors (millidegrees). Prefer k10temp      */
/* "Tctl", else the first package/core/tctl sensor on coretemp or      */
/* k10temp; GPU from amdgpu "edge". Darwin has no unprivileged         */
/* Celsius sensor on Apple Silicon, so `pmset -g therm` pressure and   */
/* speed limit stand in. Go twin: go/ronda-core/temp.go.             */
/* ------------------------------------------------------------------ */

export interface HwmonSensor {
  label: string;
  milliCelsius: number;
}

export interface HwmonDevice {
  name: string;
  sensors: HwmonSensor[];
}

const NO_TEMP: TempSample = {
  cpuCelsius: null,
  gpuCelsius: null,
  source: null,
  gpuBusyPercent: null,
  vcnBusyPercent: null,
  // Phase 4: the TS fallback does not read fan*_input; the Go core owns fanRpm.
  fanRpm: null,
};

/** Pure hwmon selection over already-read devices, in device order. */
export function parseHwmonSensors(devices: readonly HwmonDevice[]): TempSample {
  let cpu: { value: number; source: string } | null = null;
  let gpu: { value: number } | null = null;
  for (const device of devices) {
    for (const sensor of device.sensors) {
      if (!Number.isFinite(sensor.milliCelsius)) continue;
      const celsius = sensor.milliCelsius / 1000;
      if (device.name === "amdgpu" && sensor.label === "edge" && gpu === null) {
        gpu = { value: celsius };
      }
      if (device.name === "k10temp" && sensor.label === "Tctl") {
        cpu = { value: celsius, source: `k10temp ${sensor.label}` };
      }
    }
  }
  if (cpu === null) {
    for (const device of devices) {
      if (device.name !== "coretemp" && device.name !== "k10temp") continue;
      const sensor = device.sensors.find(
        (entry) => /package|core|tctl/i.test(entry.label) && Number.isFinite(entry.milliCelsius),
      );
      if (sensor !== undefined) {
        cpu = {
          value: sensor.milliCelsius / 1000,
          source: sensor.label === "" ? device.name : `${device.name} ${sensor.label}`,
        };
        break;
      }
    }
  }
  return {
    cpuCelsius: cpu?.value ?? null,
    gpuCelsius: gpu?.value ?? null,
    source: cpu?.source ?? null,
    // TS fallback does not read sysfs DRM busy files; the Go core owns
    // gpuBusyPercent/vcnBusyPercent. Explicit nulls keep shapes uniform.
    gpuBusyPercent: null,
    vcnBusyPercent: null,
    fanRpm: null,
  };
}

/** Read every hwmon device under `root`; any failure degrades to nulls. */
export async function readHwmonTemp(root = "/sys/class/hwmon"): Promise<TempSample> {
  try {
    const entries = await readdir(root);
    const devices: HwmonDevice[] = [];
    for (const entry of entries.filter((name) => /^hwmon\d+$/.test(name)).sort()) {
      const dir = join(root, entry);
      let name = "";
      try {
        name = (await readFile(join(dir, "name"), "utf8")).trim();
      } catch {
        continue;
      }
      const sensors: HwmonSensor[] = [];
      for (let index = 1; index <= 16; index += 1) {
        let raw: string;
        try {
          raw = await readFile(join(dir, `temp${index}_input`), "utf8");
        } catch {
          continue;
        }
        const milliCelsius = Number(raw.trim());
        if (!Number.isFinite(milliCelsius)) continue;
        let label = "";
        try {
          label = (await readFile(join(dir, `temp${index}_label`), "utf8")).trim();
        } catch {
          label = "";
        }
        sensors.push({ label, milliCelsius });
      }
      devices.push({ name, sensors });
    }
    return parseHwmonSensors(devices);
  } catch {
    return { ...NO_TEMP };
  }
}

/** `pmset -g therm` output -> temp with pressure/speed, never an error. */
export function parsePmsetTherm(text: string): TempSample {
  // Healthy Macs that never recorded a warning print Note lines instead
  // of the Thermal Pressure line. No thermal warning recorded means
  // nominal; no performance warning recorded leaves speed unknown (null).
  const pressure =
    /Thermal Pressure:\s*(\S+)/.exec(text)?.[1] ??
    (/No thermal warning level has been recorded/.test(text) ? "nominal" : null);
  const speedText = /CPU_Speed_Limit:\s*([\d.]+)/.exec(text)?.[1];
  const speed = speedText === undefined ? NaN : Number(speedText);
  return {
    cpuCelsius: null,
    gpuCelsius: null,
    source: "pmset",
    thermalPressure: pressure,
    cpuSpeedLimitPercent: Number.isFinite(speed) ? speed : null,
    gpuBusyPercent: null,
    vcnBusyPercent: null,
    fanRpm: null,
  };
}

function rate(current: number, previous: number, elapsedMs: number, pageSize: number): number {
  // A counter that went backwards means the machine rebooted or the cursor is
  // from a previous plugin load. Report nothing rather than a fabricated spike.
  if (elapsedMs <= 0 || current < previous) return 0;
  return ((current - previous) * pageSize) / (elapsedMs / 1000);
}

export async function sampleDarwin(previous: RateCursor | null): Promise<SampleResult> {
  // `top -l 2 -s 1` takes about a second by design (its second CPU line
  // is the delta window); run it alongside reads that are instant so the
  // sample only waits for the slowest of the three. A top failure must
  // not fail the memory sample: cpu percents just go null.
  const topPromise = run("/usr/bin/top -l 2 -s 1 -n 0", { timeout: 8000 })
    .then((result) => result.stdout)
    .catch(() => "");
  // Thermal pressure is best-effort: a pmset failure degrades to nulls.
  const pmsetPromise = run("/usr/bin/pmset -g therm", { timeout: 5000 })
    .then((result) => result.stdout)
    .catch(() => "");
  const [vmStat, sysctl, topText, pmsetText] = await Promise.all([
    run("vm_stat", { timeout: 5000 }),
    run(
      "sysctl -n hw.memsize vm.swapusage kern.memorystatus_vm_pressure_level vm.loadavg hw.logicalcpu",
      { timeout: 5000 },
    ),
    topPromise,
    pmsetPromise,
  ]);
  const { pageSize, pages } = parseVmStat(vmStat.stdout);
  const [memsizeLine, swapLine, pressureLine, loadavgLine, coresLine] = sysctl.stdout.split("\n");

  const get = (key: string): number => pages.get(key) ?? 0;
  const bytes = (key: string): number => get(key) * pageSize;

  const totalBytes = Number(memsizeLine?.trim() ?? 0);
  const swap = parseSwapUsage(swapLine ?? "");

  const wiredBytes = bytes("pages wired down");
  const compressedBytes = bytes("pages occupied by compressor");
  const purgeableBytes = bytes("pages purgeable");
  const cachedFileBytes = bytes("file-backed pages");
  const freeBytes = bytes("pages free");
  const speculativeBytes = bytes("pages speculative");

  // "App Memory" in Activity Monitor: anonymous pages a process asked for and
  // has not volunteered to give back. Purgeable pages are anonymous too, but
  // the kernel may drop them on demand, so they belong in headroom instead.
  const appBytes = Math.max(0, bytes("anonymous pages") - purgeableBytes);

  // Clean file pages and speculative read-ahead cost nothing to reclaim — the
  // kernel drops them without writing anything. That, plus what is genuinely
  // free, is the budget a new allocation draws on before the machine has to
  // start compressing or swapping to satisfy it.
  const headroomBytes = freeBytes + speculativeBytes + cachedFileBytes + purgeableBytes;

  const compressorPages = get("pages occupied by compressor");
  const storedPages = get("pages stored in compressor");

  const cursor: RateCursor = {
    atMs: Date.now(),
    ...swapCounters(pages),
    pageSize,
    cpuCounters: null,
  };
  const elapsedMs = previous === null ? 0 : cursor.atMs - previous.atMs;
  const coresValue = Number(coresLine?.trim() ?? NaN);

  return {
    cursor,
    sample: {
      atMs: cursor.atMs,
      totalBytes,
      freeBytes,
      appBytes,
      wiredBytes,
      compressedBytes,
      cachedFileBytes,
      purgeableBytes,
      headroomBytes,
      usedBytes: appBytes + wiredBytes + compressedBytes,
      swapTotalBytes: swap.totalBytes,
      swapUsedBytes: swap.usedBytes,
      swapInRate:
        previous === null ? 0 : rate(cursor.swapInPages, previous.swapInPages, elapsedMs, pageSize),
      swapOutRate:
        previous === null
          ? 0
          : rate(cursor.swapOutPages, previous.swapOutPages, elapsedMs, pageSize),
      compressionRatio: compressorPages > 0 ? storedPages / compressorPages : 1,
      kernelPressure: parseKernelPressure(pressureLine ?? ""),
      cpu: {
        ...parseTopCpu(topText),
        ...parseVmLoadavg(loadavgLine ?? ""),
        cores: Number.isFinite(coresValue) && coresValue > 0 ? coresValue : null,
        counters: null,
        // Phase 4: darwin has no cpufreq source here; the Go core owns avgFreqMHz.
        avgFreqMHz: null,
      },
      temp: parsePmsetTherm(pmsetText),
      // Phase 4: the TS fallback does not statfs; the Go Linux core owns disks.
      disks: null,
      // Phase 5: the TS fallback does not parse /proc/net/dev or
      // /proc/diskstats; the Go Linux core owns the IO counters. Nulls,
      // never invented zeroes, so the store derives no rates from them.
      io: { diskReadBytesTotal: null, diskWriteBytesTotal: null, netRxBytesTotal: null, netTxBytesTotal: null },
    },
  };
}

/** `MemTotal:       16384000 kB` — every value in /proc/meminfo is in kB. */
export function parseMeminfo(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^([^:]+):\s+(\d+)\s*kB/.exec(line);
    if (match !== null) out.set(match[1].toLowerCase(), Number(match[2]) * 1024);
  }
  return out;
}

async function sampleLinux(previous: RateCursor | null): Promise<SampleResult> {
  const [meminfoText, vmstatText, statText, loadavgText, temp] = await Promise.all([
    readFile("/proc/meminfo", "utf8"),
    readFile("/proc/vmstat", "utf8").catch(() => ""),
    readFile("/proc/stat", "utf8").catch(() => ""),
    readFile("/proc/loadavg", "utf8").catch(() => ""),
    readHwmonTemp(),
  ]);
  const info = parseMeminfo(meminfoText);
  const get = (key: string): number => info.get(key) ?? 0;

  const vmstat = new Map<string, number>();
  for (const line of vmstatText.split("\n")) {
    const [key, value] = line.split(/\s+/);
    if (key !== undefined && value !== undefined) vmstat.set(key, Number(value));
  }

  const totalBytes = get("memtotal");
  const freeBytes = get("memfree");
  const cachedFileBytes = get("cached") + get("buffers");
  const swapTotalBytes = get("swaptotal");
  const swapUsedBytes = Math.max(0, swapTotalBytes - get("swapfree"));
  // MemAvailable is the kernel's own estimate of what a new allocation can get
  // without swapping. It already accounts for unreclaimable slab and low
  // watermarks, so it beats anything assembled from the other fields.
  const headroomBytes = info.has("memavailable") ? get("memavailable") : freeBytes + cachedFileBytes;
  const usedBytes = Math.max(0, totalBytes - freeBytes - cachedFileBytes);
  // zram/zswap when present; otherwise the compressor simply isn't in play.
  const compressedBytes = get("zswap");

  const cpuCounters = parseProcStatCpu(statText);
  const cursor: RateCursor = {
    atMs: Date.now(),
    swapInPages: vmstat.get("pswpin") ?? 0,
    swapOutPages: vmstat.get("pswpout") ?? 0,
    pageSize: 4096,
    cpuCounters,
  };
  const elapsedMs = previous === null ? 0 : cursor.atMs - previous.atMs;

  return {
    cursor,
    sample: {
      atMs: cursor.atMs,
      totalBytes,
      freeBytes,
      appBytes: Math.max(0, usedBytes - compressedBytes),
      wiredBytes: get("sunreclaim"),
      compressedBytes,
      cachedFileBytes,
      purgeableBytes: 0,
      headroomBytes,
      usedBytes,
      swapTotalBytes,
      swapUsedBytes,
      swapInRate:
        previous === null ? 0 : rate(cursor.swapInPages, previous.swapInPages, elapsedMs, 4096),
      swapOutRate:
        previous === null ? 0 : rate(cursor.swapOutPages, previous.swapOutPages, elapsedMs, 4096),
      compressionRatio: 1,
      kernelPressure: null,
      cpu: {
        ...cpuPercentsFromCounters(cpuCounters, previous?.cpuCounters, elapsedMs),
        ...parseLoadavgText(loadavgText),
        cores: cpus().length,
        counters: cpuCounters,
        // Phase 4: the TS fallback does not read cpufreq; the Go core owns avgFreqMHz.
        avgFreqMHz: null,
      },
      temp,
      disks: null,
      // Phase 5: see sampleDarwin. The TS fallback does not read the IO
      // counter sources; the Go Linux core owns them.
      io: { diskReadBytesTotal: null, diskWriteBytesTotal: null, netRxBytesTotal: null, netTxBytesTotal: null },
    },
  };
}

export async function sampleMemory(previous: RateCursor | null): Promise<SampleResult> {
  return platform() === "darwin" ? sampleDarwin(previous) : sampleLinux(previous);
}
