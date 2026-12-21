/**
 * Declarative generative-UI spec for the Ronda panel.
 *
 * The server builds a bounded UI tree (`UiNode`) from the same read paths the
 * handwritten panel used, and the frontend interprets it with a generic
 * renderer (`components/genui-renderer.tsx`) built from shadcn primitives.
 * Every string in a spec is data: the renderer renders it as React text, never
 * as HTML. Actions are a closed whitelist discriminated union, so a spec can
 * never ask the panel to do anything the panel did not already offer.
 *
 * Relief execution and settings saving are deliberately NOT reachable through
 * this spec: those tabs stay handwritten React (see GENUI_REWORK_REPORT.md).
 */
import { z } from "zod";

export const SPEC_MAX_DEPTH = 6;
export const SPEC_MAX_NODES = 600;
export const SPEC_MAX_CHILDREN = 60;
export const SPEC_MAX_SERIES_POINTS = 400;
export const SPEC_MAX_STRIP_POINTS = 90;
export const SPEC_MAX_HEATMAP_WEEKS = 53;

export const specToneSchema = z.enum(["good", "warn", "critical", "info", "neutral", "cold", "warm"]);
export type SpecTone = z.infer<typeof specToneSchema>;

export type UiAction =
  | { type: "range"; rangeMs: number }
  | { type: "tab"; tab: "overview" | "threads" | "services" | "relief" | "log" | "settings" }
  | { type: "refresh" }
  | { type: "monitor-toggle"; monitorId: number; enabled: boolean }
  | { type: "monitor-edit"; monitorId: number }
  | { type: "plan-refresh" }
  /** Hand the topic to an agent via the existing escalate RPC (note=topic). */
  | { type: "diagnose"; topic: string }
  /** Emitted by a `choice` node: the host routes by `id` (e.g. "machine"). */
  | { type: "choice"; id: string; value: string }
  /** Emitted by a `callout` node dismiss button: the host routes by `id`. */
  | { type: "dismiss"; id: string };

/** Phase 5 chart threshold line: a horizontal rule at `value` in series units. */
export interface ChartThreshold {
  value: number;
  label?: string;
  tone?: SpecTone;
}

export type UiNode =
  | { kind: "card"; title?: string; children: UiNode[] }
  | { kind: "row"; children: UiNode[] }
  | { kind: "stack"; children: UiNode[] }
  | { kind: "metric"; label: string; value: string; note?: string; tone?: SpecTone; tooltip?: string }
  | { kind: "pill"; text: string; tone?: SpecTone }
  | { kind: "text"; body: string; tone?: SpecTone; size?: "sm" | "base" }
  | { kind: "divider" }
  | {
      kind: "chart";
      chartKind: "area" | "line" | "bar" | "pie" | "donut";
      labels: string[];
      series: Array<{ name: string; values: Array<number | null> }>;
      unit?: string;
      source?: string;
      tone?: SpecTone;
      /** Phase 5 additive: Catmull-Rom smoothing of the line/area path. */
      smooth?: boolean;
      /** Phase 5 additive: gradient fill under area charts (ignored for bars). */
      gradient?: boolean;
      /** Phase 5 additive: dashed threshold lines (area/line only; renderer skips bars). */
      thresholds?: ChartThreshold[];
      /** Phase 5 additive: evenly spaced time labels under the plot. */
      axisLabels?: boolean;
      tooltip?: string;
    }
  | {
      kind: "sparkline";
      label: string;
      latest?: string;
      values: Array<number | null>;
      min?: number;
      max?: number;
      tone?: SpecTone;
      /** Phase 5 additive: Catmull-Rom smoothing of the sparkline path. */
      smooth?: boolean;
      /** Phase 5 additive: gradient fill under the sparkline. */
      gradient?: boolean;
      /** Phase 6 additive: false renders a pure line (no area fill). */
      filled?: boolean;
      tooltip?: string;
    }
  | { kind: "gauge"; label: string; valuePercent: number; note?: string }
  | { kind: "segmented"; segments: Array<{ label: string; percent: number; tone?: SpecTone }> }
  | { kind: "strip"; label: string; values: Array<boolean | null>; ariaLabel: string }
  | { kind: "heatmap"; label: string; weeks: Array<Array<0 | 1 | 2 | null>>; ariaLabel?: string }
  | {
      kind: "rows";
      title?: string;
      hint?: string;
      rows: Array<{
        label: string;
        valueText?: string;
        barPercent?: number;
        tone?: SpecTone;
        sub?: string;
      }>;
    }
  | {
      kind: "button";
      label: string;
      action: UiAction;
      variant?: "default" | "secondary" | "outline" | "ghost" | "destructive";
      ariaLabel?: string;
    }
  | {
      kind: "choice";
      label?: string;
      options: Array<{ value: string; label: string }>;
      value: string;
      actionId: string;
    }
  | { kind: "callout"; tone?: SpecTone; title?: string; body: string; dismissActionId?: string };

