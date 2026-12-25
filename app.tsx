// bb-plugin-ronda — frontend entry.
//
// Layout contract: the panel is an APP, not a document. The outermost element
// is `h-full min-h-0 overflow-hidden` and every scroll happens inside a
// `min-h-0 flex-1 overflow-y-auto` region, so the page itself never scrolls and
// the pressure band stays pinned while you read the consumer list under it.
import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { LevelPill, StatTile } from "@/components/meter";
import { EmptyState } from "@/components/consumers";
import { GenuiRenderer } from "@/components/genui-renderer";
import {
  HISTORY_DEFAULT_RANGE_MS,
  buildErrorCalloutSpec,
  buildHeroSpec,
  buildMachineChoiceSpec,
} from "@/lib/ui-builder";
import type { UiAction, UiNode } from "@/lib/ui-spec";
import { ReliefPanel } from "@/components/relief-panel";
import { ServicesPanel } from "@/components/services-panel";
import { SettingsPanel } from "@/components/settings-panel";
import { publishRailReading, railIcon } from "@/components/rail-icon";
import { formatBytes, formatPercent, formatRate } from "@/lib/format";
import { levelIcon, levelTone, toneFill, toneText, toneTrack } from "@/lib/ui";
import type { MachineRef, Overview, Plan, Pressure, ReliefResult } from "@/lib/contract";
import type { rpcContract } from "./server";

/**
 * The panel is push-driven, not poll-driven.
 *
 * The guard publishes on the `pressure` channel whenever the level changes or
 * it acts, and that is what refreshes this view. The interval below is a
 * backstop so the numbers do not go stale while nothing notable is happening —
 * and it only fires while the tab is actually visible. Polling a full process
 * table every few seconds to animate a dashboard nobody is looking at is
 * exactly the behaviour this plugin exists to catch other programs doing.
 */
const OVERVIEW_POLL_MS = 30_000;

/** The panel's rail icon: the Weight glyph with the live RAM-used badge. */
const RAIL_ICON = "ronda-rail";

/* ------------------------------------------------------------------ */
/* data                                                                */
/* ------------------------------------------------------------------ */

