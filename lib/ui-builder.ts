/**
 * Pure builders turning Ronda view-model data into `UiNode` specs.
 *
 * No React, no RPC, no sampling: callers (server.ts `uiSpec`, tests) pass the
 * exact objects the handwritten panel rendered and get back a spec carrying
 * the same displayed values, formatted with the same helpers from
 * lib/format.ts and the same tones from lib/ui.ts. The one deliberate
 * consolidation vs the old panel: a single history range state now drives
 * both the headroom chart and the dashboard sparklines (the server resolves
 * whichever series source the range implies, exactly as the two old
 * components did independently).
 */
import type {
  Consumer,
  DashboardPoint,
  GuardEvent,
  HistoryPoint,
  MachineRef,
  MetricPoint,
  MonitorState,
  Plan,
  ReliefResult,
  MonitorWithUptime,
  Pressure,
  ProcessKind,
} from "./contract";
import { formatAgo, formatBps, formatBytes, formatDuration, formatPercent, formatRate } from "./format";
import { dashboardPointFromMetricPoint } from "./dashboard-history";
import { headroomBytesAtUsedPercent } from "./pressure";
import { barPercent, kindLabel, levelTone, type Tone } from "./ui";
import type { ChartThreshold, UiNode } from "./ui-spec";

export const HISTORY_RANGE_OPTIONS: Array<{ label: string; ms: number }> = [
  { label: "1h", ms: 3_600_000 },
  { label: "6h", ms: 21_600_000 },
  { label: "24h", ms: 86_400_000 },
  { label: "7d", ms: 604_800_000 },
];
export const HISTORY_DEFAULT_RANGE_MS = 21_600_000;

/** Phase 4 attention thresholds: named constants, not magic numbers inline. */
export const ATTENTION_INSTANT_CPU_PERCENT = 50;
export const ATTENTION_ORPHAN_AGE_SECONDS = 3600;
/** Phase 4: consumer sub lines are bounded; the caption is dropped first when over. */
export const CONSUMER_SUB_MAX_CHARS = 90;

/** Join sub parts with " · ", dropping the caption first, then hard-truncating, past the cap. */
export function joinConsumerSub(caption: string | null, rest: readonly string[]): string {
  let parts: string[] = [];
  if (caption !== null && caption !== "") parts.push(caption);
  parts.push(...rest);
  let joined = parts.join(" · ");
  if (joined.length > CONSUMER_SUB_MAX_CHARS && caption !== null && caption !== "") {
    parts = [...rest];
    joined = parts.join(" · ");
  }
  if (joined.length > CONSUMER_SUB_MAX_CHARS) {
    joined = `${joined.slice(0, CONSUMER_SUB_MAX_CHARS - 1).trimEnd()}…`;
  }
  return joined;
}

/** Below this share of total RAM the largest-consumers bar chart is not
 *  worth drawing; the card shows a quiet-state sentence instead. */
export const LARGE_CONSUMER_SHARE_THRESHOLD = 0.02;

/** True when a consumer group belongs on the Phase 4 "Needs attention" card. */
export function consumerNeedsAttention(consumer: Consumer): boolean {
  if (
    consumer.instantCpuPercent !== null &&
    consumer.instantCpuPercent !== undefined &&
    consumer.instantCpuPercent >= ATTENTION_INSTANT_CPU_PERCENT
  ) {
    return true;
  }
  if (consumer.parentPid <= 1 && consumer.rootPid > 1 && consumer.ageSeconds > ATTENTION_ORPHAN_AGE_SECONDS) {
    return true;
  }
  if (consumer.deletedExe === true) return true;
  return false;
}

/** Highlight threshold below the attention bar: busy right now (instant
 *  CPU at least 25%) or heavy in one group (at least 15% of physical RAM). */
export const HIGH_INSTANT_CPU_PERCENT = 25;
export const HIGH_SHARE_OF_TOTAL = 0.15;

/** True when a consumer group is currently high enough to highlight in the
 *  overview "High now" card (a level below the Needs attention card). */
export function consumerIsHigh(consumer: Consumer, totalBytes: number): boolean {
  if (
    consumer.instantCpuPercent !== null &&
    consumer.instantCpuPercent !== undefined &&
    consumer.instantCpuPercent >= HIGH_INSTANT_CPU_PERCENT
  ) {
    return true;
  }
  return totalBytes > 0 && consumer.bytes / totalBytes >= HIGH_SHARE_OF_TOTAL;
}

/**
 * Phase 6 calendar heatmap: turn the ascending 90d strip (store day buckets
 * ending now) into Monday-start week columns of exactly 7 cells. Cell
 * encoding matches the `heatmap` node in lib/ui-spec.ts: 1 = ok, 2 = failed,
 * 0/null = no data. Leading cells pad to the weekday offset of the first
 * bucket in LOCAL time (Monday = 0 .. Sunday = 6); the final week pads with
 * 0 up to length 7. Padding cells are explicit no-data (0), never fabricated
 * probe results. Empty input yields no weeks. A 90-day strip produces at
 * most 14 weeks, well under the heatmap schema cap of 53.
 */