const shortText = z.string().max(200);
const bodyText = z.string().max(1000);
const noteText = z.string().max(300);
const tooltipText = z.string().max(200);

export const uiActionSchema: z.ZodType<UiAction> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("range"), rangeMs: z.number().int().min(60_000).max(2_592_000_000) }).strict(),
  z
    .object({
      type: z.literal("tab"),
      tab: z.enum(["overview", "threads", "services", "relief", "log", "settings"]),
    })
    .strict(),
  z.object({ type: z.literal("refresh") }).strict(),
  z
    .object({
      type: z.literal("monitor-toggle"),
      monitorId: z.number().int().positive(),
      enabled: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal("monitor-edit"), monitorId: z.number().int().positive() }).strict(),
  z.object({ type: z.literal("plan-refresh") }).strict(),
  z.object({ type: z.literal("diagnose"), topic: z.string().min(1).max(80) }).strict(),
  z
    .object({
      type: z.literal("choice"),
      id: z.string().min(1).max(80),
      value: z.string().min(1).max(128),
    })
    .strict(),
  z.object({ type: z.literal("dismiss"), id: z.string().min(1).max(80) }).strict(),
]) as unknown as z.ZodType<UiAction>;

const childrenSchema = (): z.ZodType<UiNode[]> =>
  z.array(z.lazy(() => uiNodeSchema)).max(SPEC_MAX_CHILDREN) as unknown as z.ZodType<UiNode[]>;

const cardNodeSchema = z
  .object({ kind: z.literal("card"), title: shortText.optional(), children: childrenSchema() })
  .strict();
const rowNodeSchema = z.object({ kind: z.literal("row"), children: childrenSchema() }).strict();
const stackNodeSchema = z.object({ kind: z.literal("stack"), children: childrenSchema() }).strict();
const metricNodeSchema = z
  .object({
    kind: z.literal("metric"),
    label: shortText,
    value: z.string().max(100),
    note: noteText.optional(),
    tone: specToneSchema.optional(),
    tooltip: tooltipText.optional(),
  })
  .strict();
const pillNodeSchema = z
  .object({ kind: z.literal("pill"), text: shortText, tone: specToneSchema.optional() })
  .strict();
const textNodeSchema = z
  .object({
    kind: z.literal("text"),
    body: bodyText,
    tone: specToneSchema.optional(),
    size: z.enum(["sm", "base"]).optional(),
  })
  .strict();
const dividerNodeSchema = z.object({ kind: z.literal("divider") }).strict();

const chartNodeSchema = z
  .object({
    kind: z.literal("chart"),
    chartKind: z.enum(["area", "line", "bar", "pie", "donut"]),
    labels: z.array(shortText).max(SPEC_MAX_SERIES_POINTS),
    series: z
      .array(
        z
          .object({
            name: shortText,
            values: z.array(z.number().nullable()).max(SPEC_MAX_SERIES_POINTS),
          })
          .strict(),
      )
      .min(1)
      .max(6),
    unit: shortText.optional(),
    source: shortText.optional(),
    // Optional additive field: preserves the level colour the handwritten
    // headroom chart carried (`levelTone(pressure.level)` in meter.tsx).
    tone: specToneSchema.optional(),
    // Phase 5 additive chart tuning. Threshold values must be finite; the
    // renderer additionally clamps/skips values outside the plot domain.
    smooth: z.boolean().optional(),
    gradient: z.boolean().optional(),
    thresholds: z
      .array(
        z
          .object({
            value: z.number().finite(),
            label: z.string().max(24).optional(),
            tone: specToneSchema.optional(),
          })
          .strict(),
      )
      .max(3)
      .optional(),
    axisLabels: z.boolean().optional(),
    tooltip: tooltipText.optional(),
  })
  .strict()
  .refine(
    (chart) => chart.series.every((entry) => entry.values.length === chart.labels.length),
    { message: "chart series values must align with labels" },
  );

const sparklineNodeSchema = z
  .object({
    kind: z.literal("sparkline"),
    label: shortText,
    latest: z.string().max(100).optional(),
    values: z.array(z.number().nullable()).max(SPEC_MAX_SERIES_POINTS),
    min: z.number().optional(),
    max: z.number().optional(),
    tone: specToneSchema.optional(),
    // Phase 5 additive: same smoothing/gradient flags as chart nodes.
    smooth: z.boolean().optional(),
    gradient: z.boolean().optional(),
    // Phase 6 additive: false renders a pure line (no area fill).
    filled: z.boolean().optional(),
    tooltip: tooltipText.optional(),
  })
  .strict();