function useOverview(machineId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    // machine omitted = local, the default the guard and chips rely on.
    rpc.call("overview", machineId === "local" ? {} : { machine: machineId }).then(
      (next) => {
        setData(next);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, machineId]);

  // A machine switch must not keep showing the previous machine's numbers
  // under the new label while the remote sample is in flight.
  useEffect(() => {
    setData(null);
    setError(null);
  }, [machineId]);

  useEffect(() => {
    load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, OVERVIEW_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  useRealtime("pressure", load);

  return { data, error, reload: load };
}

/** Tabs whose observability surface is a server-built UI spec. Relief and
 * Settings stay handwritten: relief execution and settings saving are never
 * spec-driven, so they get no uiSpec. Services fetches its own spec inside
 * ServicesPanel (it also owns the handwritten forms around the cards). */
type SpecTab = "overview" | "threads" | "log";

/**
 * Generative-UI spec for one observability tab, on the same cadence as
 * useOverview: 30 s poll while visible, realtime pressure refetch, and a
 * clean slate on machine/tab/range switch so one machine's spec is never
 * shown under another's label. Background refetches keep the last spec.
 */
function useUiSpec(tab: SpecTab | null, machineId: string, rangeMs: number): {
  spec: UiNode | null;
  error: string | null;
  reload: () => void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [spec, setSpec] = useState<UiNode | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (tab === null) return;
    rpc
      .call("uiSpec", {
        tab,
        rangeMs,
        ...(machineId === "local" ? {} : { machine: machineId }),
      })
      .then(
        (next) => {
          setSpec(next.spec);
          setError(null);
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      );
  }, [rpc, tab, machineId, rangeMs]);

  useEffect(() => {
    setSpec(null);
    setError(null);
  }, [tab, machineId, rangeMs]);

  useEffect(() => {
    if (tab === null) return;
    load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, OVERVIEW_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load, tab]);

  useRealtime("pressure", load);

  return { spec, error, reload: load };
}

/* ------------------------------------------------------------------ */
/* panel                                                               */
/* ------------------------------------------------------------------ */

type Tab = "overview" | "threads" | "services" | "relief" | "log" | "settings";

const TABS: Array<{ id: Tab; label: string; icon: string }> = [
  { id: "overview", label: "Overview", icon: "LayoutDashboard" },
  { id: "threads", label: "Threads", icon: "MessageSquare" },
  { id: "services", label: "Services", icon: "Globe" },
  { id: "relief", label: "Relief", icon: "Wind" },
  { id: "log", label: "Activity", icon: "ScrollText" },
  { id: "settings", label: "Settings", icon: "Settings" },
];

/**
 * How many local service monitors are currently down, for the Services tab
 * badge. Monitors are local-host probes, so this is fetched regardless of
 * the machine the panel is viewing; the Services tab itself explains the
 * read-only state for remote machines.
 */
function useMonitorDownCount(): number {
  const rpc = useRpc<typeof rpcContract>();
  const [count, setCount] = useState(0);
  const load = useCallback(() => {
    rpc.call("monitorsList", {}).then(
      (result) => setCount(result.monitors.filter((view) => view.state === "down").length),
      () => {},
    );
  }, [rpc]);
  useEffect(() => {
    load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, OVERVIEW_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);
  useRealtime("pressure", load);
  return count;
}

function GuardBanner({
  overview,
  onOpenSettings,
}: {
  overview: Overview;
  onOpenSettings: () => void;
}) {
  if (!overview.escalationUnconfigured) return null;
  return (
    <div className="flex items-start gap-2 border-b border-border bg-muted/40 px-4 py-2 md:px-5">
      <Icon name="Info" className="mt-0.5 size-4 shrink-0 text-primary" />
      <p className="text-xs text-muted-foreground">
        Agent escalation is on but has no project to start threads in, so the guard will log an
        escalation and do nothing.{" "}
        <button type="button" className="underline hover:text-foreground" onClick={onOpenSettings}>
          Choose a project
        </button>
        .
      </p>
    </div>
  );
}

/**
 * The pinned pressure hero. The shell stays handwritten (big used figure,
 * LevelPill, mobile Details collapse/toggle and compact strip) so the
 * collapse DOM/classes are exactly the previous fix; the tiles, composition
 * bar, and signals/reason line inside it are spec-driven via buildHeroSpec.
 * This component lives here, not in meter.tsx, because meter exports the
 * StatTile primitive the renderer imports: importing the renderer into
 * meter would cycle.
 */
function HeroBand({
  pressure,
  onAction,
}: {
  pressure: Pressure;
  onAction: (action: UiAction) => void;
}) {
  const { sample } = pressure;
  const tone = levelTone(pressure.level);
  const used = sample.totalBytes > 0 ? sample.usedBytes / sample.totalBytes : 0;
  const cpu = sample.cpu;
  const cpuText =
    cpu?.usedPercent !== null && cpu?.usedPercent !== undefined
      ? `CPU ${cpu.usedPercent.toFixed(1)}%${cpu.load1 !== null && cpu.load1 !== undefined ? ` · load ${cpu.load1.toFixed(2)}` : ""}`
      : "CPU --";
  // Mobile collapse: on small screens the pinned hero otherwise eats over
  // half the viewport and the scrollable content below the tabs is a sliver.
  // Details start closed below sm and always visible from sm up (CSS);
  // the compact strip under the header keeps headroom visible while closed.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const heroSpec = buildHeroSpec(pressure);
  const heroChildren = heroSpec.kind === "stack" ? heroSpec.children : [];
  const tilesSpec = heroChildren[0];
  const detailsSpec: UiNode = { kind: "stack", children: heroChildren.slice(1) };

  return (
    <div className="px-4 pt-3 md:px-5">
      <Card className="border-border/60 bg-card/85 p-3.5 backdrop-blur-sm">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className={cn("text-4xl font-semibold tabular-nums leading-none tracking-[-0.03em]", toneText[tone])}>
              {formatPercent(used, 1)}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium tracking-[-0.01em]">in use</span>
                <LevelPill pressure={pressure} />
              </div>
              <div className="text-xs leading-snug text-muted-foreground">
                {formatBytes(sample.totalBytes)} physical memory · {cpuText}
              </div>
            </div>
          </div>

          <div
            className={cn(
              "mt-3 grid w-full grid-cols-2 gap-x-5 gap-y-2.5 sm:mt-0 sm:w-auto sm:flex-none sm:grid-cols-3 lg:grid-cols-6",
              !detailsOpen && "hidden sm:grid",
            )}
          >
            {tilesSpec !== undefined ? <GenuiRenderer spec={tilesSpec} bare onAction={onAction} /> : null}
          </div>
        </div>

        <div className="mt-2.5 flex items-center justify-between gap-3 sm:hidden">
          <div className="min-w-0 text-xs leading-snug text-muted-foreground">
            <span className={cn("font-semibold tabular-nums", toneText[tone])}>{formatBytes(sample.headroomBytes)}</span>{" "}
            headroom
            {sample.swapInRate > 0 ? (
              <span className="font-medium text-red-500"> · paging in {formatRate(sample.swapInRate)}</span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => setDetailsOpen((open) => !open)}
            aria-expanded={detailsOpen}
            aria-controls="ronda-hero-details"
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-transform duration-100 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-muted hover:text-foreground active:scale-[0.97]"
          >
            <Icon name={detailsOpen ? "Minus" : "Plus"} className="size-3.5" />
            {detailsOpen ? "Hide details" : "Details"}
          </button>
        </div>

        <div id="ronda-hero-details" className={detailsOpen ? "mt-2.5" : "mt-2.5 hidden sm:block"}>
          <GenuiRenderer spec={detailsSpec} bare onAction={onAction} />
        </div>
      </Card>
    </div>
  );
}

function RondaPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [machines, setMachines] = useState<MachineRef[]>([
    { id: "local", name: "This machine", local: true, reachable: true },
  ]);
  const [selectedMachineId, setSelectedMachineId] = useState<string>("local");
  const { data, error, reload } = useOverview(selectedMachineId);
  const downMonitors = useMonitorDownCount();
  const [tab, setTab] = useState<Tab>("overview");
  // One range drives both the headroom chart and the dashboard sparklines in
  // the overview spec (default 6h, the old charts' default view).
  const [rangeMs, setRangeMs] = useState(HISTORY_DEFAULT_RANGE_MS);
  const specTab: SpecTab | null =
    tab === "overview" || tab === "threads" || tab === "log" ? tab : null;
  const { spec, error: specError, reload: reloadSpec } = useUiSpec(
    specTab,
    selectedMachineId,
    rangeMs,
  );
  const [plan, setPlan] = useState<Plan | null>(null);
  const [result, setResult] = useState<ReliefResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [escalating, setEscalating] = useState(false);
  // Exact string of the overview error the user dismissed via the spec
  // callout; the callout stays hidden while the current error matches it.
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  // Action failures (relieve / plan rebuild) surface as a dismissible callout
  // instead of being swallowed; cleared by the next successful action.
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedActionError, setDismissedActionError] = useState<string | null>(null);
  const isRemote =
    selectedMachineId !== "local" ||
    (data !== null && data.machine !== undefined && data.machine !== "local");

  useEffect(() => {
    rpc.call("machines").then(
      (result) => {
        if (result.machines.length > 0) setMachines(result.machines);
      },
      () => {
        // Fall back to the local-only list already in state.
      },
    );
  }, [rpc]);

  useEffect(() => {
    if (data !== null) setPlan(data.plan);
  }, [data]);

  const refreshPlan = useCallback(() => {
    if (isRemote) return;
    setBusy(true);
    rpc.call("plan", { force: true }).then(
      (next) => {
        setPlan(next);
        setBusy(false);
        setActionError(null);
      },
      (cause: unknown) => {
        setBusy(false);
        setActionError(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [rpc, isRemote]);

  const relieve = useCallback(
    (ids: string[], dryRun: boolean) => {
      if (isRemote) return;
      setBusy(true);
      rpc.call("relieve", { ids, dryRun }).then(
        (next) => {
          setResult(next);
          setBusy(false);
          setActionError(null);
          if (!dryRun) {
            reload();
            refreshPlan();
          }
        },
        (cause: unknown) => {
          setBusy(false);
          setActionError(cause instanceof Error ? cause.message : String(cause));
        },
      );
    },
    [rpc, reload, refreshPlan, isRemote],
  );

  // Diagnose buttons hand a short topic to an agent through the existing
  // escalate RPC (its input schema carries an optional `note`). No new RPC:
  // this is the same call PanelHeaderActions already makes, with the topic
  // as the note. Busy state disables diagnose buttons while in flight.
  const diagnose = useCallback(
    (topic: string) => {
      if (escalating) return;
      setEscalating(true);
      rpc.call("escalate", { note: topic }).then(
        () => setEscalating(false),
        () => setEscalating(false),
      );
    },
    [rpc, escalating],
  );

  // Spec buttons only ever carry whitelisted actions. Range/tab/refresh and
  // plan-refresh are owned here; monitor actions are owned by ServicesPanel
  // (its spec never renders at page level), so they are ignored here.
  const handleSpecAction = useCallback(
    (action: UiAction) => {
      switch (action.type) {
        case "range":
          setRangeMs(action.rangeMs);
          break;
        case "tab":
          setTab(action.tab);
          break;
        case "refresh":
          reload();
          reloadSpec();
          break;
        case "plan-refresh":
          refreshPlan();
          break;
        case "diagnose":
          diagnose(action.topic);
          break;
        case "choice":
          if (action.id === "machine") {
            setSelectedMachineId(action.value);
            setPlan(null);
            setResult(null);
          }
          break;
        case "dismiss":
          if (action.id === "dismiss-error") {
            if (error !== null) setDismissedError(error);
            if (actionError !== null) setDismissedActionError(actionError);
          }
          break;
        case "monitor-toggle":
        case "monitor-edit":
          break;
      }
    },
    [reload, reloadSpec, refreshPlan, diagnose, error, actionError],
  );

  if (error !== null && data === null) {
    return (
      <EmptyState
        icon="AlertTriangle"
        title="Could not read memory"
        body={error}
      />
    );
  }
  if (data === null) {
    return <div className="px-5 py-6 text-sm text-muted-foreground">Reading memory…</div>;
  }

  const { pressure } = data;

  const selectedMachine = machines.find((machine) => machine.id === selectedMachineId);
  const usedFraction =
    pressure.sample.totalBytes > 0 ? pressure.sample.usedBytes / pressure.sample.totalBytes : 0;
  const heroTone = levelTone(pressure.level);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <header className="z-10 flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border/60 bg-background/75 px-3 py-2 backdrop-blur-xl md:px-5">
        <nav className="flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-lg bg-muted/60 p-0.5">
          {TABS.map((entry) => {
            const active = tab === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => setTab(entry.id)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon name={entry.icon} className="size-3.5" />
                {entry.label}
                {entry.id === "relief" && plan !== null && plan.safeBytes > 0 ? (
                  <span className="ml-0.5 rounded-full bg-primary/15 px-1.5 text-[10px] tabular-nums text-primary">
                    {formatBytes(plan.safeBytes)}
                  </span>
                ) : null}
                {entry.id === "services" && downMonitors > 0 ? (
                  <span
                    className="ml-0.5 rounded-full bg-destructive/15 px-1.5 text-[10px] tabular-nums text-destructive"
                    title={`${downMonitors} monitor${downMonitors === 1 ? "" : "s"} down`}
                  >
                    {downMonitors}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <div className="flex shrink-0 items-center gap-2.5">
          <div className="hidden items-center gap-1.5 text-xs tabular-nums sm:flex">
            <span className={cn("font-semibold", toneText[heroTone])}>
              {formatPercent(usedFraction, 1)}
            </span>
            <span className="text-muted-foreground">·</span>
            <span className="truncate text-muted-foreground">
              {data.samplingSource ?? selectedMachine?.name}
            </span>
          </div>
          <GenuiRenderer
            spec={buildMachineChoiceSpec({ machines, selectedId: selectedMachineId })}
            bare
            onAction={handleSpecAction}
          />
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <HeroBand pressure={pressure} onAction={handleSpecAction} />
        <GuardBanner overview={data} onOpenSettings={() => setTab("settings")} />

        {error !== null && error !== dismissedError ? (
          <div className="px-4 pt-3 md:px-5">
            <GenuiRenderer
              spec={buildErrorCalloutSpec(error, "overview")}
              bare
              onAction={handleSpecAction}
            />
          </div>
        ) : null}

        {actionError !== null && actionError !== dismissedActionError ? (
          <div className="px-4 pt-3 md:px-5">
            <GenuiRenderer
              spec={buildErrorCalloutSpec(actionError, "spec")}
              bare
              onAction={handleSpecAction}
            />
          </div>
        ) : null}

        {/* Overview / Threads / Activity render from the server-built UI spec.
            HeroBand scrolls inside the body below the slim translucent chrome
            bar so charts and rows get the full viewport height. */}
        {specTab !== null ? (
          spec === null ? (
            <div className="px-4 pt-3 text-sm text-destructive md:px-5">
              {specError ?? "Reading memory…"}
            </div>
          ) : (
            <div className="pb-4">
              <GenuiRenderer
                spec={spec}
                onAction={handleSpecAction}
                disabledForAction={(action) => action.type === "diagnose" && escalating}
              />
            </div>
          )
        ) : null}

        {tab === "relief" ? (
          isRemote ? (
            <div className="px-4 pt-3 md:px-5">
              <Card className="p-4">
                <p className="max-w-md text-sm text-muted-foreground">
                  Relief acts only on this machine. The consumers above are from{" "}
                  {data.machineName ?? "another machine"} (read-only via bb.host), so there is no
                  local relief plan to run against them. Switch back to This machine to free memory
                  here.
                </p>
              </Card>
            </div>
          ) : (
            <ReliefPanel
              plan={plan}
              busy={busy}
              result={result}
              onRelieve={relieve}
              onRefresh={refreshPlan}
            />
          )
        ) : null}

        {tab === "services" ? (
          <ServicesPanel isRemote={isRemote} machineName={data.machineName} />
        ) : null}

        {tab === "settings" ? (
          <SettingsPanel
            onChanged={() => {
              reload();
              refreshPlan();
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function PanelHeaderActions() {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        rpc.call("escalate", {}).finally(() => setBusy(false));
      }}
    >
      <Icon name="Sparkles" className="mr-1.5 size-3.5" />
      {busy ? "Starting…" : "Hand to an agent"}
    </Button>
  );
}

/* ------------------------------------------------------------------ */
/* compact surfaces                                                    */
/* ------------------------------------------------------------------ */

/**
 * Feeds the navigation-rail badge. Renders nothing; it exists because it is a
 * slot with plugin context, which the rail icon itself is not.
 */
function RailFeed() {
  const rpc = useRpc<typeof rpcContract>();

  const load = useCallback(() => {
    rpc.call("pressure", {}).then(
      (pressure: Pressure) => {
        const { sample } = pressure;
        publishRailReading({
          fraction: sample.totalBytes > 0 ? sample.usedBytes / sample.totalBytes : 0,
          tone:
            pressure.level === "critical"
              ? "critical"
              : pressure.level === "warn"
                ? "warn"
                : "calm",
        });
      },
      () => {},
    );
  }, [rpc]);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, 60_000);
    return () => {
      window.clearInterval(timer);
      publishRailReading(null);
    };
  }, [load]);
  useRealtime("pressure", load);

  return null;
}

function HomepageMemory() {
  const rpc = useRpc<typeof rpcContract>();
  const [pressure, setPressure] = useState<Pressure | null>(null);

  const load = useCallback(() => {
    rpc.call("pressure", {}).then(setPressure, () => {});
  }, [rpc]);

  useEffect(() => {
    load();
  }, [load]);
  useRealtime("pressure", load);

  if (pressure === null) return null;
  const tone = levelTone(pressure.level);
  const { sample } = pressure;
  const used = sample.totalBytes > 0 ? sample.usedBytes / sample.totalBytes : 0;

  return (
    <Card className="px-3 py-2.5">
      <div className="flex items-center gap-3">
        <Icon name={levelIcon(pressure.level)} className={cn("size-5 shrink-0", toneText[tone])} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className={cn("text-lg font-semibold tabular-nums", toneText[tone])}>
              {formatPercent(used, 1)}
            </span>
            <span className="text-sm text-muted-foreground">
              used · {formatBytes(sample.headroomBytes)} headroom
            </span>
          </div>
          <p className="truncate text-xs text-muted-foreground">{pressure.reason}</p>
        </div>
      </div>
      {/* toneFill, never a class built by string manipulation — Tailwind only
          emits classes it can see literally in the source. */}
      <div className={cn("mt-2 h-1.5 w-full overflow-hidden rounded-full", toneTrack[tone])}>
        <div
          className={cn("h-full rounded-full", toneFill[tone])}
          style={{ width: `${Math.min(100, used * 100)}%` }}
        />
      </div>
    </Card>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: RAIL_ICON, component: railIcon("Weight") });
  app.slots.experimental_appOverlay({ id: "rail-feed", component: RailFeed });
  app.slots.navPanel({
    id: "ronda",
    title: "Ronda",
    icon: RAIL_ICON,
    path: "ronda",
    component: RondaPage,
    headerContent: PanelHeaderActions,
  });
  app.slots.homepageSection({
    id: "memory",
    title: "Memory",
    component: HomepageMemory,
  });
});

export { StatTile };
