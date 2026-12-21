/**
 * The parsers, against real output.
 *
 * These fixtures are verbatim from the machine Ronda was written on, at the
 * moment it was holding 5.2 GB of swap while `memory_pressure` claimed 61%
 * free. That disagreement is the reason this module exists, so it is the case
 * the tests pin.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cpuPercentsFromCounters,
  parseKernelPressure,
  parseMeminfo,
  parseProcStatCpu,
  parseSwapUsage,
  parseTopCpu,
  parseVmLoadavg,
  parseVmStat,
  swapCounters,
} from "../lib/memory.ts";
import { formatCpuCounters } from "../lib/gocore.ts";
import { memorySampleSchema } from "../lib/contract.ts";

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    11887.
Pages active:                                 467336.
Pages inactive:                               363803.
Pages speculative:                            102040.
Pages throttled:                                   0.
Pages wired down:                             196995.
Pages purgeable:                                1044.
"Translation faults":                     1179544352.
File-backed pages:                            264584.
Anonymous pages:                              668595.
Pages stored in compressor:                  1236954.
Pages occupied by compressor:                 388325.
Swapins:                                     1499821.
Swapouts:                                    2314393.
`;

test("parseVmStat reads the page size and every counter", () => {
  const { pageSize, pages } = parseVmStat(VM_STAT);
  assert.equal(pageSize, 16384);
  assert.equal(pages.get("pages free"), 11887);
  assert.equal(pages.get("pages wired down"), 196995);
  assert.equal(pages.get("pages occupied by compressor"), 388325);
  assert.equal(pages.get("anonymous pages"), 668595);
  // The quoted key must survive — it is quoted in real output.
  assert.equal(pages.get("translation faults"), 1179544352);
});

test("the derived numbers agree with what top reported at the same instant", () => {
  const { pageSize, pages } = parseVmStat(VM_STAT);
  const gib = (key) => (pages.get(key) * pageSize) / 1024 ** 3;
  // top said: 3069M wired, 6029M compressor.
  assert.ok(Math.abs(gib("pages wired down") - 3069 / 1024) < 0.05);
  assert.ok(Math.abs(gib("pages occupied by compressor") - 6029 / 1024) < 0.05);
});

test("swapCounters ignores file page-ins when swap is idle", () => {
  // A machine with no swap in use: Swapins is 0, Pageins is millions of file
  // faults. Falling back on Pageins graded this as 700 MB/min "from swap".
  const { pages } = parseVmStat(`Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pageins:                                     3769713.
Pageouts:                                      14878.
Swapins:                                           0.
Swapouts:                                          0.
`);
  assert.deepEqual(swapCounters(pages), { swapInPages: 0, swapOutPages: 0 });

  const { pages: busy } = parseVmStat(VM_STAT);
  assert.deepEqual(swapCounters(busy), { swapInPages: 1499821, swapOutPages: 2314393 });
});

test("parseSwapUsage handles the sysctl format and its units", () => {
  const swap = parseSwapUsage("total = 6144.00M  used = 5192.50M  free = 951.50M  (encrypted)");
  assert.equal(swap.totalBytes, 6144 * 1024 ** 2);
  assert.equal(swap.usedBytes, 5192.5 * 1024 ** 2);

  const big = parseSwapUsage("total = 16.00G  used = 2.50G  free = 13.50G");
  assert.equal(big.totalBytes, 16 * 1024 ** 3);
  assert.equal(big.usedBytes, 2.5 * 1024 ** 3);
});

test("parseKernelPressure maps the sysctl ladder, and refuses to guess", () => {
  assert.equal(parseKernelPressure("kern.memorystatus_vm_pressure_level: 1"), "normal");
  assert.equal(parseKernelPressure("kern.memorystatus_vm_pressure_level: 2"), "warn");
  assert.equal(parseKernelPressure("kern.memorystatus_vm_pressure_level: 4"), "critical");
  assert.equal(parseKernelPressure(""), null);
  assert.equal(parseKernelPressure("unknown oid"), null);
});

test("linux cpu percents are the /proc/stat delta with iowait idle-side", () => {
  const current = parseProcStatCpu(`cpu  1100 150 600 8600 250 75 75 150 0 0
cpu0 550 75 300 4300 125 37 37 75 0 0
`);
  assert.deepEqual(current, {
    user: 1100, nice: 150, system: 600, idle: 8600, iowait: 250, irq: 75, softirq: 75, steal: 150,
  });
  const previous = { user: 1000, nice: 100, system: 500, idle: 8000, iowait: 200, irq: 50, softirq: 50, steal: 100 };
  // Deltas: user 100 + nice 50 = 150; system 100 + irq/softirq/steal 100 = 200;
  // idle 600 + iowait 50 = 650; total 1000.
  assert.deepEqual(cpuPercentsFromCounters(current, previous, 1000), {
    usedPercent: 35.0, userPercent: 15.0, systemPercent: 20.0, idlePercent: 65.0, ioWaitPercent: 5.0,
  });
  // No previous counters: nulls, same rule as the Go delta path.
  assert.deepEqual(cpuPercentsFromCounters(current, null, 1000), {
    usedPercent: null, userPercent: null, systemPercent: null, idlePercent: null, ioWaitPercent: null,
  });
  assert.deepEqual(cpuPercentsFromCounters(current, undefined, 1000).usedPercent, null);
  assert.deepEqual(cpuPercentsFromCounters(current, previous, 0).usedPercent, null);
  // Backwards counter (reboot / stale cursor): nulls, never a spike.
  assert.deepEqual(cpuPercentsFromCounters(current, { ...previous, user: 5000 }, 1000).usedPercent, null);
  // The --prev-cpu wire form the shim passes to the Go binary and host entry.
  assert.equal(formatCpuCounters(previous), "1000 100 500 8000 200 50 50 100");
});

test("parseTopCpu takes the second CPU usage line of top -l 2", () => {
  const text = `Load Avg: 1.24, 2.34, 3.45
CPU usage: 90.00% user, 5.00% sys, 5.00% idle
PhysMem: 8192M used
Load Avg: 1.24, 2.34, 3.45
CPU usage: 12.34% user, 29.66% sys, 58.01% idle
PhysMem: 8200M used
`;
  assert.deepEqual(parseTopCpu(text), {
    usedPercent: 42.0, userPercent: 12.3, systemPercent: 29.7, idlePercent: 58.0, ioWaitPercent: null,
  });
  assert.deepEqual(parseTopCpu("CPU usage: 10.00% user, 10.00% sys, 80.00% idle\n"), {
    usedPercent: null, userPercent: null, systemPercent: null, idlePercent: null, ioWaitPercent: null,
  });
  assert.deepEqual(parseVmLoadavg("{ 1.23 4.56 7.89 }"), { load1: 1.23, load5: 4.56, load15: 7.89 });
  assert.deepEqual(parseVmLoadavg(""), { load1: null, load5: null, load15: null });
});

test("memorySampleSchema accepts old payloads without cpu and new ones with it", () => {
  const base = {
    atMs: 1, totalBytes: 10, freeBytes: 1, appBytes: 2, wiredBytes: 1, compressedBytes: 1,
    cachedFileBytes: 1, purgeableBytes: 0, headroomBytes: 3, usedBytes: 4, swapTotalBytes: 0,
    swapUsedBytes: 0, swapInRate: 0, swapOutRate: 0, compressionRatio: 1, kernelPressure: null,
  };
  assert.equal(memorySampleSchema.safeParse(base).success, true);
  const withCpu = {
    ...base,
    cpu: {
      usedPercent: 42.0, userPercent: 12.3, systemPercent: 29.7, idlePercent: 58.0,
      load1: 1.23, load5: null, load15: null, cores: 8, counters: null,
    },
  };
  assert.equal(memorySampleSchema.safeParse(withCpu).success, true);
  const withCounters = {
    ...base,
    cpu: {
      usedPercent: null, userPercent: null, systemPercent: null, idlePercent: null,
      load1: 0.5, load5: 0.4, load15: 0.3, cores: 4,
      counters: { user: 1, nice: 2, system: 3, idle: 4, iowait: 5, irq: 6, softirq: 7, steal: 8 },
    },
  };
  assert.equal(memorySampleSchema.safeParse(withCounters).success, true);
});

test("parseMeminfo converts kB to bytes", () => {
  const info = parseMeminfo(`MemTotal:       16384000 kB
MemFree:          524288 kB
MemAvailable:    4194304 kB
Cached:          2097152 kB
`);
  assert.equal(info.get("memtotal"), 16384000 * 1024);
  assert.equal(info.get("memavailable"), 4194304 * 1024);
});
