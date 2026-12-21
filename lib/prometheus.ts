/**
 * Prometheus text exposition (format 0.0.4) for Ronda, as a pure builder:
 * a flat gauge sample plus per-monitor series in, exposition string out.
 * No HTTP, no store, no SDK in here, so the whole surface is unit-testable
 * without a plugin host (see test/phase3-backend.test.mjs).
 *
 * Rules the builder enforces:
 * - Null or non-finite values omit their series entirely. An unknown value
 *   is never exported as 0: for ronda_monitor_up that would report a
 *   never-probed monitor as down.
 * - HELP and TYPE lines are emitted once per metric family, and only when
 *   the family has at least one series to carry them.
 * - Label values escape backslash, double quote, and newline per the
 *   exposition format. Monitor names are user input, so a name containing
 *   a quote or a newline must not be able to break out of its label.
 * - The output ends with exactly one trailing newline (empty output when
 *   there is nothing to export).
 */
import type { MemorySample, MetricPoint, MonitorWithUptime } from "./contract";

/** Flat gauge values for one machine sample. Null means "not known". */
export interface PrometheusSample {
  headroomBytes: number | null;
  usedBytes: number | null;
  swapUsedBytes: number | null;
  compressedBytes: number | null;
  cpuUsedPercent: number | null;
  load1: number | null;
  cpuCelsius: number | null;
  gpuCelsius: number | null;
  gpuBusyPercent: number | null;
  vcnBusyPercent: number | null;
}

/** One monitor's exported series. `up` is the last probe outcome. */
export interface PrometheusMonitorSeries {
  name: string;
  /** True if the last probe succeeded, false if it failed, null if never probed. */
  up: boolean | null;
  latencyMs: number | null;
  uptime24hPercent: number | null;
}

/** Live sample (lastPressure) to flat gauges. Used bytes exist only here. */
export function prometheusSampleFromMemory(sample: MemorySample): PrometheusSample {
  return {
    headroomBytes: sample.headroomBytes,
    usedBytes: sample.usedBytes,
    swapUsedBytes: sample.swapUsedBytes,
    compressedBytes: sample.compressedBytes,
    cpuUsedPercent: sample.cpu?.usedPercent ?? null,
    load1: sample.cpu?.load1 ?? null,
    cpuCelsius: sample.temp?.cpuCelsius ?? null,
    gpuCelsius: sample.temp?.gpuCelsius ?? null,
    gpuBusyPercent: sample.temp?.gpuBusyPercent ?? null,
    vcnBusyPercent: sample.temp?.vcnBusyPercent ?? null,
  };
}

/**
 * Stored metric row to flat gauges. metric_samples has no used-bytes
 * column, so ronda_used_bytes is null (omitted) on this path; every
 * other gauge maps straight across.
 */
export function prometheusSampleFromMetricPoint(point: MetricPoint): PrometheusSample {
  return {
    headroomBytes: point.headroomBytes,
    usedBytes: null,
    swapUsedBytes: point.swapUsedBytes,
    compressedBytes: point.compressedBytes,
    cpuUsedPercent: point.cpuUsedPercent,
    load1: point.load1,
    cpuCelsius: point.cpuCelsius,
    gpuCelsius: point.gpuCelsius,
    gpuBusyPercent: point.gpuBusyPercent,
    vcnBusyPercent: point.vcnBusyPercent,
  };
}

/**
 * Monitor row to exported series. `up` follows the last probe outcome
 * (monitor.lastOk), not the derived display state: a single failure is
 * already a failed probe even before the down transition confirms, and a
 * paused monitor still reports its last known outcome. Never probed
 * (lastOk null) exports no ronda_monitor_up series at all.
 */
export function prometheusMonitorFrom(monitor: MonitorWithUptime): PrometheusMonitorSeries {
  return {
    name: monitor.monitor.name,
    up: monitor.monitor.lastOk,
    latencyMs: monitor.lastLatencyMs,
    uptime24hPercent: monitor.uptime24h,
  };
}

