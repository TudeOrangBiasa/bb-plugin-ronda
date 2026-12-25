// Generic renderer for Ronda UI specs (lib/ui-spec.ts).
//
// Interprets a server-built node tree with shadcn primitives (Card, Button)
// plus the chart/sparkline rendering extracted from the old HistoryChart and
// Dashboard components. The renderer never calls RPC itself: buttons only
// invoke `onAction` with the whitelisted action from the spec, and the host
// panel (app.tsx / services-panel.tsx) decides what that means. Every spec
// string renders as React text, never as HTML.
//
// Guards: the tree is walked with the depth/node budgets from lib/ui-spec
// (`validateSpecDepth`, `countNodes`, `SPEC_MAX_NODES`). An over-budget or
// unknown node renders a muted placeholder instead of crashing the panel.
import { useId, useMemo, useState, type PointerEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatBytes, formatPercent } from "@/lib/format";
import { toneBorder, toneFill, toneText, toneTrack, type Tone } from "@/lib/ui";
import { StatTile } from "@/components/meter";
import {
  SPEC_MAX_DEPTH,
  SPEC_MAX_NODES,
  countNodes,
  validateSpecDepth,
  type UiAction,
  type UiNode,
} from "@/lib/ui-spec";

export interface GenuiRendererProps {
  spec: UiNode;
  onAction: (action: UiAction) => void;
  /** Render cards/rows sections without their own page padding (host provides it). */
  bare?: boolean;
  /** Optional per-action disable predicate (e.g. a monitor write is in flight). */
  disabledForAction?: (action: UiAction) => boolean;
}

function toneOf(tone: Tone | undefined): Tone {
  return tone ?? "neutral";
}

/**
 * Defensive tooltip read: older spec builds may not carry the field, so it
 * is read through a narrow structural cast and treated as absent when it is
 * not a non-empty string. Rendering is identical when tooltip is absent.
 */
function tooltipOf(node: unknown): string | undefined {
  const tooltip = (node as { tooltip?: string }).tooltip;
  return typeof tooltip === "string" && tooltip !== "" ? tooltip : undefined;
}

function RondaTooltip({ content, children }: { content: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{content}</TooltipContent>
    </Tooltip>
  );
}

function pointerIndexOf(event: PointerEvent<SVGSVGElement>, count: number): number | null {
  if (count < 2) return null;
  const rect = event.currentTarget.getBoundingClientRect();
  if (rect.width <= 0) return null;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  return Math.round(ratio * (count - 1));
}

function formatSeriesValue(value: number | null, unit: string | undefined): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (unit === "bytes") return formatBytes(value);
  return Number.isInteger(value) ? `${value}` : value.toFixed(1);
}

const SERIES_TONES: Tone[] = ["info", "good", "warn", "critical", "neutral"];
const CHART_WIDTH = 600;
const CHART_HEIGHT = 96;
const SPARK_WIDTH = 600;
const SPARK_HEIGHT = 64;

interface RenderCounter {
  count: number;
}

function segmentsOf(values: readonly (number | null)[]): Array<Array<[number, number]>> {
  // Bridge short null runs (<= 2 missing samples) by linear interpolation
  // instead of breaking the line into islands. Longer gaps still break:
  // a missing stretch of history should stay visibly missing. This is what
  // made the 1h range look shattered - sparse busy/temp fields are null
  // for scattered single samples at short ranges.
  const filled: Array<number | null> = [...values];
  let i = 0;
  while (i < filled.length) {
    if (filled[i] !== null) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < filled.length && filled[j] === null) j += 1;
    const prev = i > 0 ? filled[i - 1] : null;
    const next = j < filled.length ? filled[j] : null;
    if (prev !== null && next !== null && j - i <= 2) {
      for (let k = i; k < j; k += 1) {
        filled[k] = prev + ((next - prev) * (k - i + 1)) / (j - i + 1);
      }
    }
    i = j;
  }
  const segments: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  filled.forEach((value, index) => {
    if (value === null) {
      if (current.length > 0) segments.push(current);
      current = [];
      return;
    }
    current.push([index, value]);
  });
  if (current.length > 0) segments.push(current);
  return segments;
}

function Placeholder() {
  return <p className="text-xs text-muted-foreground">Unsupported or oversized block.</p>;
}

/* ---------------- chart / sparkline painting ---------------- */

/**
 * Catmull-Rom to cubic Bezier conversion for one polyline segment.
 * Endpoints are duplicated (prev of the first point is itself, next of
 * the last point is itself), so the curve passes through every point.
 */
