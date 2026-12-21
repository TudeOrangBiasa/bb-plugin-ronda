import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/format";
import { riskLabel, riskTone, toneBorder, toneText } from "@/lib/ui";
import type { Candidate, Plan, ReliefResult } from "@/lib/contract";
import { GenuiRenderer } from "@/components/genui-renderer";
import { buildReliefResultSpec, buildReliefSummarySpec } from "@/lib/ui-builder";

/**
 * The relief tab.
 *
 * Grouped by risk, not by size, because the decision a reader is making is
 * "how much am I willing to break" — and within that, size ranks. Safe
 * candidates are preselected; nothing else ever is. Protected rows are shown
 * with the reason they were refused rather than hidden, so the boundary is
 * legible instead of mysterious.
 */
function RiskGroup({
  risk,
  title,
  description,
  candidates,
  selected,
  onToggle,
}: {
  risk: Candidate["risk"];
  title: string;
  description: string;
  candidates: readonly Candidate[];
  selected: ReadonlySet<string>;
  onToggle?: (id: string, next: boolean) => void;
}) {
  if (candidates.length === 0) return null;
  const tone = riskTone(risk);
  const total = candidates.reduce((sum, row) => sum + row.bytes, 0);

  return (
    <Card className={cn("overflow-hidden p-0", toneBorder[tone])}>
      <header className="flex items-baseline justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h3 className={cn("text-sm font-medium", toneText[tone])}>{title}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        </div>
        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
          {formatBytes(total)}
        </span>
      </header>
      <ul className="divide-y divide-border">
        {candidates.map((candidate) => (
          <li key={candidate.id} className="flex items-start gap-2.5 px-4 py-2">
            {onToggle === undefined ? (
              <Icon name="Lock" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            ) : (
              <Checkbox
                className="mt-0.5"
                checked={selected.has(candidate.id)}
                onCheckedChange={(next) => onToggle(candidate.id, next === true)}
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="truncate text-sm">{candidate.label}</span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {candidate.action === "steer" ? "a turn" : formatBytes(candidate.bytes)}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{candidate.rationale}</p>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Plan totals are display-only, so they render from the generative spec;
 *  candidate selection and the Free/Dry-run actions below stay handwritten. */
function PlanSummary({ plan }: { plan: Plan }) {
  return <GenuiRenderer spec={buildReliefSummarySpec(plan)} bare onAction={() => {}} />;
}

export function ReliefPanel({
  plan,
  busy,
  result,
  onRelieve,
  onRefresh,
}: {
  plan: Plan | null;
  busy: boolean;
  result: ReliefResult | null;
  onRelieve: (ids: string[], dryRun: boolean) => void;
  onRefresh: () => void;
}) {
  const safe = useMemo(
    () => plan?.candidates.filter((row) => row.risk === "safe") ?? [],
    [plan],
  );
  const disruptive = useMemo(
    () => plan?.candidates.filter((row) => row.risk === "disruptive") ?? [],
    [plan],
  );
  const protectedRows = useMemo(
    () => plan?.candidates.filter((row) => row.risk === "protected") ?? [],
    [plan],
  );

  // Safe candidates start selected; disruptive ones never do. Re-deriving from
  // the plan means a refresh cannot leave a stale id selected.
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set());
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());
  const selected = useMemo(() => {
    const next = new Set<string>();
    for (const row of safe) if (!deselected.has(row.id)) next.add(row.id);
    for (const row of disruptive) if (added.has(row.id)) next.add(row.id);
    return next;
  }, [safe, disruptive, deselected, added]);

  const selectedBytes = (plan?.candidates ?? [])
    .filter((row) => selected.has(row.id) && row.action === "terminate")
    .reduce((sum, row) => sum + row.bytes, 0);

  // The result prop is owned by the page, which does not clear it when a
  // new relief attempt starts, when the plan is rebuilt, or when the
  // selection changes. Within this panel's control, each of those actions
  // supersedes the result on screen: remember the exact result object being
  // superseded and stop rendering it. A genuinely new result is a new object
  // from the RPC, so it shows again. This also covers a failed attempt whose
  // error the page swallows: the previous result no longer masquerades as
  // the outcome of the attempt that just failed.
  const [supersededResult, setSupersededResult] = useState<ReliefResult | null>(null);
  const supersedeResult = (): void => {
    if (result !== null) setSupersededResult(result);
  };

  // Bind each result to the candidate content it was produced against,
  // captured when the result first arrives while that plan is on screen.
  // Content, not builtAtMs: the server caches a plan for 15 s and the page
  // polls the overview every 30 s, so builtAtMs changes on most polls even
  // when the candidate set is identical. A dry-run result is a prediction
  // about a candidate set, so it is hidden once that set changes. An
  // applied result is a record of an action just taken (the page rebuilds
  // the plan right after applying), so it stays visible but labelled as
  // belonging to the previous plan until a panel action supersedes it.
  const planFingerprint = useMemo(
    () =>
      plan === null
        ? null
        : plan.candidates
            .map((row) => `${row.id}:${row.risk}:${row.action}:${row.bytes}`)
            .sort()
            .join(","),
    [plan],
  );
  const seenResultRef = useRef<ReliefResult | null>(null);
  const [boundResult, setBoundResult] = useState<{
    result: ReliefResult;
    fingerprint: string;
  } | null>(null);
  useEffect(() => {
    if (result === null) {
      seenResultRef.current = null;
      return;
    }
    if (result !== seenResultRef.current) {
      seenResultRef.current = result;
      if (planFingerprint !== null) {
        setBoundResult({ result, fingerprint: planFingerprint });
      }
    }
  }, [result, planFingerprint]);

  // A manual "Rebuild plan" from this panel is a fresh decision surface:
  // safe candidates start selected and disruptive ones start unselected,
  // exactly as on first mount. Without this, deselected/added ids from an
  // earlier plan leak into a later plan that happens to reuse the
  // candidate id. Background polls do not reset the selection: they
  // rebuild the plan on a timer and wiping the user's toggles every poll
  // would be worse than the leak. The pending flag is set only by the
  // rebuild button below and consumed by the first different fingerprint.
  const selectionResetPendingRef = useRef(false);
  const selectionResetFromRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectionResetPendingRef.current || planFingerprint === null) return;
    if (planFingerprint !== selectionResetFromRef.current) {
      selectionResetPendingRef.current = false;
      setDeselected(new Set());
      setAdded(new Set());
    }
  }, [planFingerprint]);

  const relieve = (ids: string[], dryRun: boolean): void => {
    supersedeResult();
    onRelieve(ids, dryRun);
  };

  const refresh = (): void => {
    supersedeResult();
    selectionResetPendingRef.current = true;
    selectionResetFromRef.current = planFingerprint;
    onRefresh();
  };

  const toggle = (id: string, next: boolean): void => {
    supersedeResult();
    setDeselected((current) => {
      const copy = new Set(current);
      if (next) copy.delete(id);
      else copy.add(id);
      return copy;
    });
    setAdded((current) => {
      const copy = new Set(current);
      if (next) copy.add(id);
      else copy.delete(id);
      return copy;
    });
  };

  if (plan === null) {
    return <p className="px-4 py-6 text-sm text-muted-foreground md:px-5">Building a plan…</p>;
  }

  let visibleResult: ReliefResult | null = null;
  if (result !== null && result !== supersededResult) {
    const fromPreviousPlan =
      boundResult !== null &&
      boundResult.result === result &&
      boundResult.fingerprint !== planFingerprint;
    // Dry-run numbers describe the plan they were computed from; once that
    // plan is replaced they would be presented as current-plan numbers.
    if (!fromPreviousPlan || !result.dryRun) {
      visibleResult = result;
    }
  }
  const resultFromPreviousPlan =
    visibleResult !== null &&
    boundResult !== null &&
    boundResult.result === visibleResult &&
    boundResult.fingerprint !== planFingerprint;

  return (
    <div className="space-y-3 px-4 py-4 md:px-5">
      <PlanSummary plan={plan} />
      <RiskGroup
        risk="safe"
        title="Safe"
        description="Orphaned processes and idle headless browsers. Nothing is waiting on any of these."
        candidates={safe}
        selected={selected}
        onToggle={toggle}
      />
      <RiskGroup
        risk="disruptive"
        title="Disruptive"
        description="Still doing work, or costs a thread a turn. Never selected for you, never run automatically unless you set auto-relief to aggressive."
        candidates={disruptive}
        selected={selected}
        onToggle={toggle}
      />
      <RiskGroup
        risk="protected"
        title="Refused"
        description="Big enough to notice, and Ronda will not touch them. Here is why."
        candidates={protectedRows}
        selected={selected}
      />

      {safe.length === 0 && disruptive.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nothing to stop. No idle automation, no stray servers, no orphaned builds.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={busy || selected.size === 0}
          onClick={() => relieve([...selected], false)}
        >
          {busy ? "Working…" : `Free ${formatBytes(selectedBytes)}`}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || selected.size === 0}
          onClick={() => relieve([...selected], true)}
        >
          Dry run
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={refresh}>
          <Icon name="RefreshCw" className="mr-1.5 size-3.5" />
          Rebuild plan
        </Button>
      </div>

      {visibleResult === null ? null : (
        <GenuiRenderer
          spec={buildReliefResultSpec(visibleResult, resultFromPreviousPlan)}
          bare
          onAction={() => {}}
        />
      )}
    </div>
  );
}

export { riskLabel };