/** Escape a label value for the text exposition format. */
export function escapePrometheusLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r\n|\r/g, "\\n")
    .replace(/\n/g, "\\n");
}

function finite(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function formatValue(value: number): string {
  return String(value);
}

/**
 * Build the exposition. `sample` may be null (nothing recorded yet), in
 * which case only monitor families are exported. Families with no series
 * at all emit nothing, not even HELP/TYPE.
 */
export function buildPrometheusExposition(
  sample: PrometheusSample | null,
  monitors: readonly PrometheusMonitorSeries[],
): string {
  const lines: string[] = [];

  const gauge = (name: string, help: string, value: number | null | undefined): void => {
    const v = finite(value);
    if (v === null) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${formatValue(v)}`);
  };

  if (sample !== null) {
    gauge("ronda_headroom_bytes", "Bytes available before the machine must compress or page.", sample.headroomBytes);
    gauge("ronda_used_bytes", "Bytes in use (app plus wired plus compressed).", sample.usedBytes);
    gauge("ronda_swap_used_bytes", "Bytes of swap currently in use.", sample.swapUsedBytes);
    gauge("ronda_compressed_bytes", "Bytes held compressed in RAM.", sample.compressedBytes);
    gauge("ronda_cpu_used_percent", "Whole-machine CPU used percent, 0 to 100.", sample.cpuUsedPercent);
    gauge("ronda_load1", "One-minute load average.", sample.load1);
    gauge("ronda_cpu_temp_celsius", "CPU temperature in Celsius, when a sensor reports it.", sample.cpuCelsius);
    gauge("ronda_gpu_temp_celsius", "GPU temperature in Celsius, when a sensor reports it.", sample.gpuCelsius);
    gauge("ronda_gpu_busy_percent", "GPU busy percent, 0 to 100, when reported.", sample.gpuBusyPercent);
    gauge("ronda_vcn_busy_percent", "Video decode/encode block busy percent, 0 to 100, when reported.", sample.vcnBusyPercent);
  }

  const upSeries = monitors
    .map((monitor) => ({ monitor, value: monitor.up === null ? null : monitor.up ? 1 : 0 }))
    .filter((row) => row.value !== null);
  if (upSeries.length > 0) {
    lines.push(
      "# HELP ronda_monitor_up 1 when the last probe succeeded, 0 when it failed.",
      "# TYPE ronda_monitor_up gauge",
    );
    for (const row of upSeries) {
      lines.push(`ronda_monitor_up{monitor="${escapePrometheusLabelValue(row.monitor.name)}"} ${formatValue(row.value as number)}`);
    }
  }

  const latencySeries = monitors
    .map((monitor) => ({ monitor, value: finite(monitor.latencyMs) }))
    .filter((row) => row.value !== null);
  if (latencySeries.length > 0) {
    lines.push(
      "# HELP ronda_monitor_latency_ms Last probe latency in milliseconds.",
      "# TYPE ronda_monitor_latency_ms gauge",
    );
    for (const row of latencySeries) {
      lines.push(`ronda_monitor_latency_ms{monitor="${escapePrometheusLabelValue(row.monitor.name)}"} ${formatValue(row.value as number)}`);
    }
  }

  const uptimeSeries = monitors
    .map((monitor) => ({ monitor, value: finite(monitor.uptime24hPercent) }))
    .filter((row) => row.value !== null);
  if (uptimeSeries.length > 0) {
    lines.push(
      "# HELP ronda_monitor_uptime_24h_percent Probe success percent over the last 24 hours.",
      "# TYPE ronda_monitor_uptime_24h_percent gauge",
    );
    for (const row of uptimeSeries) {
      lines.push(`ronda_monitor_uptime_24h_percent{monitor="${escapePrometheusLabelValue(row.monitor.name)}"} ${formatValue(row.value as number)}`);
    }
  }

  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