function smoothPathD(points: ReadonlyArray<readonly [number, number]>): string {
  if (points.length < 2) return "";
  let d = `M ${points[0][0]},${points[0][1]}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const prev = i > 0 ? points[i - 1] : p0;
    const next = i + 2 < points.length ? points[i + 2] : p1;
    const c1x = p0[0] + (p1[0] - prev[0]) / 6;
    const c1y = p0[1] + (p1[1] - prev[1]) / 6;
    const c2x = p1[0] - (next[0] - p0[0]) / 6;
    const c2y = p1[1] - (next[1] - p0[1]) / 6;
    d += ` C ${c1x},${c1y} ${c2x},${c2y} ${p1[0]},${p1[1]}`;
  }
  return d;
}

function toneStrokeClass(tone: Tone): string {
  return tone === "neutral" ? "text-muted-foreground" : toneText[tone];
}

function AreaLines({
  values,
  tone,
  width,
  height,
  min,
  max,
  filled,
  smooth = false,
  gradient = false,
}: {
  values: readonly (number | null)[];
  tone: Tone;
  width: number;
  height: number;
  min: number;
  max: number;
  filled: boolean;
  smooth?: boolean;
  gradient?: boolean;
}) {
  // Memoized on the geometry inputs: a re-render with the same values
  // array (host state change, no new poll) reuses the scaled segments and
  // path strings instead of recomputing smoothing and joins. Keyed by
  // values identity plus the domain/size inputs that change the output.
  const segments = useMemo(
    () => {
      const all = values.filter((value): value is number => value !== null);
      const lo = Math.min(min, all.length > 0 ? Math.min(...all) : min);
      const top = Math.max(max, all.length > 0 ? Math.max(...all) : max);
      const span = Math.max(1e-9, top - lo);
      const xOf = (index: number): number => (values.length < 2 ? 0 : (index / (values.length - 1)) * width);
      const yOf = (value: number): number => height - ((value - lo) / span) * (height - 4) - 2;
      return segmentsOf(values).map((segment) =>
        segment.map(([index, value]): [number, number] => [xOf(index), yOf(value)]),
      );
    },
    [values, width, height, min, max],
  );
  // One path/points string per segment, shared by the fill and the stroke
  // below. Previously a smooth filled series ran smoothPathD twice (fill
  // and stroke) and a non-smooth one joined the same points twice.
  const geometry = useMemo(
    () =>
      segments.map((segment) => ({
        line: smooth ? smoothPathD(segment) : "",
        points: smooth ? "" : segment.map(([x, y]) => `${x},${y}`).join(" "),
      })),
    [segments, smooth],
  );
  const strokeClass = toneStrokeClass(tone);
  // Phase 5 gradient fill: one linearGradient per AreaLines instance,
  // id from useId with colons stripped (React emits colons in the id,
  // which are legal HTML but awkward in url(#...) references).
  const useGradient = gradient && filled;
  const rawGradientId = useId();
  const gradientId = useGradient ? `ronda-grad-${rawGradientId.replace(/[^a-zA-Z0-9_-]/g, "")}` : null;
  const fillProps = useGradient
    ? { fill: `url(#${gradientId})`, className: strokeClass }
    : { fill: "currentColor", className: cn(strokeClass, "opacity-15") };
  return (
    <>
      {useGradient ? (
        <defs>
          <linearGradient id={gradientId ?? undefined} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity={0.35} className={strokeClass} />
            <stop offset="100%" stopColor="currentColor" stopOpacity={0.02} className={strokeClass} />
          </linearGradient>
        </defs>
      ) : null}
      {segments.map((segment, segmentIndex) => {
        const geo = geometry[segmentIndex];
        return segment.length > 1 ? (
          <g key={segmentIndex}>
            {filled ? (
              smooth ? (
                <path
                  d={`${geo.line} L ${segment[segment.length - 1][0]},${height} L ${segment[0][0]},${height} Z`}
                  {...fillProps}
                />
              ) : (
                <polygon
                  points={`${segment[0][0]},${height} ${geo.points} ${segment[segment.length - 1][0]},${height}`}
                  {...fillProps}
                />
              )
            ) : null}
            {smooth ? (
              <path
                d={geo.line}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
                className={strokeClass}
              />
            ) : (
              <polyline
                points={geo.points}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
                className={strokeClass}
              />
            )}
          </g>
        ) : (
          <circle key={segmentIndex} cx={segment[0][0]} cy={segment[0][1]} r={2} fill="currentColor" className={strokeClass} />
        );
      })}
    </>
  );
}

type ChartNode = Extract<UiNode, { kind: "chart" }>;

function ChartView({ node }: { node: ChartNode }) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const first = node.series[0];
  const ariaLabel = `${first?.name ?? "Chart"}${node.unit !== undefined ? ` (${node.unit})` : ""}: ${node.labels[0] ?? ""} to ${node.labels[node.labels.length - 1] ?? ""}`;
  if (node.chartKind === "pie" || node.chartKind === "donut") {
    const entry = node.series[0];
    const values = node.labels.map((_, index) => entry?.values[index] ?? null);
    const total = values.reduce<number>((sum, value) => sum + (value !== null && value > 0 ? value : 0), 0);
    if (entry === undefined || total <= 0) {
      return <div className="flex h-16 items-center justify-center text-xs text-muted-foreground">collecting</div>;
    }
    const totalSafe: number = total;
    const cx = 60;
    const cy = 60;
    const r = 54;
    const ir = node.chartKind === "donut" ? 32 : 0;
    const pt = (angle: number, radius: number): [number, number] => [
      cx + radius * Math.cos(angle),
      cy + radius * Math.sin(angle),
    ];
    let angle = -Math.PI / 2;
    const slices = values.map((value, index) => {
      const v = value !== null && value > 0 ? value : 0;
      const a0 = angle;
      const a1 = angle + (v / totalSafe) * Math.PI * 2;
      angle = a1;
      if (v <= 0) return null;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const [ox0, oy0] = pt(a0, r);
      const [ox1, oy1] = pt(a1, r);
      const tone = SERIES_TONES[index % SERIES_TONES.length];
      let d: string;
      if (ir === 0) {
        d = `M ${cx},${cy} L ${ox0},${oy0} A ${r},${r} 0 ${large} 1 ${ox1},${oy1} Z`;
      } else {
        const [ix0, iy0] = pt(a0, ir);
        const [ix1, iy1] = pt(a1, ir);
        d = `M ${ox0},${oy0} A ${r},${r} 0 ${large} 1 ${ox1},${oy1} L ${ix1},${iy1} A ${ir},${ir} 0 ${large} 0 ${ix0},${iy0} Z`;
      }
      return (
        <path
          key={`${node.labels[index]}-${index}`}
          d={d}
          fill="currentColor"
          className={cn(tone === "neutral" ? "text-muted-foreground" : toneText[tone], "opacity-80")}
        >
          <title>
            {node.labels[index]}: {node.unit === "bytes" ? formatBytes(v) : v} ({((v / totalSafe) * 100).toFixed(1)}%)
          </title>
        </path>
      );
    });
    const totalLabel = node.unit === "bytes" ? formatBytes(totalSafe) : `${totalSafe}`;
    return (
      <div>
        <svg viewBox="0 0 120 120" className="mx-auto h-44 w-full" role="img" aria-label={ariaLabel}>
          {slices}
          {node.chartKind === "donut" ? (
            <text x={cx} y={cy + 4} textAnchor="middle" fontSize={11} fill="currentColor" className="font-semibold text-foreground">
              {totalLabel}
            </text>
          ) : null}
        </svg>
        <div className="mt-1 flex flex-wrap justify-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
          {values.map((value, index) =>
            value !== null && value > 0 ? (
              <span key={`legend-${index}`} className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn(
                    "size-2 rounded-[2px]",
                    toneFill[SERIES_TONES[index % SERIES_TONES.length]],
                  )}
                />
                {node.labels[index]} {node.unit === "bytes" ? formatBytes(value) : value} ({((value / totalSafe) * 100).toFixed(0)}%)
              </span>
            ) : null,
          )}
        </div>
      </div>
    );
  }
  if (node.chartKind === "bar") {
    // Horizontal proportional ranking bars: labels and exact values stay
    // legible without relying on floating tooltips or cramped vertical columns.
    const all = node.series.flatMap((entry) => entry.values).filter((value): value is number => value !== null);
    const max = Math.max(...all, 1);
    const total = all.reduce((sum, value) => sum + (value > 0 ? value : 0), 0);
    return (
      <div
        className="flex flex-col gap-1"
        role="img"
        aria-label={ariaLabel}
        onPointerLeave={() => setHoverIndex(null)}
      >
        {node.labels.map((label, index) => {
          const isDimmed = hoverIndex !== null && hoverIndex !== index;
          const primaryValue = node.series[0]?.values[index] ?? null;
          const valueText =
            node.series.length === 1
              ? formatSeriesValue(primaryValue, node.unit)
              : node.series
                  .map((entry) => `${entry.name} ${formatSeriesValue(entry.values[index] ?? null, node.unit)}`)
                  .join(" · ");
          const shareText =
            node.series.length === 1 && total > 0 && primaryValue !== null && primaryValue > 0
              ? ` · ${((primaryValue / total) * 100).toFixed(0)}%`
              : "";
          return (
            <div
              key={`${label}-${index}`}
              className={cn(
                "rounded-md px-1.5 py-1 transition-[opacity,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-muted/50",
                isDimmed && "opacity-55",
              )}
              onPointerEnter={() => setHoverIndex(index)}
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {label}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {valueText}
                  {shareText}
                </span>
              </div>
              <div className="mt-1 flex flex-col gap-1">
                {node.series.map((entry, seriesIndex) => {
                  const value = entry.values[index];
                  const pct = value !== null && value > 0 ? Math.max(1.5, (value / max) * 100) : 0;
                  const tone = node.tone ?? SERIES_TONES[seriesIndex % SERIES_TONES.length];
                  return (
                    <div key={entry.name} className="h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/15">
                      <div
                        className={cn("h-full rounded-full transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]", toneFill[tone])}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  // Axis labels and threshold legends render as HTML around the SVG, not
  // as SVG <text>: with preserveAspectRatio="none" the viewBox is stretched
  // to panel width, which distorted SVG text horizontally into overlap.
  // HTML text keeps natural proportions at any panel width.
  const showAxisLabels = node.axisLabels === true && node.labels.length > 0;
  const axisIndices: number[] = [];
  if (showAxisLabels) {
    const count = node.labels.length;
    const wanted = count <= 5 ? node.labels.map((_, index) => index) : Array.from({ length: 5 }, (_, i) => Math.round((i * (count - 1)) / 4));
    for (const index of wanted) {
      if (!axisIndices.includes(index)) axisIndices.push(index);
    }
  }
  // Phase 5 thresholds: dashed lines at the scaled y of each threshold
  // value, skipped when outside the plot domain. Area/line only: this
  // branch never runs for bars (gradient/thresholds intentionally do
  // not apply to bar charts, whose per-bar opacity fills stay as-is).
  const allValues = node.series.flatMap((entry) => entry.values).filter((value): value is number => value !== null);
  const domainLo = allValues.length > 0 ? Math.min(0, ...allValues) : 0;
  const domainHi = allValues.length > 0 ? Math.max(...allValues, 1) : 1;
  const domainSpan = Math.max(1e-9, domainHi - domainLo);
  const thresholdY = (value: number): number =>
    Math.min(CHART_HEIGHT, Math.max(0, CHART_HEIGHT - ((value - domainLo) / domainSpan) * (CHART_HEIGHT - 4) - 2));
  const visibleThresholds = (node.thresholds ?? []).filter(
    (threshold) => Number.isFinite(threshold.value) && threshold.value >= domainLo && threshold.value <= domainHi,
  );
  const pointCount = Math.max(node.labels.length, ...node.series.map((entry) => entry.values.length), 0);
  const activeIndex = hoverIndex !== null && hoverIndex < pointCount ? hoverIndex : null;
  const activeX =
    activeIndex !== null && pointCount > 1 ? (activeIndex / (pointCount - 1)) * CHART_WIDTH : null;
  return (
    <div>
      <div className="mb-1 flex min-h-[18px] flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px]">
        {activeIndex !== null ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 tabular-nums">
            <span className="font-medium text-foreground">{node.labels[activeIndex] ?? `#${activeIndex + 1}`}</span>
            {node.series.map((entry, seriesIndex) => {
              const tone = node.tone ?? SERIES_TONES[seriesIndex % SERIES_TONES.length];
              return (
                <span key={`readout-${entry.name}`} className={cn("inline-flex items-center gap-1 font-medium", toneStrokeClass(tone))}>
                  <span aria-hidden className={cn("size-1.5 rounded-full", toneFill[tone])} />
                  {entry.name} {formatSeriesValue(entry.values[activeIndex] ?? null, node.unit)}
                </span>
              );
            })}
          </div>
        ) : visibleThresholds.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {visibleThresholds.map((threshold, thresholdIndex) => (
              <span
                key={`legend-${thresholdIndex}`}
                className={cn("inline-flex items-center gap-1.5 font-medium", toneStrokeClass(threshold.tone ?? "warn"))}
              >
                <span aria-hidden className="inline-block h-0 w-4 border-t border-dashed" style={{ borderColor: "currentColor" }} />
                {threshold.label !== undefined && threshold.label !== "" ? `${threshold.label} ` : ""}
                {node.unit === "bytes" ? formatBytes(threshold.value) : threshold.value}
              </span>
            ))}
          </div>
        ) : (
          <span />
        )}
      </div>
      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        preserveAspectRatio="none"
        className={cn(showAxisLabels ? "h-44 w-full" : "h-36 w-full", pointCount > 1 && "cursor-crosshair")}
        role="img"
        aria-label={ariaLabel}
        onPointerMove={(event) => setHoverIndex(pointerIndexOf(event, pointCount))}
        onPointerLeave={() => setHoverIndex(null)}
      >
        {node.series.map((entry, seriesIndex) => (
          <AreaLines
            key={entry.name}
            values={entry.values}
            tone={node.tone ?? SERIES_TONES[seriesIndex % SERIES_TONES.length]}
            width={CHART_WIDTH}
            height={CHART_HEIGHT}
            min={0}
            max={Math.max(...entry.values.filter((value): value is number => value !== null), 1)}
            filled={node.chartKind === "area"}
            smooth={node.smooth === true}
            gradient={node.gradient === true}
          />
        ))}
        {visibleThresholds.map((threshold, thresholdIndex) => {
          const y = thresholdY(threshold.value);
          const strokeClass = toneStrokeClass(threshold.tone ?? "warn");
          return (
            <line
              key={`threshold-${thresholdIndex}`}
              x1={0}
              x2={CHART_WIDTH}
              y1={y}
              y2={y}
              stroke="currentColor"
              strokeWidth={1}
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
              className={strokeClass}
            />
          );
        })}
        {activeIndex !== null && activeX !== null ? (
          <g pointerEvents="none">
            <line
              x1={activeX}
              x2={activeX}
              y1={0}
              y2={CHART_HEIGHT}
              stroke="currentColor"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
              className="text-foreground/35"
            />
            {node.series.map((entry, seriesIndex) => {
              const v = entry.values[activeIndex];
              if (v === null || v === undefined || !Number.isFinite(v)) return null;
              const entryMax = Math.max(...entry.values.filter((val): val is number => val !== null), 1);
              const entrySpan = Math.max(1e-9, entryMax);
              const y = CHART_HEIGHT - (v / entrySpan) * (CHART_HEIGHT - 4) - 2;
              const tone = node.tone ?? SERIES_TONES[seriesIndex % SERIES_TONES.length];
              return (
                <ellipse
                  key={`dot-${entry.name}`}
                  cx={activeX}
                  cy={y}
                  rx={4}
                  ry={2.5}
                  fill="currentColor"
                  className={toneStrokeClass(tone)}
                />
              );
            })}
          </g>
        ) : null}
      </svg>
      {showAxisLabels && axisIndices.length > 0 ? (
        <div className="mt-1 flex text-[11px] tabular-nums text-muted-foreground" aria-hidden>
          {axisIndices.map((index, position) => (
            <span
              key={`axis-${index}`}
              className={cn(
                "min-w-0 flex-1 truncate",
                position === 0 ? "text-left" : position === axisIndices.length - 1 ? "text-right" : "text-center",
              )}
            >
              {node.labels[index]}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

type SparklineNode = Extract<UiNode, { kind: "sparkline" }>;

function SparklineView({ node }: { node: SparklineNode }) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const tone = toneOf(node.tone);
  const tooltip = tooltipOf(node);
  const numeric = node.values.filter((value): value is number => value !== null);
  const lo = node.min ?? (numeric.length > 0 ? Math.min(...numeric) : 0);
  const hi = node.max ?? (numeric.length > 0 ? Math.max(...numeric) : 1);
  const latest = node.latest ?? "--";
  const hoveredValue = hoverIndex !== null ? (node.values[hoverIndex] ?? null) : null;
  const activeValueText =
    hoverIndex !== null && hoveredValue !== null && Number.isFinite(hoveredValue)
      ? hoveredValue.toFixed(1)
      : latest;
  const activeX =
    hoverIndex !== null && node.values.length > 1
      ? (hoverIndex / (node.values.length - 1)) * SPARK_WIDTH
      : null;
  const span = Math.max(1e-9, hi - lo);
  const activeY =
    hoveredValue !== null && Number.isFinite(hoveredValue)
      ? SPARK_HEIGHT - ((hoveredValue - lo) / span) * (SPARK_HEIGHT - 4) - 2
      : null;
  const body = (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{node.label}</span>
        <span className={cn("text-xs font-semibold tabular-nums transition-colors duration-100", hoverIndex !== null ? "text-foreground" : toneText[tone])}>
          {activeValueText}
        </span>
      </div>
      {node.values.length < 2 ? (
        <div className="mt-1 flex h-20 flex-col items-center justify-center gap-1 rounded-md border border-dashed border-border/60 bg-muted/20 text-[11px] text-muted-foreground">
          <span className="h-1 w-10 rounded-full bg-muted-foreground/25" />
          <span>Collecting samples</span>
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
          preserveAspectRatio="none"
          className="mt-1 h-20 w-full cursor-crosshair"
          role="img"
          aria-label={tooltip !== undefined ? `${node.label}: ${latest} · ${tooltip}` : `${node.label}: ${latest}`}
          onPointerMove={(event) => setHoverIndex(pointerIndexOf(event, node.values.length))}
          onPointerLeave={() => setHoverIndex(null)}
        >
          <AreaLines
            values={node.values}
            tone={tone}
            width={SPARK_WIDTH}
            height={SPARK_HEIGHT}
            min={lo}
            max={hi}
            filled={node.filled !== false}
            smooth={node.smooth === true}
            gradient={node.gradient === true}
          />
          {activeX !== null ? (
            <g pointerEvents="none">
              <line
                x1={activeX}
                x2={activeX}
                y1={0}
                y2={SPARK_HEIGHT}
                stroke="currentColor"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                className="text-foreground/35"
              />
              {activeY !== null ? (
                <ellipse cx={activeX} cy={activeY} rx={4.5} ry={2.5} fill="currentColor" className={toneStrokeClass(tone)} />
              ) : null}
            </g>
          ) : null}
        </svg>
      )}
    </div>
  );
  return tooltip !== undefined ? <RondaTooltip content={tooltip}>{body}</RondaTooltip> : body;
}

type HeatmapNode = Extract<UiNode, { kind: "heatmap" }>;

const HEATMAP_WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

function heatmapCellClass(cell: 0 | 1 | 2 | null): string {
  if (cell === 1) return toneFill.good;
  if (cell === 2) return toneFill.critical;
  return toneTrack.neutral;
}

function HeatmapView({ node }: { node: HeatmapNode }) {
  let okDays = 0;
  let failedDays = 0;
  let noDataDays = 0;
  for (const week of node.weeks) {
    for (const cell of week) {
      if (cell === 1) okDays += 1;
      else if (cell === 2) failedDays += 1;
      else noDataDays += 1;
    }
  }
  const ariaLabel = node.ariaLabel ?? `${node.label}: ${okDays} ok days, ${failedDays} failed days, ${noDataDays} no-data days`;
  const legend: Array<{ text: string; cell: 0 | 1 | 2 | null }> = [
    { text: "No data", cell: null },
    { text: "Ok", cell: 1 },
    { text: "Failed", cell: 2 },
  ];
  return (
    <div className="min-w-0">
      <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{node.label}</span>
      <div
        className="mt-1 grid grid-flow-col gap-0.5"
        role="img"
        aria-label={ariaLabel}
        style={{
          gridTemplateColumns: `repeat(${Math.max(1, node.weeks.length)}, minmax(0, 1fr))`,
          gridTemplateRows: "repeat(7, minmax(0, 1fr))",
        }}
      >
        {node.weeks.map((week, weekIndex) =>
          week.map((cell, dayIndex) => (
            <RondaTooltip
              key={`${weekIndex}-${dayIndex}`}
              content={`${HEATMAP_WEEKDAYS[dayIndex]} wk ${weekIndex + 1}: ${cell === 1 ? "ok" : cell === 2 ? "failed" : "no data"}`}
            >
              <div
                className={cn(
                  "aspect-square w-full rounded-[2px] transition-opacity duration-100 hover:opacity-80",
                  heatmapCellClass(cell),
                )}
              />
            </RondaTooltip>
          )),
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
        {legend.map((item) => (
          <span key={item.text} className="inline-flex items-center gap-1.5">
            <span aria-hidden className={cn("size-2 rounded-[2px]", heatmapCellClass(item.cell))} />
            {item.text}
          </span>
        ))}
      </div>
    </div>
  );
}

type ChoiceNode = Extract<UiNode, { kind: "choice" }>;

function ChoiceView({
  node,
  onAction,
  disabled,
}: {
  node: ChoiceNode;
  onAction: (action: UiAction) => void;
  disabled: boolean;
}) {
  const rawId = useId();
  const selectId = `ronda-choice-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const hasLabel = node.label !== undefined && node.label !== "";
  return (
    <div className="flex min-w-0 max-w-full items-center gap-2">
      {hasLabel ? (
        <label htmlFor={selectId} className="shrink-0 text-xs font-medium text-muted-foreground">
          {node.label}
        </label>
      ) : null}
      <select
        id={selectId}
        aria-label={hasLabel ? undefined : node.actionId}
        value={node.value}
        disabled={disabled}
        onChange={(event) =>
          onAction({ type: "choice", id: node.actionId, value: event.target.value })
        }
        className="h-8 w-full min-w-0 max-w-56 rounded-md border border-input bg-transparent px-2 text-sm"
      >
        {node.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/* ---------------- node rendering ---------------- */

const GROW_KINDS = new Set(["sparkline", "metric", "stack", "text", "gauge", "segmented", "chart", "rows", "strip", "card", "heatmap", "choice"]);

interface RenderContext {
  onAction: (action: UiAction) => void;
  bare: boolean;
  disabledForAction?: (action: UiAction) => boolean;
  counter: RenderCounter;
}

/**
 * Stable sibling key from the node's content path: parent path, index, kind
 * and a cheap identity hint (title/label). The index suffix keeps keys
 * unique when siblings share a hint; the hint makes a reordered sibling
 * (services cards sort by monitor state in the builder) reconcile by
 * content instead of by position alone. Plain index keys were the fallback
 * before; the parent path alone would not change sibling reconciliation,
 * since siblings share the prefix either way.
 */
function childKey(parentPath: string, child: UiNode, index: number): string {
  let hint = "";
  if (child.kind === "card" || child.kind === "rows") hint = child.title ?? "";
  else if (
    child.kind === "metric" ||
    child.kind === "sparkline" ||
    child.kind === "gauge" ||
    child.kind === "heatmap" ||
    child.kind === "strip" ||
    child.kind === "button"
  ) {
    hint = child.label;
  } else if (child.kind === "chart") hint = child.series[0]?.name ?? "";
  else if (child.kind === "choice") hint = child.label ?? child.actionId;
  else if (child.kind === "callout") hint = child.title ?? child.body.slice(0, 24);
  else if (child.kind === "text") hint = child.body.slice(0, 24);
  return `${parentPath}/${index}:${child.kind}:${hint}`;
}

function renderNode(
  node: UiNode,
  depth: number,
  ctx: RenderContext,
  parentKind?: UiNode["kind"],
  path = "",
): ReactNode {
  ctx.counter.count += 1;
  if (ctx.counter.count > SPEC_MAX_NODES || depth > SPEC_MAX_DEPTH) return <Placeholder key="budget" />;

  switch (node.kind) {
    case "card": {
      const inner = (
        <Card className="w-full p-4">
          {node.title !== undefined ? <h2 className="mb-3 text-sm font-medium">{node.title}</h2> : null}
          <div className="flex flex-col gap-3">
            {node.children.map((child, index) => (
              <div key={childKey(path, child, index)} className="min-w-0">
                {renderNode(child, depth + 1, ctx, "card", `${path}/${index}`)}
              </div>
            ))}
          </div>
        </Card>
      );
      // Page inset is owned by the root container (stack/row), never by the
      // card: a card inside a row or stack that also adds px-4/pt-3 per card
      // doubles the inter-card gap (16px + row gap + 16px) and shrinks the
      // card inside its flex item. Only a root card insets itself.
      return ctx.bare || parentKind !== undefined ? (
        inner
      ) : (
        <div className="px-4 pt-3 md:px-5">{inner}</div>
      );
    }
    case "row": {
      // Card rows (paired sparkline cards): width-driven basis instead of a
      // viewport breakpoint. A 260px basis wraps to one card per row on
      // phone widths and two per row on desktop panels; items-start stops
      // shorter cards stretching to their sibling's height with dead space.
      const allCards = node.children.length > 0 && node.children.every((child) => child.kind === "card");
      const flex = (
        <div
          className={cn("flex flex-wrap gap-2", allCards ? "items-start" : "items-center")}
          role={node.children.some((c) => c.kind === "button") ? "group" : undefined}
        >
          {node.children.map((child, index) => (
            <div
              key={childKey(path, child, index)}
              className={
                child.kind === "card"
                  ? "min-w-0 flex-1 basis-[260px]"
                  : GROW_KINDS.has(child.kind)
                    ? "min-w-0 flex-1 basis-32 sm:basis-40"
                    : "shrink-0"
              }
            >
              {renderNode(child, depth + 1, ctx, "row", `${path}/${index}`)}
            </div>
          ))}
        </div>
      );
      // A root row owns the page inset; a row inside a stack or card inherits
      // the container inset. Card children never add their own (see card).
      return !ctx.bare && parentKind === undefined ? <div className="px-4 pt-3 md:px-5">{flex}</div> : flex;
    }
    case "stack": {
      // One vertical rhythm for stacked card surfaces (gap-3); compact
      // stacks (sparkline + note) keep the tight gap-1.5. A root stack in
      // non-bare mode owns the page inset (px-4/pt-3) and children no longer
      // add wrapper padding on top of the gap; bare stacks leave the inset
      // to the host (services panel), per the bare contract.
      const hasCardSurface = node.children.some((child) => child.kind === "card" || child.kind === "rows");
      const pagePadded = !ctx.bare && parentKind === undefined;
      return (
        <div
          className={cn(
            "flex flex-col",
            hasCardSurface ? "gap-3" : parentKind === undefined ? undefined : "gap-1.5",
            pagePadded ? "px-4 pt-3 md:px-5" : undefined,
          )}
        >
          {node.children.map((child, index) => (
            <div key={childKey(path, child, index)} className="min-w-0">
              {renderNode(child, depth + 1, ctx, "stack", `${path}/${index}`)}
            </div>
          ))}
        </div>
      );
    }
    case "metric": {
      const tooltip = tooltipOf(node);
      const tile = (
        <StatTile label={node.label} value={node.value} hint={node.note} tone={toneOf(node.tone)} />
      );
      // StatTile has no title/aria surface of its own, so the tooltip rides
      // on a wrapper that only exists when the tooltip is present; absent
      // tooltip renders the tile exactly as before.
      return tooltip !== undefined ? (
        <RondaTooltip content={tooltip}>
          <div className="min-w-0 cursor-default" aria-label={`${node.label}: ${node.value} · ${tooltip}`}>
            {tile}
          </div>
        </RondaTooltip>
      ) : (
        tile
      );
    }
    case "pill": {
      const tone = toneOf(node.tone);
      return (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium",
            toneBorder[tone],
            toneText[tone],
          )}
        >
          {node.text}
        </span>
      );
    }
    case "text": {
      const tone = toneOf(node.tone);
      return (
        <p
          className={cn(
            // Only a root text insets itself; inside a stack/card/row the
            // container owns the horizontal inset (a root stack now pads
            // itself, so text in it must not pad a second time).
            parentKind === undefined ? "px-4 md:px-5" : undefined,
            node.size === "base" ? "text-sm" : "text-xs",
            toneText[tone],
          )}
        >
          {node.body}
        </p>
      );
    }
    case "divider":
      return <hr className="border-border" />;
    case "chart":
      return <ChartView node={node} />;
    case "sparkline":
      return <SparklineView node={node} />;
    case "gauge": {
      const percent = Math.min(100, Math.max(0, node.valuePercent));
      return (
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{node.label}</span>
            <span className="text-xs font-semibold tabular-nums">{formatPercent(percent / 100, 1)}</span>
          </div>
          <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-muted-foreground/10">
            <div className={cn("h-full rounded-full", toneFill.info)} style={{ width: `${percent}%` }} />
          </div>
          {node.note !== undefined ? <div className="mt-1 truncate text-[11px] text-muted-foreground">{node.note}</div> : null}
        </div>
      );
    }
    case "segmented":
      return (
        <div>
          <div className="flex h-2.5 w-full gap-0.5" role="img" aria-label={node.segments.map((s) => `${s.label} ${formatPercent(s.percent / 100, 1)}`).join(", ")}>
            {node.segments.map((segment) => (
              <div
                key={segment.label}
                className={cn("rounded-[3px]", toneFill[toneOf(segment.tone)])}
                style={{ width: `${segment.percent}%` }}
              />
            ))}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {node.segments.map((segment) => (
              <span key={segment.label} className="inline-flex items-center gap-1.5">
                <span className={cn("size-2 rounded-[2px]", toneFill[toneOf(segment.tone)])} aria-hidden />
                {segment.label} {formatPercent(segment.percent / 100, 1)}
              </span>
            ))}
          </div>
        </div>
      );
    case "strip": {
      const cellHeight = node.values.length > 60 ? "h-2" : "h-4";
      return (
        <div className="flex items-center gap-2">
          <span className="w-6 shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {node.label}
          </span>
          <div className="flex min-w-0 flex-1 gap-[2px]" role="img" aria-label={node.ariaLabel}>
            {node.values.map((value, index) => (
              <div
                key={index}
                className={cn(
                  cellHeight,
                  "min-w-0 flex-1 rounded-[2px]",
                  value === null ? "bg-muted-foreground/15" : toneFill[value ? "good" : "critical"],
                )}
              />
            ))}
          </div>
        </div>
      );
    }
    case "heatmap":
      return <HeatmapView node={node} />;
    case "rows": {
      const inner = (
        <Card className="w-full p-4">
          {node.title !== undefined || node.hint !== undefined ? (
            <div className="flex items-baseline justify-between gap-3">
              {node.title !== undefined ? <h2 className="text-sm font-medium">{node.title}</h2> : <span />}
              {node.hint !== undefined ? <span className="text-xs text-muted-foreground">{node.hint}</span> : null}
            </div>
          ) : null}
          {node.rows.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">No rows.</p>
          ) : (
            <ul className="mt-1.5 space-y-0.5">
              {node.rows.map((row, index) => (
                <li key={index} className="flex items-center gap-3 px-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{row.label}</div>
                    {row.sub !== undefined && row.sub !== "" ? (
                      <div className="text-xs text-muted-foreground">{row.sub}</div>
                    ) : null}
                    {row.barPercent !== undefined ? (
                      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted-foreground/10">
                        <div
                          className={cn("h-full rounded-full", toneFill[toneOf(row.tone)])}
                          style={{ width: `${row.barPercent}%` }}
                        />
                      </div>
                    ) : null}
                  </div>
                  {row.valueText !== undefined ? (
                    <div className="shrink-0 text-right text-sm font-medium tabular-nums">{row.valueText}</div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Card>
      );
      // Same inset ownership as card: only a root rows surface insets itself;
      // inside a stack/card/row the container provides it.
      return ctx.bare || parentKind !== undefined ? inner : <div className="px-4 pt-3 md:px-5">{inner}</div>;
    }
    case "button": {
      const variant = node.variant ?? "default";
      return (
        <Button
          type="button"
          size="sm"
          variant={variant}
          className="transition-transform duration-100 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]"
          aria-label={node.ariaLabel ?? node.label}
          aria-pressed={node.action.type === "range" ? variant === "secondary" : undefined}
          disabled={ctx.disabledForAction?.(node.action) ?? false}
          onClick={() => ctx.onAction(node.action)}
        >
          {node.label}
        </Button>
      );
    }
    case "choice": {
      const current: UiAction = { type: "choice", id: node.actionId, value: node.value };
      return (
        <ChoiceView
          node={node}
          disabled={ctx.disabledForAction?.(current) ?? false}
          onAction={ctx.onAction}
        />
      );
    }
    case "callout": {
      const tone = toneOf(node.tone);
      const dismissId = node.dismissActionId;
      const hasTitle = node.title !== undefined && node.title !== "";
      return (
        <div
          role={tone === "warn" || tone === "critical" ? "alert" : "status"}
          className={cn("rounded-md border px-3 py-2.5", toneBorder[tone], toneTrack[tone])}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {hasTitle ? (
                <p className={cn("text-sm font-medium", toneText[tone])}>{node.title}</p>
              ) : null}
              <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{node.body}</p>
            </div>
            {dismissId !== undefined ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="shrink-0"
                onClick={() => ctx.onAction({ type: "dismiss", id: dismissId })}
              >
                Dismiss
              </Button>
            ) : null}
          </div>
        </div>
      );
    }
    default:
      return <Placeholder />;
  }
}

export function GenuiRenderer({ spec, onAction, bare = false, disabledForAction }: GenuiRendererProps) {
  const withinBudget = useMemo(
    () => validateSpecDepth(spec) && countNodes(spec) <= SPEC_MAX_NODES,
    [spec],
  );
  const rendered = useMemo(() => {
    if (!withinBudget) return <Placeholder />;
    const ctx: RenderContext = { onAction, bare, disabledForAction, counter: { count: 0 } };
    return renderNode(spec, 1, ctx);
    // onAction/disabledForAction are host callbacks; specs are the memo key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spec, withinBudget, bare]);
  return (
    <TooltipProvider delayDuration={280} skipDelayDuration={300}>
      {rendered}
    </TooltipProvider>
  );
}