const gaugeNodeSchema = z
  .object({
    kind: z.literal("gauge"),
    label: shortText,
    valuePercent: z.number().min(0).max(100),
    note: noteText.optional(),
  })
  .strict();

const segmentedNodeSchema = z
  .object({
    kind: z.literal("segmented"),
    segments: z
      .array(
        z
          .object({ label: shortText, percent: z.number().min(0).max(100), tone: specToneSchema.optional() })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict();

const stripNodeSchema = z
  .object({
    kind: z.literal("strip"),
    label: shortText,
    values: z.array(z.boolean().nullable()).max(SPEC_MAX_STRIP_POINTS),
    ariaLabel: z.string().max(500),
  })
  .strict();

const heatmapNodeSchema = z
  .object({
    kind: z.literal("heatmap"),
    label: shortText,
    // Week columns (Monday..Sunday per week). Cell encoding: 0 or null is
    // no data, 1 is ok, 2 is failed. Capped at 53 weeks to bound payload.
    weeks: z
      .array(z.array(z.union([z.literal(0), z.literal(1), z.literal(2), z.null()])).length(7))
      .max(SPEC_MAX_HEATMAP_WEEKS),
    ariaLabel: z.string().max(500).optional(),
  })
  .strict();

const rowsNodeSchema = z
  .object({
    kind: z.literal("rows"),
    title: shortText.optional(),
    hint: shortText.optional(),
    rows: z
      .array(
        z
          .object({
            label: shortText,
            valueText: z.string().max(200).optional(),
            barPercent: z.number().min(0).max(100).optional(),
            tone: specToneSchema.optional(),
            sub: bodyText.optional(),
          })
          .strict(),
      )
      .max(SPEC_MAX_CHILDREN),
  })
  .strict();

const buttonNodeSchema = z
  .object({
    kind: z.literal("button"),
    label: shortText,
    action: uiActionSchema,
    variant: z.enum(["default", "secondary", "outline", "ghost", "destructive"]).optional(),
    ariaLabel: z.string().max(300).optional(),
  })
  .strict();

const choiceNodeSchema = z
  .object({
    kind: z.literal("choice"),
    label: shortText.optional(),
    options: z
      .array(
        z
          .object({
            value: z.string().min(1).max(128),
            label: z.string().min(1).max(200),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    value: z.string().min(1).max(128),
    actionId: z.string().min(1).max(80),
  })
  .strict()
  .refine((choice) => new Set(choice.options.map((option) => option.value)).size === choice.options.length, {
    message: "choice option values must be unique",
  });

const calloutNodeSchema = z
  .object({
    kind: z.literal("callout"),
    tone: specToneSchema.optional(),
    title: shortText.optional(),
    body: bodyText,
    dismissActionId: z.string().min(1).max(80).optional(),
  })
  .strict();

export const uiNodeSchema: z.ZodType<UiNode> = z.discriminatedUnion("kind", [
  cardNodeSchema,
  rowNodeSchema,
  stackNodeSchema,
  metricNodeSchema,
  pillNodeSchema,
  textNodeSchema,
  dividerNodeSchema,
  chartNodeSchema,
  sparklineNodeSchema,
  gaugeNodeSchema,
  segmentedNodeSchema,
  stripNodeSchema,
  heatmapNodeSchema,
  rowsNodeSchema,
  buttonNodeSchema,
  choiceNodeSchema,
  calloutNodeSchema,
]) as unknown as z.ZodType<UiNode>;

/** Children of a container node, or an empty list for leaves/unknowns. */
function childNodes(node: UiNode): readonly UiNode[] {
  if (node.kind === "card" || node.kind === "row" || node.kind === "stack") return node.children;
  return [];
}

/** Total node count of a spec tree, the root included. Pure; never throws. */
export function countNodes(spec: UiNode): number {
  let total = 1;
  for (const child of childNodes(spec)) total += countNodes(child);
  return total;
}

/** Depth of a spec tree (a leaf is depth 1). Pure; never throws. */
export function specDepth(spec: UiNode): number {
  const children = childNodes(spec);
  if (children.length === 0) return 1;
  return 1 + Math.max(...children.map((child) => specDepth(child)));
}

/** True when the tree fits the renderer's depth budget (default 6 levels). */
export function validateSpecDepth(spec: UiNode, maxDepth = SPEC_MAX_DEPTH): boolean {
  return specDepth(spec) <= maxDepth;
}