export function calendarizeStrip90(
  strip90: readonly { atMs: number; ok: boolean | null }[],
): Array<Array<0 | 1 | 2 | null>> {
  if (strip90.length === 0) return [];
  const offset = (new Date(strip90[0].atMs).getDay() + 6) % 7;
  const cells: Array<0 | 1 | 2 | null> = [];
  for (let i = 0; i < offset; i += 1) cells.push(0);
  for (const point of strip90) cells.push(point.ok === true ? 1 : point.ok === false ? 2 : 0);
  while (cells.length % 7 !== 0) cells.push(0);
  const weeks: Array<Array<0 | 1 | 2 | null>> = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/**
 * Thermal colour scale shared by the hero tiles and the dashboard
 * sparklines: blue cold, warm yellow normal, red hot. Null (no sensor
 * reading) is neutral.
 */
export function thermalTone(celsius: number | null): Tone {
  if (celsius === null) return "neutral";
  if (celsius >= 75) return "critical";
  if (celsius >= 40) return "warm";
  return "cold";
}

/** Phase 6: fixed bin count for the overview headroom distribution histogram. */
export const HEADROOM_HISTOGRAM_BINS = 12;

export const ATTRIBUTION_TEXT =
  "Per-process figures are resident set size. Shared pages count once per process that maps them, " +
  "so this table sums to more than the machine holds, rank with it, reconcile with the totals above.";

/* ------------------------------------------------------------------ */
/* shared helpers                                                      */
/* ------------------------------------------------------------------ */

function rangeButtons(rangeMs: number): UiNode {
  return {
    kind: "row",
    children: HISTORY_RANGE_OPTIONS.map((range) => ({
      kind: "button",
      label: range.label,
      action: { type: "range", rangeMs: range.ms },
      variant: rangeMs === range.ms ? "secondary" : "ghost",
    })),
  };
}

/**
 * Short axis time label for chart points: HH:MM local clock for ranges up
 * to 48h, "day HH:MM" beyond that. Full ISO strings are far too wide for
 * axis ticks and rendered overlapping in the panel.
 */
function formatChartTimeLabel(atMs: number, rangeMs: number): string {
  const d = new Date(atMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return rangeMs > 48 * 3_600_000 ? `${d.getDate()} ${hh}:${mm}` : `${hh}:${mm}`;
}

function formatResolution(resolutionMs: number, source: "raw" | "rollup" | "merged"): string {
  if (source === "merged") return `${Math.max(1, Math.round(resolutionMs / 60_000))}m rollups + raw tail`;
  if (source === "rollup") return `${Math.max(1, Math.round(resolutionMs / 60_000))}m rollups`;
  return resolutionMs < 60_000
    ? `${Math.max(1, Math.round(resolutionMs / 1000))}s buckets`
    : `${Math.round(resolutionMs / 60_000)}m buckets`;
}

function latestValue<T>(points: readonly T[], valueOf: (point: T) => number | null): number | null {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const value = valueOf(points[index]);
    if (value !== null) return value;
  }
  return null;
}

function paddedRange(values: readonly number[]): { min?: number; max?: number } {
  if (values.length === 0) return {};
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = Math.max(2, (hi - lo) * 0.15);
  return { min: lo - pad, max: hi + pad };
}

function consumerRow(consumer: Consumer, max: number, showComposition: boolean | undefined): UiNode {
  // Same caption rule as the old ConsumerRow in components/consumers.tsx.
  const caption =
    showComposition === true
      ? consumer.detail
      : consumer.threadTitle !== null && consumer.threadTitle !== consumer.label
        ? consumer.threadTitle
        : null;
  // Phase 4 telemetry after the caption, in order: CPU (instant when
  // sampled, else lifetime avg when >0), port, orphan, then count/age.
  const rest: string[] = [];
  if (consumer.instantCpuPercent !== null && consumer.instantCpuPercent !== undefined) {
    rest.push(`CPU ${consumer.instantCpuPercent.toFixed(1)}%`);
  } else if (consumer.cpuPercent > 0) {
    rest.push(`CPU ${consumer.cpuPercent.toFixed(1)}% avg`);
  }
  if (consumer.port !== null) rest.push(`port ${consumer.port}`);
  if (consumer.parentPid <= 1 && consumer.rootPid > 1) rest.push("orphan");
  if (consumer.deletedExe === true) rest.push("deleted exe");
  if (consumer.processCount > 1) rest.push(`${consumer.processCount} procs`);
  rest.push(formatDuration(consumer.ageSeconds * 1000));
  const sub = joinConsumerSub(caption, rest);
  // Labels can carry long process command lines (e.g. a Gradle daemon's
  // full -cp argument list); the spec schema caps labels at 200 chars and
  // the RPC output validation rejects the whole spec without this trim.
  const label = consumer.label.length > 200 ? `${consumer.label.slice(0, 199)}…` : consumer.label;
  return {
    kind: "rows",
    rows: [
      {
        label,
        valueText: formatBytes(consumer.bytes),
        barPercent: barPercent(consumer.bytes, max),
        tone: "info",
        sub,
      },
    ],
  };
}

function consumersRowsNode(
  title: string,
  hint: string,
  consumers: readonly Consumer[],
  emptyMessage: string,
  showComposition?: boolean,
): UiNode {
  if (consumers.length === 0) {
    return { kind: "card", title, children: [{ kind: "text", body: emptyMessage, tone: "neutral", size: "sm" }] };
  }
  const max = Math.max(...consumers.map((row) => row.bytes), 1);
  const flat = consumers.map((consumer) => consumerRow(consumer, max, showComposition));
  const rows = flat.flatMap((node) => (node.kind === "rows" ? node.rows : []));
  return { kind: "rows", title, hint, rows };
}

/* ------------------------------------------------------------------ */
/* hero (PressureBand tiles, spec-driven)                              */
/* ------------------------------------------------------------------ */

/**
 * One-sentence plain-language tooltips for the hero metric tiles: what the
 * number means and when it should worry you. Bounded by the ui-spec tooltip
 * schema (max 200 chars); the renderer reads the field defensively.
 */
export const HERO_TOOLTIPS = {
  headroom:
    "Free memory available before the machine must compress or page to disk, so low headroom means new work gets slow fast.",
  compressed:
    "Memory squeezed to fit more in RAM, so a large or growing value means the kernel is working hard to keep up.",
  swap: "Memory spilled to disk because RAM ran out, so a rising swap total means the machine is paying disk latency.",
  pagingIn:
    "Memory being read back from disk right now, so sustained paging in means apps stall waiting on disk.",
  cpuTemp:
    "Processor temperature, so sustained heat in the critical tone means thermal throttling is likely costing speed.",
  gpuTemp:
    "Graphics processor temperature, so sustained heat in the critical tone means the GPU is throttling under load.",
} as const;

/** Truncate to the `text` node body bound (1000) with an ellipsis. */
function boundBodyText(text: string): string {
  return text.length > 1000 ? `${text.slice(0, 999).trimEnd()}…` : text;
}

/** Truncate a diagnose topic to the action schema bound (80), never empty. */
function shortDiagnoseTopic(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "memory pressure";
  return trimmed.length > 80 ? `${trimmed.slice(0, 79).trimEnd()}…` : trimmed;
}

/**
 * Spec-driven hero for the pinned pressure band: metric tiles (headroom,
 * compressed, swap, paging in, CPU/GPU temp when sensed) with tooltips, a
 * segmented composition bar, and text nodes for the pressure signals (or
 * the reason when no signal graded). The stack children are, in order:
 * [0] tiles row, [1] segmented composition, [2..] signal/reason texts. The
 * app shell splits them into the header tile grid and the collapsible
 * details region so the mobile collapse behaviour is preserved. Values,
 * notes and tones match the old handwritten PressureBand tiles exactly;
 * the segmented legend shows percents where the old bar showed bytes.
 */
export function buildHeroSpec(pressure: Pressure): UiNode {
  const { sample } = pressure;
  const tone = levelTone(pressure.level);
  const temp = sample.temp;
  const gpuHint =
    temp?.vcnBusyPercent !== null && temp?.vcnBusyPercent !== undefined
      ? `VCN ${temp.vcnBusyPercent}%`
      : temp?.gpuBusyPercent !== null && temp?.gpuBusyPercent !== undefined
        ? `GPU busy ${temp.gpuBusyPercent}%`
        : undefined;

  const tiles: UiNode[] = [
    {
      kind: "metric",
      label: "Headroom",
      value: formatBytes(sample.headroomBytes),
      note: "before it pages",
      tone,
      tooltip: HERO_TOOLTIPS.headroom,
    },
    {
      kind: "metric",
      label: "Compressed",
      value: formatBytes(sample.compressedBytes),
      ...(sample.compressionRatio > 1
        ? { note: `${sample.compressionRatio.toFixed(1)}x squeeze` }
        : {}),
      tooltip: HERO_TOOLTIPS.compressed,
    },
    {
      kind: "metric",
      label: "Swap",
      value: formatBytes(sample.swapUsedBytes),
      note: `of ${formatBytes(sample.swapTotalBytes)}`,
      tooltip: HERO_TOOLTIPS.swap,
    },
    {
      kind: "metric",
      label: "Paging in",
      value: sample.swapInRate > 0 ? formatRate(sample.swapInRate) : "—",
      tone: sample.swapInRate > 0 ? "warn" : "neutral",
      note: sample.swapInRate > 0 ? "reading memory off disk" : "not paging",
      tooltip: HERO_TOOLTIPS.pagingIn,
    },
  ];
  if (temp?.cpuCelsius !== null && temp?.cpuCelsius !== undefined) {
    tiles.push({
      kind: "metric",
      label: "CPU temp",
      value: `${temp.cpuCelsius.toFixed(1)}°C`,
      tone: thermalTone(temp.cpuCelsius),
      ...(temp.source !== null && temp.source !== undefined ? { note: temp.source } : {}),
      tooltip: HERO_TOOLTIPS.cpuTemp,
    });
  }
  if (temp?.gpuCelsius !== null && temp?.gpuCelsius !== undefined) {
    tiles.push({
      kind: "metric",
      label: "GPU temp",
      value: `${temp.gpuCelsius.toFixed(1)}°C`,
      tone: thermalTone(temp.gpuCelsius),
      ...(gpuHint !== undefined ? { note: gpuHint } : {}),
      tooltip: HERO_TOOLTIPS.gpuTemp,
    });
  }

  const total = Math.max(1, sample.totalBytes);
  const pct = (bytes: number): number => (bytes / total) * 100;
  const componentSegments = (
    [
      { label: "App memory", bytes: sample.appBytes, tone },
      { label: "Wired", bytes: sample.wiredBytes, tone },
      { label: "Compressed", bytes: sample.compressedBytes, tone },
      { label: "Cached files", bytes: sample.cachedFileBytes, tone: "neutral" as Tone },
    ] as const
  )
    .filter((segment) => segment.bytes > 0)
    .map((segment) => ({ label: segment.label, percent: pct(segment.bytes), tone: segment.tone }));
  const segments =
    componentSegments.length > 0 ? componentSegments : [{ label: "Free", percent: 100, tone: "neutral" as Tone }];

  const signalTexts: UiNode[] =
    pressure.signals.length > 0
      ? pressure.signals.map((signal) => ({
          kind: "text" as const,
          body: boundBodyText(signal.detail),
          tone: levelTone(signal.level),
          size: "sm" as const,
        }))
      : [{ kind: "text", body: boundBodyText(pressure.reason), tone: "neutral", size: "sm" }];

  return {
    kind: "stack",
    children: [{ kind: "row", children: tiles }, { kind: "segmented", segments }, ...signalTexts],
  };
}

/**
 * Diagnostics card for the overview, present only when something is wrong:
 * pressure signals graded, or consumers on the attention/high-now lists.
 * Every line is derived from the existing signals, reason, and consumer
 * lists; no diagnosis is invented. The single button hands a short topic
 * to an agent through the existing escalate RPC (note=topic in app.tsx).
 */
function diagnosticsCard(
  pressure: Pressure,
  attentionConsumers: readonly Consumer[],
  highNowConsumers: readonly Consumer[],
): UiNode | null {
  if (pressure.signals.length === 0 && attentionConsumers.length === 0 && highNowConsumers.length === 0) {
    return null;
  }
  const topic = shortDiagnoseTopic(
    pressure.signals.length > 0
      ? pressure.signals[0].detail
      : attentionConsumers.length > 0
        ? `Needs attention: ${attentionConsumers[0].label}`
        : highNowConsumers.length > 0
          ? `High now: ${highNowConsumers[0].label}`
          : pressure.reason,
  );
  const children: UiNode[] = [];
  if (pressure.signals.length > 0) {
    for (const signal of pressure.signals) {
      children.push({
        kind: "text",
        body: boundBodyText(signal.detail),
        tone: levelTone(signal.level),
        size: "sm",
      });
    }
  } else {
    children.push({ kind: "text", body: boundBodyText(pressure.reason), tone: "neutral", size: "sm" });
  }
  if (attentionConsumers.length > 0) {
    const count = attentionConsumers.length;
    children.push({
      kind: "text",
      body: `${count} consumer group${count === 1 ? " needs" : "s need"} attention (hot, orphaned, or a deleted executable).`,
      tone: "warn",
      size: "sm",
    });
  }
  if (highNowConsumers.length > 0) {
    const count = highNowConsumers.length;
    children.push({
      kind: "text",
      body: `${count} consumer group${count === 1 ? " is" : "s are"} busy or heavy right now.`,
      tone: "neutral",
      size: "sm",
    });
  }
  children.push({
    kind: "text",
    body: `Recommended next step: ask an agent to diagnose: ${topic}`,
    tone: "neutral",
    size: "sm",
  });
  children.push({
    kind: "button",
    label: "Diagnose with an agent",
    action: { type: "diagnose", topic },
    variant: "outline",
    ariaLabel: `Diagnose with an agent: ${topic}`,
  });
  return { kind: "card", title: "Diagnostics", children };
}

/* ------------------------------------------------------------------ */
/* overview                                                            */
/* ------------------------------------------------------------------ */

export interface OverviewSpecInput {
  pressure: Pressure;
  /** Overview history series (the default 6h view), as `store.history()` returns it. */
  historyPoints?: readonly HistoryPoint[];
  /** Persisted metric series for non-default ranges; ignored at the 6h default. */
  metricPoints?: readonly MetricPoint[] | null;
  /** Resolution metadata for the metric series, shown for non-default ranges. */
  historyMeta?: { resolutionMs: number; source: "raw" | "rollup" | "merged" } | null;
  /** Dashboard sparkline points for the active range (ring buffer at 6h, mapped metrics otherwise). */
  dashboardPoints?: readonly DashboardPoint[];
  /**
   * Phase 5: most recent bandwidth rates (store.latestRates), for the
   * conditional Disk read/write and Net down/up tiles. Null/absent renders
   * no rate tiles, exactly like a machine with no IO source yet.
   */
  latestRates?: {
    diskReadBps: number | null;
    diskWriteBps: number | null;
    netRxBps: number | null;
    netTxBps: number | null;
  } | null;
  byKind: ReadonlyArray<{ kind: ProcessKind; bytes: number; count: number }>;
  consumers: readonly Consumer[];
  rangeMs?: number;
  /** Owned by the handwritten machine bar in app.tsx; accepted for parity, not rendered here. */
  machineName?: string;
  samplingSource?: string;
}

export function buildOverviewSpec(input: OverviewSpecInput): UiNode {
  const { pressure } = input;
  const rangeMs = input.rangeMs ?? HISTORY_DEFAULT_RANGE_MS;
  const tone = levelTone(pressure.level);
  const { sample } = pressure;
  const usedFraction = sample.totalBytes > 0 ? sample.usedBytes / sample.totalBytes : 0;

  /* Headroom chart card: the default 6h range is exactly the overview
   * history (same series the old HistoryChart drew); any other range uses
   * the persisted metric series filtered to headroom points, as before. */
  const chartPoints: Array<{ atMs: number; headroomBytes: number }> =
    rangeMs === HISTORY_DEFAULT_RANGE_MS
      ? (input.historyPoints ?? []).map((point) => ({ atMs: point.atMs, headroomBytes: point.headroomBytes }))
      : (input.metricPoints ?? [])
          .filter((point) => point.headroomBytes !== null)
          .map((point) => ({ atMs: point.atMs, headroomBytes: point.headroomBytes ?? 0 }));

  const historyMetrics: UiNode[] = [
    { kind: "metric", label: "Used", value: formatPercent(usedFraction, 1), tone },
    { kind: "metric", label: "Headroom", value: formatBytes(sample.headroomBytes), tone },
    {
      kind: "metric",
      label: "Compressed",
      value: formatBytes(sample.compressedBytes),
      ...(sample.compressionRatio > 1
        ? { note: `${sample.compressionRatio.toFixed(1)}x squeeze` }
        : {}),
    },
  ];
  // Phase 4 host extras, only when the sample carries them (Go Linux core).
  if (sample.cpu?.ioWaitPercent !== null && sample.cpu?.ioWaitPercent !== undefined) {
    historyMetrics.push({
      kind: "metric",
      label: "IO wait",
      value: `${sample.cpu.ioWaitPercent.toFixed(1)}%`,
      tone: "neutral",
    });
  }
  const rootDisk = sample.disks?.find((disk) => disk.path === "/");
  if (rootDisk !== undefined && rootDisk.usePercent !== null) {
    historyMetrics.push({
      kind: "metric",
      label: "Disk /",
      value: `${rootDisk.usePercent.toFixed(1)}%`,
      tone: "neutral",
    });
  }
  // Phase 5 bandwidth tiles, right after Disk /: one per channel with a
  // computable rate, only when latestRates carries data.
  if (input.latestRates != null) {
    const rateTiles: Array<{ label: string; value: number | null }> = [
      { label: "Disk read", value: input.latestRates.diskReadBps },
      { label: "Disk write", value: input.latestRates.diskWriteBps },
      { label: "Net down", value: input.latestRates.netRxBps },
      { label: "Net up", value: input.latestRates.netTxBps },
    ];
    for (const tile of rateTiles) {
      if (tile.value !== null && Number.isFinite(tile.value)) {
        historyMetrics.push({ kind: "metric", label: tile.label, value: formatBps(tile.value), tone: "neutral" });
      }
    }
  }
  if (sample.cpu?.avgFreqMHz !== null && sample.cpu?.avgFreqMHz !== undefined) {
    historyMetrics.push({
      kind: "metric",
      label: "CPU freq",
      value: `${Math.round(sample.cpu.avgFreqMHz)} MHz`,
      tone: "neutral",
    });
  }
  // Chunk the metric tiles into balanced rows of at most five so the
  // card does not wrap into a ragged 6+4 split at panel widths.
  const historyChildren: UiNode[] = [];
  for (let i = 0; i < historyMetrics.length; i += 5) {
    historyChildren.push({ kind: "row", children: historyMetrics.slice(i, i + 5) });
  }
  const headerTexts: string[] = [];
  if (rangeMs !== HISTORY_DEFAULT_RANGE_MS && input.historyMeta != null) {
    headerTexts.push(formatResolution(input.historyMeta.resolutionMs, input.historyMeta.source));
  }
  if (chartPoints.length >= 2) {
    const max = Math.max(...chartPoints.map((point) => point.headroomBytes), 1);
    const span = Math.max(1, chartPoints[chartPoints.length - 1].atMs - chartPoints[0].atMs);
    headerTexts.push(`peak ${formatBytes(max)} · ${Math.round(span / 60_000)} minutes`);
  }
  historyChildren.push({
    kind: "row",
    children: [
      headerTexts.length > 0
        ? { kind: "text", body: headerTexts.join(" · "), tone: "neutral", size: "sm" }
        : { kind: "text", body: "Collecting history", tone: "neutral", size: "sm" },
      rangeButtons(rangeMs),
    ],
  });
  if (chartPoints.length < 2) {
    historyChildren.push({ kind: "text", body: "Collecting history…", tone: "neutral", size: "sm" });
  } else {
    // Phase 5 threshold lines: the headroom byte boundaries at which the
    // warn and critical used percents trip, via the same helper
    // gradePercent uses (lib/pressure.ts headroomBytesAtUsedPercent).
    // Included only when distinct (warnPercent != criticalPercent) and
    // inside the plotted domain [0, chart max].
    const chartMax = Math.max(...chartPoints.map((point) => point.headroomBytes));
    const chartThresholds: ChartThreshold[] = [];
    const warnBytes = headroomBytesAtUsedPercent(sample.totalBytes, pressure.thresholds.warnPercent);
    const criticalBytes = headroomBytesAtUsedPercent(sample.totalBytes, pressure.thresholds.criticalPercent);
    if (
      warnBytes !== null &&
      criticalBytes !== null &&
      warnBytes !== criticalBytes &&
      warnBytes >= 0 &&
      warnBytes <= chartMax
    ) {
      chartThresholds.push({ value: warnBytes, label: "warn", tone: "warn" });
    }
    if (
      criticalBytes !== null &&
      warnBytes !== null &&
      criticalBytes !== warnBytes &&
      criticalBytes >= 0 &&
      criticalBytes <= chartMax
    ) {
      chartThresholds.push({ value: criticalBytes, label: "critical", tone: "critical" });
    }
    historyChildren.push({
      kind: "chart",
      chartKind: "area",
      labels: chartPoints.map((point) => formatChartTimeLabel(point.atMs, rangeMs)),
      series: [{ name: "Headroom", values: chartPoints.map((point) => point.headroomBytes) }],
      unit: "bytes",
      source: rangeMs === HISTORY_DEFAULT_RANGE_MS ? "overview history" : "metrics history",
      tone,
      smooth: true,
      gradient: true,
      axisLabels: true,
      ...(chartThresholds.length > 0 ? { thresholds: chartThresholds } : {}),
    });
  }
  const historyCard: UiNode = { kind: "card", title: "Headroom over time", children: historyChildren };

  /* Dashboard sparklines: identical latest/range/tone math to the old
   * Dashboard component in components/dashboard.tsx. */
  const points: readonly DashboardPoint[] =
    input.dashboardPoints ??
    (rangeMs !== HISTORY_DEFAULT_RANGE_MS && input.metricPoints != null
      ? input.metricPoints.map(dashboardPointFromMetricPoint)
      : []);
  const cpuLatest = latestValue(points, (point) => point.cpuUsedPercent);
  const memLatest = latestValue(points, (point) => point.memUsedPercent);
  const tempLatest = latestValue(points, (point) => point.tempCelsius);
  const tempRange = paddedRange(
    points.map((point) => point.tempCelsius).filter((value): value is number => value !== null),
  );
  const gpuTempLatest = latestValue(points, (point) => point.gpuTempCelsius ?? null);
  const gpuTempRange = paddedRange(
    points.map((point) => point.gpuTempCelsius ?? null).filter((value): value is number => value !== null),
  );
  const hasVcn = points.some((point) => point.vcnBusyPercent !== null && point.vcnBusyPercent !== undefined);
  const hasGpuBusy = points.some(
    (point) => point.gpuBusyPercent !== null && point.gpuBusyPercent !== undefined,
  );
  const hasGpuRow = Object.keys(gpuTempRange).length > 0 || hasVcn || hasGpuBusy;
  const busyLatest = latestValue(points, (point) =>
    hasVcn ? (point.vcnBusyPercent ?? null) : (point.gpuBusyPercent ?? null),
  );
  const lastPoint = points[points.length - 1];
  const thermal = sample.temp;
  const thermalText =
    tempLatest !== null
      ? `${tempLatest.toFixed(1)}°C`
      : thermal?.thermalPressure !== null && thermal?.thermalPressure !== undefined
        ? thermal.thermalPressure
        : (lastPoint?.thermalPressure ?? null);
  const thermalNote =
    tempLatest === null &&
    (thermal?.thermalPressure !== null && thermal?.thermalPressure !== undefined) &&
    thermal?.cpuSpeedLimitPercent !== null &&
    thermal?.cpuSpeedLimitPercent !== undefined
      ? `speed ${thermal.cpuSpeedLimitPercent}%`
      : undefined;
  // Thermal color scale: blue cold, warm yellow normal, red hot. The old
  // warn-at-65 scale kept tropical idle machines permanently red-ish.
  const tempTone: Tone = thermalTone(tempLatest);
  const gpuTempTone: Tone = thermalTone(gpuTempLatest);

  const sparklineStack = (node: UiNode, note?: string): UiNode =>
    note === undefined
      ? node
      : { kind: "stack", children: [node, { kind: "text", body: note, tone: "neutral", size: "sm" }] };

  const dashboardChildren: UiNode[] = [
    {
      kind: "row",
      children: [
        sparklineStack({
          kind: "sparkline",
          label: "CPU",
          latest: cpuLatest === null ? "--" : `${cpuLatest.toFixed(1)}%`,
          values: points.map((point) => point.cpuUsedPercent),
          min: 0,
          max: 100,
          tone: cpuLatest !== null && cpuLatest >= 80 ? "critical" : cpuLatest !== null && cpuLatest >= 50 ? "warn" : "info",
          smooth: true,
          gradient: true,
          filled: false,
        }),
        sparklineStack({
          kind: "sparkline",
          label: "Memory",
          latest: memLatest === null ? "--" : `${memLatest.toFixed(1)}%`,
          values: points.map((point) => point.memUsedPercent),
          min: 0,
          max: 100,
          tone:
            memLatest !== null && memLatest >= pressure.thresholds.criticalPercent
              ? "critical"
              : memLatest !== null && memLatest >= pressure.thresholds.warnPercent
                ? "warn"
                : "neutral",
          smooth: true,
          gradient: true,
        }),
        sparklineStack(
          {
            kind: "sparkline",
            label: "Temperature",
            latest: thermalText === null ? "--" : thermalText,
            values: points.map((point) => point.tempCelsius),
            min: tempRange.min,
            max: tempRange.max,
            tone: tempTone,
            smooth: true,
            gradient: true,
          },
          thermalNote,
        ),
      ],
    },
  ];
  if (hasGpuRow) {
    dashboardChildren.push({
      kind: "row",
      children: [
        {
          kind: "sparkline",
          label: "GPU temperature",
          latest: gpuTempLatest === null ? "--" : `${gpuTempLatest.toFixed(1)}°C`,
          values: points.map((point) => point.gpuTempCelsius ?? null),
          min: gpuTempRange.min,
          max: gpuTempRange.max,
          tone: gpuTempTone,
          smooth: true,
          gradient: true,
        },
        {
          kind: "sparkline",
          label: hasVcn ? "iGPU video (VCN)" : "iGPU busy",
          latest: busyLatest === null ? "--" : `${busyLatest.toFixed(1)}%`,
          values: points.map((point) => (hasVcn ? (point.vcnBusyPercent ?? null) : (point.gpuBusyPercent ?? null))),
          min: 0,
          max: 100,
          tone:
            busyLatest !== null && busyLatest >= 90 ? "critical" : busyLatest !== null && busyLatest >= 50 ? "warn" : "info",
          smooth: true,
          gradient: true,
        },
      ],
    });
  }
  // Phase 5 IO sparklines: per channel, only when the points carry any
  // non-null rate. At non-default ranges the dashboard points already map
  // the persisted rates; at the 6h default the ring buffer has none, so
  // fall back to metricPoints when the server supplied them.
  const ioChannels: Array<{
    label: string;
    valueOf: (point: DashboardPoint) => number | null | undefined;
  }> = [
    { label: "Disk read", valueOf: (point) => point.diskReadBps },
    { label: "Disk write", valueOf: (point) => point.diskWriteBps },
    { label: "Net down", valueOf: (point) => point.netRxBps },
    { label: "Net up", valueOf: (point) => point.netTxBps },
  ];
  const hasAnyRate = (candidates: readonly DashboardPoint[]): boolean =>
    candidates.some((point) => ioChannels.some((channel) => {
      const value = channel.valueOf(point);
      return value !== null && value !== undefined && Number.isFinite(value);
    }));
  const ioPoints: readonly DashboardPoint[] = hasAnyRate(points)
    ? points
    : input.metricPoints != null
      ? input.metricPoints.map(dashboardPointFromMetricPoint)
      : points;
  const ioSparklines: UiNode[] = [];
  for (const channel of ioChannels) {
    const values = ioPoints.map((point) => channel.valueOf(point) ?? null);
    if (!values.some((value) => value !== null && Number.isFinite(value))) continue;
    const latest = latestValue(values.map((value) => ({ value })), (entry) => entry.value);
    const seriesMax = Math.max(...values.filter((value): value is number => value !== null), 0);
    ioSparklines.push({
      kind: "sparkline",
      label: channel.label,
      latest: latest === null ? "--" : formatBps(latest),
      values,
      min: 0,
      // Activity state: latest rate against this series' own peak.
      tone:
        latest !== null && seriesMax > 0 && latest >= seriesMax * 0.8
          ? "critical"
          : latest !== null && seriesMax > 0 && latest >= seriesMax * 0.5
            ? "warn"
            : "info",
      smooth: true,
      gradient: true,
    });
  }
  if (ioSparklines.length > 0) {
    dashboardChildren.push({ kind: "row", children: ioSparklines });
  }
  if (tempLatest === null && thermalText !== null) {
    dashboardChildren.push({
      kind: "text",
      body: `Thermal ${thermalText}${thermalNote === undefined ? "" : ` · ${thermalNote}`}`,
      tone: "neutral",
      size: "sm",
    });
  }
  if (rangeMs !== HISTORY_DEFAULT_RANGE_MS && input.historyMeta != null) {
    dashboardChildren.unshift({
      kind: "text",
      body: formatResolution(input.historyMeta.resolutionMs, input.historyMeta.source),
      tone: "neutral",
      size: "sm",
    });
  }
  // Each sparkline gets its own card instead of all charts piling into one
  // History card: on narrow panels the stacked rows read as one tall wall,
  // while per-chart cards let the reader find a single series quickly.
  // Non-row notes (resolution/thermal text) fold into the first card.
  const sparklineCards: UiNode[] = [];
  const dashboardExtras: UiNode[] = [];
  for (const child of dashboardChildren) {
    if (child.kind === "row") {
      for (const item of child.children) {
        sparklineCards.push({ kind: "card", children: [item] });
      }
    } else {
      dashboardExtras.push(child);
    }
  }
  if (sparklineCards.length > 0 && dashboardExtras.length > 0) {
    const first = sparklineCards[0];
    if (first.kind === "card") first.children.unshift(...dashboardExtras);
  }
  // Pair the per-sparkline cards into rows of two: the renderer gives card
  // children full width below sm (one column on mobile) and flex-1 halves
  // from sm up (two columns on desktop).
  const dashboardCards: UiNode[] = [];
  for (let i = 0; i < sparklineCards.length; i += 2) {
    dashboardCards.push({ kind: "row", children: sparklineCards.slice(i, i + 2) });
  }
  if (dashboardCards.length === 0) {
    dashboardCards.push({ kind: "card", title: "History", children: dashboardChildren });
  }

  const children: UiNode[] = [historyCard, ...dashboardCards];

  // Phase 6 headroom distribution: 12 equal-width bins over the plotted
  // headroom range, counting the same chartPoints the area chart draws, so
  // bin counts always sum to chartPoints.length. Skipped below 12 points
  // (a histogram of a handful of samples says nothing) and when every point
  // is equal (zero width has no bins to draw).
  if (chartPoints.length >= 12) {
    const values = chartPoints.map((point) => point.headroomBytes);
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (max > min) {
      const width = (max - min) / HEADROOM_HISTOGRAM_BINS;
      const counts = new Array<number>(HEADROOM_HISTOGRAM_BINS).fill(0);
      for (const value of values) {
        // The maximum lands in the last bin via the clamp.
        const index = Math.min(HEADROOM_HISTOGRAM_BINS - 1, Math.floor((value - min) / width));
        counts[index] += 1;
      }
      children.push({
        kind: "card",
        title: "Headroom distribution",
        children: [
          {
            kind: "chart",
            chartKind: "bar",
            labels: Array.from({ length: HEADROOM_HISTOGRAM_BINS }, (_, i) => formatBytes(min + i * width)),
            series: [{ name: "Samples", values: counts }],
            unit: "samples",
            source: "range distribution",
          },
        ],
      });
    }
  }

  if (input.byKind.length > 0) {
    children.push({
      kind: "card",
      title: "Memory by kind",
      children: [
        {
          kind: "chart",
          chartKind: "donut",
          labels: input.byKind.map((row) => kindLabel(row.kind)),
          series: [{ name: "Bytes", values: input.byKind.map((row) => row.bytes) }],
          unit: "bytes",
          source: "byKind totals",
        },
      ],
    });
  }

  if (input.consumers.length > 0) {
    const topConsumers = [...input.consumers].sort((a, b) => b.bytes - a.bytes).slice(0, 8);
    const topShare = sample.totalBytes > 0 ? topConsumers[0].bytes / sample.totalBytes : 0;
    if (topShare < LARGE_CONSUMER_SHARE_THRESHOLD) {
      children.push({
        kind: "card",
        title: "Largest consumers (RAM)",
        children: [
          {
            kind: "text",
            body: `No large consumers right now — the largest group is ${topConsumers[0].label} at ${formatBytes(topConsumers[0].bytes)} (${formatPercent(topShare)} of RAM).`,
            tone: "neutral",
            size: "sm",
          },
        ],
      });
    } else {
      children.push({
        kind: "card",
        title: "Largest consumers (RAM)",
        children: [
          {
            kind: "chart",
            chartKind: "bar",
            labels: topConsumers.map((consumer) =>
              consumer.label.length > 18 ? `${consumer.label.slice(0, 17)}…` : consumer.label,
            ),
            series: [{ name: "RAM", values: topConsumers.map((consumer) => consumer.bytes) }],
            unit: "bytes",
            source: "largest consumers",
          },
        ],
      });
    }
  }

  if (input.byKind.length > 0) {
    const total = input.byKind.reduce((sum, row) => sum + row.bytes, 0);
    const max = Math.max(...input.byKind.map((row) => row.bytes), 1);
    children.push({
      kind: "rows",
      rows: input.byKind.map((row) => ({
        label: kindLabel(row.kind),
        valueText: `${formatBytes(row.bytes)}${total > 0 ? ` · ${formatPercent(row.bytes / total)}` : ""}`,
        barPercent: barPercent(row.bytes, max),
        tone: "info" as const,
      })),
    });
  }

  const attentionConsumers = input.consumers.filter(consumerNeedsAttention);
  const highNowConsumers = input.consumers.filter(
    (consumer) => !attentionConsumers.includes(consumer) && consumerIsHigh(consumer, sample.totalBytes),
  );

  const diagnostics = diagnosticsCard(pressure, attentionConsumers, highNowConsumers);
  if (diagnostics !== null) {
    children.push(diagnostics);
  }

  if (attentionConsumers.length > 0) {
    children.push(
      consumersRowsNode(
        "Needs attention",
        "hot, orphaned, or deleted exe",
        attentionConsumers,
        "Nothing needs attention.",
      ),
    );
  }

  if (highNowConsumers.length > 0) {
    children.push(
      consumersRowsNode(
        "High now",
        "busy or heavy right now",
        highNowConsumers,
        "Nothing high right now.",
      ),
    );
  }

  children.push(
    consumersRowsNode(
      "Largest consumers",
      "grouped by process tree",
      input.consumers,
      "Nothing above the reporting floor.",
    ),
  );
  children.push({ kind: "text", body: ATTRIBUTION_TEXT, tone: "neutral", size: "sm" });

  return { kind: "stack", children };
}

/* ------------------------------------------------------------------ */
/* threads                                                             */
/* ------------------------------------------------------------------ */

export function buildThreadsSpec(threads: readonly Consumer[]): UiNode {
  if (threads.length === 0) {
    return {
      kind: "card",
      title: "No BB thread is holding memory",
      children: [
        {
          kind: "text",
          body: "Processes are matched to threads by their worktree path and argv. Nothing running right now belongs to a thread.",
          tone: "neutral",
          size: "sm",
        },
      ],
    };
  }
  return {
    kind: "stack",
    children: [
      consumersRowsNode("Memory by BB thread", "worktree paths matched to threads", threads, "No thread-owned processes.", true),
      { kind: "text", body: ATTRIBUTION_TEXT, tone: "neutral", size: "sm" },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* activity log                                                        */
/* ------------------------------------------------------------------ */

export function buildActivitySpec(events: readonly GuardEvent[], options?: { nowMs?: number }): UiNode {
  const nowMs = options?.nowMs ?? Date.now();
  if (events.length === 0) {
    return {
      kind: "card",
      title: "The guard has not had to do anything",
      children: [
        {
          kind: "text",
          body: "Every threshold crossing and every automatic action lands here, with the numbers that triggered it.",
          tone: "neutral",
          size: "sm",
        },
      ],
    };
  }
  return {
    kind: "rows",
    title: "Activity",
    hint: `${events.length} events`,
    rows: events.map((event) => {
      const stats =
        `${formatBytes(event.headroomBytes)} headroom · ${formatPercent(event.usedFraction, 1)} used` +
        (event.bytesFreed > 0 ? ` · ${formatBytes(event.bytesFreed)} released` : "");
      return {
        label: event.action.charAt(0).toUpperCase() + event.action.slice(1),
        valueText: formatAgo(event.atMs, nowMs),
        tone: levelTone(event.level),
        sub: `${event.detail} ${stats}`,
      };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* services                                                            */
/* ------------------------------------------------------------------ */

const STATE_META: Record<MonitorState, { label: string; tone: Tone }> = {
  up: { label: "Up", tone: "good" },
  down: { label: "Down", tone: "critical" },
  paused: { label: "Paused", tone: "neutral" },
  pending: { label: "Pending", tone: "neutral" },
};

function formatUptime(percent: number | null): string {
  return percent === null ? "--" : `${percent.toFixed(1)}%`;
}

export interface ServicesSpecInput {
  monitors: readonly MonitorWithUptime[];
  nowMs?: number;
}

export function buildServicesSpec(input: ServicesSpecInput): UiNode {
  const nowMs = input.nowMs ?? Date.now();
  if (input.monitors.length === 0) {
    return {
      kind: "card",
      title: "No service monitors yet",
      children: [
        {
          kind: "text",
          body: "Add your first monitor above. Ronda probes it from this machine on your interval (minimum 30 seconds) and keeps the last 90 days of probe history for the uptime figures.",
          tone: "neutral",
          size: "sm",
        },
      ],
    };
  }

  // Highlight first: down monitors surface before pending, up, then paused;
  // alphabetical within a state so the order is stable between polls.
  const stateRank: Record<string, number> = { down: 0, pending: 1, up: 2, paused: 3 };
  const orderedMonitors = [...input.monitors].sort((a, b) => {
    const rank = (stateRank[a.state] ?? 9) - (stateRank[b.state] ?? 9);
    return rank !== 0 ? rank : a.monitor.name.localeCompare(b.monitor.name);
  });
  const cards: UiNode[] = orderedMonitors.map((view) => {
    const { monitor, state } = view;
    const meta = STATE_META[state];
    const stripSummary = `${monitor.name}: ${state}, 24h uptime ${formatUptime(view.uptime24h)}, last checked ${formatAgo(view.lastCheckedAtMs, nowMs)}`;
    const strip90 = view.strip90 !== undefined && view.strip90.length > 0 ? view.strip90 : null;
    const children: UiNode[] = [
      {
        kind: "row",
        children: [
          {
            kind: "pill",
            text:
              state === "down" && monitor.consecutiveFailures > 0
                ? `${meta.label} · ${monitor.consecutiveFailures} failures`
                : meta.label,
            tone: meta.tone,
          },
          { kind: "text", body: monitor.url, tone: "neutral", size: "sm" },
        ],
      },
      {
        kind: "strip",
        label: "24h",
        values: view.strip60.map((point) => point.ok),
        ariaLabel: stripSummary,
      },
    ];
    if (strip90 !== null) {
      const strip90Summary = `${monitor.name}: last 90 days, ${strip90.filter((point) => point.ok === true).length} ok days, ${strip90.filter((point) => point.ok === false).length} failed days, ${strip90.filter((point) => point.ok === null).length} days without a probe`;
      children.push({
        kind: "strip",
        label: "90d",
        values: strip90.map((point) => point.ok),
        ariaLabel: strip90Summary,
      });
      // Phase 6 calendar heatmap of the same 90d strip, after the strip and
      // before the metrics row. Only when calendarizing yields weeks.
      const weeks = calendarizeStrip90(strip90);
      if (weeks.length > 0) {
        children.push({ kind: "heatmap", label: "90 days", weeks, ariaLabel: strip90Summary });
      }
    }
    children.push(
      {
        kind: "row",
        children: [
          {
            kind: "metric",
            label: "Latency",
            value: view.lastLatencyMs === null ? "--" : `${view.lastLatencyMs} ms`,
            note: formatAgo(view.lastCheckedAtMs, nowMs),
            tone:
              view.lastLatencyMs === null
                ? "neutral"
                : view.lastLatencyMs >= 5000
                  ? "critical"
                  : view.lastLatencyMs >= 1000
                    ? "warn"
                    : "neutral",
          },
          {
            kind: "metric",
            label: "Last status",
            value:
              monitor.lastStatusCode !== null
                ? `${monitor.lastStatusCode}`
                : monitor.lastOk === false
                  ? "error"
                  : "--",
            note:
              monitor.downSinceMs !== null
                ? `down ${formatAgo(monitor.downSinceMs, nowMs)}`
                : view.lastError
                  ? view.lastError.length > 60
                    ? `${view.lastError.slice(0, 59)}…`
                    : view.lastError
                  : undefined,
            tone: monitor.lastOk === false ? "critical" : monitor.lastOk === true ? "good" : "neutral",
          },
          { kind: "metric", label: "Uptime 24h", value: formatUptime(view.uptime24h), tone: "neutral" },
          { kind: "metric", label: "Uptime 7d", value: formatUptime(view.uptime7d), tone: "neutral" },
          { kind: "metric", label: "Interval", value: `${monitor.intervalSec}s`, tone: "neutral" },
          {
            kind: "metric",
            label: "Status",
            value: `${monitor.expectedMin}-${monitor.expectedMax}`,
            tone: "neutral",
          },
        ],
      },
      {
        kind: "row",
        children: [
          {
            kind: "button",
            label: "Edit",
            action: { type: "monitor-edit", monitorId: monitor.id },
            variant: "outline",
            ariaLabel: `Edit ${monitor.name}`,
          },
          {
            kind: "button",
            label: monitor.enabled ? "Pause" : "Resume",
            action: { type: "monitor-toggle", monitorId: monitor.id, enabled: !monitor.enabled },
            variant: "outline",
            ariaLabel: `${monitor.enabled ? "Pause" : "Resume"} ${monitor.name}`,
          },
        ],
      },
    );
    return { kind: "card", title: monitor.name, children };
  });

  // Services diagnostics affordance: when any monitor is down, prepend a
  // summary card with one line per down monitor (name, state, failures and
  // downtime from the existing monitor fields) and one diagnose button per
  // down monitor (topic = monitor name, bounded by the action schema).
  // Per-monitor cards keep their existing Edit/Pause buttons unchanged.
  const downMonitors = orderedMonitors.filter((view) => view.state === "down");
  if (downMonitors.length > 0) {
    const attentionChildren: UiNode[] = downMonitors.map((view) => {
      const parts: string[] = [view.monitor.name, STATE_META[view.state].label];
      if (view.monitor.consecutiveFailures > 0) {
        parts.push(`${view.monitor.consecutiveFailures} failures`);
      }
      if (view.monitor.downSinceMs !== null) {
        parts.push(`down for ${formatDuration(Math.max(0, nowMs - view.monitor.downSinceMs))}`);
      }
      return { kind: "text", body: boundBodyText(parts.join(" · ")), tone: "critical", size: "sm" } as UiNode;
    });
    attentionChildren.push({
      kind: "row",
      children: downMonitors.map((view) => ({
        kind: "button" as const,
        label: "Diagnose",
        action: { type: "diagnose" as const, topic: shortDiagnoseTopic(view.monitor.name) },
        variant: "outline" as const,
        ariaLabel: `Diagnose ${view.monitor.name}`,
      })),
    });
    cards.unshift({ kind: "card", title: "Needs attention", children: attentionChildren });
  }

  return { kind: "stack", children: cards };
}

/* ------------------------------------------------------------------ */
/* machine choice and stale-data error callout (client shell)          */
/* ------------------------------------------------------------------ */

function boundChoiceText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Machine switcher as a spec `choice` node: the panel shell (app.tsx)
 * renders it in the machine bar and routes the emitted
 * `{type:"choice", id:"machine", value}` action back to its existing
 * selected-machine setter. Unreachable machines keep the handwritten
 * select's " (unreachable)" suffix. Options are capped at the schema
 * bound of 50 with the selected machine always preserved, values are
 * deduplicated, and every string is truncated to its schema bound so
 * the output always parses.
 */
export function buildMachineChoiceSpec(input: {
  machines: readonly MachineRef[];
  selectedId: string;
}): UiNode {
  const { machines } = input;
  const wanted =
    input.selectedId !== ""
      ? input.selectedId
      : machines[0] !== undefined && machines[0].id !== ""
        ? machines[0].id
        : "local";
  const selectedId = boundChoiceText(wanted, 128);
  const optionFor = (machine: MachineRef): { value: string; label: string } => {
    const value = boundChoiceText(machine.id !== "" ? machine.id : selectedId, 128);
    const baseName = machine.name !== "" ? machine.name : value;
    return {
      value,
      label: boundChoiceText(
        machine.reachable === false ? `${baseName} (unreachable)` : baseName,
        200,
      ),
    };
  };
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const machine of machines.slice(0, 50)) {
    const option = optionFor(machine);
    if (seen.has(option.value)) continue;
    seen.add(option.value);
    options.push(option);
  }
  if (!options.some((option) => option.value === selectedId)) {
    const selectedMachine = machines.find(
      (machine) => boundChoiceText(machine.id, 128) === selectedId,
    );
    const extra =
      selectedMachine !== undefined
        ? optionFor(selectedMachine)
        : { value: selectedId, label: boundChoiceText(selectedId, 200) };
    if (options.length < 50) {
      options.push(extra);
    } else {
      options[options.length - 1] = extra;
    }
  }
  return { kind: "choice", label: "Machine", options, value: selectedId, actionId: "machine" };
}

/**
 * Stale-data error as a spec `callout` node, so a failed refresh renders
 * above the last good page content instead of replacing it. Both
 * contexts deliberately render the same callout in this slice: the
 * panel already says what could not be read in the body, and the
 * parameter keeps call sites explicit about which refresh failed.
 * The body is truncated to 300 chars (with an ellipsis marker) to stay
 * inside the callout schema bound.
 */
export function buildErrorCalloutSpec(error: string, context: "overview" | "spec"): UiNode {
  void context;
  const body = error.length > 300 ? `${error.slice(0, 299)}…` : error;
  return {
    kind: "callout",
    tone: "critical",
    title: "Could not refresh",
    body,
    dismissActionId: "dismiss-error",
  };
}

/** Relief plan totals as a spec card (display only; candidate selection and
 *  the Free/Dry-run actions stay handwritten in ReliefPanel). */
export function buildReliefSummarySpec(plan: Plan): UiNode {
  return {
    kind: "card",
    title: "Plan summary",
    children: [
      {
        kind: "row",
        children: [
          { kind: "metric", label: "Safe to free", value: formatBytes(plan.safeBytes), tone: "good" },
          { kind: "metric", label: "Disruptive", value: formatBytes(plan.disruptiveBytes), tone: "warn" },
        ],
      },
    ],
  };
}

/** Relief outcome as a spec card. Pure display: no action nodes, no RPC. */
export function buildReliefResultSpec(result: ReliefResult, fromPreviousPlan: boolean): UiNode {
  const verb = result.dryRun ? "would be released" : "released";
  return {
    kind: "card",
    title: result.dryRun ? "Dry run result" : "Applied result",
    children: [
      {
        kind: "text",
        body: `${result.succeeded} succeeded, ${result.failed} failed, ${formatBytes(result.bytesFreed)} ${verb}${fromPreviousPlan ? " (previous plan)" : ""}.`,
        size: "sm",
      },
      {
        kind: "rows",
        rows: result.items.map((item) => ({
          label: item.label,
          valueText: item.ok ? "ok" : "failed",
          sub: item.detail,
          tone: item.ok ? ("good" as const) : ("warn" as const),
        })),
      },
    ],
  };
}
