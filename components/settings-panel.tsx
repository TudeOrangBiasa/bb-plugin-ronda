import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import type { Config, ConfigPatch, ProjectRef } from "@/lib/contract";
import type { rpcContract } from "@/server";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="overflow-hidden p-0">
      <header className="border-b border-border px-4 py-3">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </header>
      <div className="space-y-3 px-4 py-3">{children}</div>
    </Card>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5">
      <Checkbox
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
        className="mt-0.5"
      />
      <span className="min-w-0">
        <span className="block text-sm">{label}</span>
        {hint === undefined ? null : (
          <span className="block text-xs text-muted-foreground">{hint}</span>
        )}
      </span>
    </label>
  );
}

function NumberField({
  label,
  hint,
  value,
  suffix,
  onCommit,
  resetSignal,
}: {
  label: string;
  hint?: string;
  value: number;
  suffix?: string;
  onCommit: (next: number) => void;
  // Bumped by the parent when a save fails. The saved value itself does not
  // change on failure, so the value effect alone would never resync the
  // draft and the field would keep showing the unsaved text indefinitely.
  resetSignal: number;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value, resetSignal]);
  return (
    <label className="flex items-baseline justify-between gap-3">
      <span className="min-w-0">
        <span className="block text-sm">{label}</span>
        {hint === undefined ? null : (
          <span className="block text-xs text-muted-foreground">{hint}</span>
        )}
      </span>
      <span className="flex shrink-0 items-baseline gap-1.5">
        <Input
          value={draft}
          inputMode="numeric"
          className="h-7 w-20 text-right tabular-nums"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            const next = Number(draft);
            if (Number.isFinite(next)) onCommit(next);
            else setDraft(String(value));
          }}
        />
        {suffix === undefined ? null : (
          <span className="text-xs text-muted-foreground">{suffix}</span>
        )}
      </span>
    </label>
  );
}

function TextField({
  label,
  hint,
  value,
  placeholder,
  multiline,
  onCommit,
  resetSignal,
}: {
  label: string;
  hint?: string;
  value: string;
  placeholder?: string;
  multiline?: boolean;
  onCommit: (next: string) => void;
  resetSignal: number;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value, resetSignal]);
  return (
    <label className="block">
      <span className="block text-sm">{label}</span>
      {hint === undefined ? null : (
        <span className="block text-xs text-muted-foreground">{hint}</span>
      )}
      {multiline === true ? (
        <textarea
          value={draft}
          placeholder={placeholder}
          rows={3}
          spellCheck={false}
          className="mt-1.5 w-full rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-xs"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => onCommit(draft)}
        />
      ) : (
        <Input
          value={draft}
          placeholder={placeholder}
          className="mt-1.5 h-7 font-mono text-xs"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => onCommit(draft)}
        />
      )}
    </label>
  );
}

const AUTO_RELIEVE_OPTIONS: Array<{ value: Config["autoRelieve"]; label: string; hint: string }> = [
  { value: "off", label: "Never", hint: "Ronda reports; you decide." },
  {
    value: "safe",
    label: "Safe only",
    hint: "Orphaned processes and abandoned headless browsers, at critical pressure.",
  },
  {
    value: "aggressive",
    label: "Aggressive",
    hint: "Also stops running work, starting one level earlier.",
  },
];

/**
 * The settings tab.
 *
 * Grouped by the question each group answers — when is this a problem, what may
 * be stopped, and how far may the guard go — rather than by setting type. The
 * ladder section lists its rungs in the order they fire, with what each one
 * costs, because "check the box that kills things" deserves to be read in
 * context rather than found on its own.
 */
export function SettingsPanel({ onChanged }: { onChanged?: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [config, setConfig] = useState<Config | null>(null);
  const [projects, setProjects] = useState<ProjectRef[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [draftReset, setDraftReset] = useState(0);
  // Sequence of config patches issued. Responses are applied only for the
  // latest patch: without this, a slow earlier failure landing after a
  // later success re-displays an error that has already recovered, and a
  // slow earlier success reverts the controls to the older saved value.
  const patchSeqRef = useRef(0);

  const loadConfig = useCallback(() => {
    rpc.call("config").then(
      (loaded) => {
        setConfig(loaded);
        setError(null);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);

  const loadProjects = useCallback(() => {
    rpc.call("projects").then(
      (result) => {
        setProjects(result.projects);
        setProjectsError(null);
      },
      // A failed project list used to be swallowed, leaving the escalation
      // select with no option for the saved project and no way to retry.
      (cause: unknown) => setProjectsError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    loadConfig();
    loadProjects();
  }, [loadConfig, loadProjects]);

  const patch = useCallback(
    (next: ConfigPatch) => {
      const seq = ++patchSeqRef.current;
      rpc.call("configSet", next).then(
        (updated) => {
          if (patchSeqRef.current !== seq) return;
          setConfig(updated);
          setError(null);
          onChanged?.();
        },
        (cause: unknown) => {
          if (patchSeqRef.current !== seq) return;
          setError(errorMessage(cause));
          // Saved config did not change, so resync every draft field back
          // to it instead of leaving unsaved text on screen.
          setDraftReset((current) => current + 1);
        },
      );
    },
    [rpc, onChanged],
  );

  if (error !== null && config === null) {
    return (
      <div className="px-4 py-6 md:px-5">
        <p className="text-sm text-destructive">{error}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-3"
          onClick={() => {
            setError(null);
            loadConfig();
            loadProjects();
          }}
        >
          Retry
        </Button>
      </div>
    );
  }
  if (config === null) {
    return <p className="px-4 py-6 text-sm text-muted-foreground md:px-5">Loading settings…</p>;
  }

  return (
    <div className="space-y-3 px-4 py-4 md:px-5">
      {error === null ? null : (
        <p className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}

      <Section
        title="When memory is a problem"
        description="Four signals are graded independently and the worst one wins, so a full-but-calm machine and an emptier-but-thrashing one are told apart."
      >
        <NumberField
          label="Minimum headroom"
          hint="Free plus reclaimable cache. The signal that matters most on a big machine."
          value={config.thresholds.minHeadroomGb}
          suffix="GB"
          onCommit={(minHeadroomGb) => patch({ thresholds: { minHeadroomGb } })}
          resetSignal={draftReset}
        />
        <NumberField
          label="Paging in"
          hint="Reading memory back off disk. Above this, the machine is already hurting."
          value={config.thresholds.swapRateMbPerMin}
          suffix="MB/min"
          onCommit={(swapRateMbPerMin) => patch({ thresholds: { swapRateMbPerMin } })}
          resetSignal={draftReset}
        />
        <NumberField
          label="Watch at"
          value={config.thresholds.watchPercent}
          suffix="% used"
          onCommit={(watchPercent) => patch({ thresholds: { watchPercent } })}
          resetSignal={draftReset}
        />
        <NumberField
          label="Warn at"
          value={config.thresholds.warnPercent}
          suffix="% used"
          onCommit={(warnPercent) => patch({ thresholds: { warnPercent } })}
          resetSignal={draftReset}
        />
        <NumberField
          label="Critical at"
          value={config.thresholds.criticalPercent}
          suffix="% used"
          onCommit={(criticalPercent) => patch({ thresholds: { criticalPercent } })}
          resetSignal={draftReset}
        />
        <NumberField
          label="Check every"
          hint="Under pressure. A healthy machine is checked six times less often, and costs only a memory read."
          value={config.sampleSeconds}
          suffix="seconds"
          onCommit={(sampleSeconds) => patch({ sampleSeconds })}
          resetSignal={draftReset}
        />
      </Section>

      <Section
        title="What may be stopped"
        description="A process is only a safe candidate when nothing can still be waiting on it: it is orphaned, or it is a headless browser idle at no CPU. Agents, editors, browsers, containers, long-lived tool services, system processes and anything unrecognised are refused by construction."
      >
        <NumberField
          label="Counts as idle after"
          hint="At effectively no CPU. A browser nothing is driving is abandoned; a dev server is not, so idle alone never makes one a safe candidate."
          value={config.idleMinutes}
          suffix="minutes"
          onCommit={(idleMinutes) => patch({ idleMinutes })}
          resetSignal={draftReset}
        />
        <TextField
          label="Protected ports"
          hint="Anything listening here is never touched, however idle. Empty by default — ports are your convention, not Ronda's."
          placeholder="3000, 5173, 8080-8090"
          value={config.protectedPorts}
          onCommit={(protectedPorts) => patch({ protectedPorts })}
          resetSignal={draftReset}
        />
        <TextField
          label="Protected processes"
          hint="One substring per line; a command line containing any of them is refused."
          placeholder={"my-long-running-job\n--keep-alive"}
          multiline
          value={config.exemptPatterns}
          onCommit={(exemptPatterns) => patch({ exemptPatterns })}
          resetSignal={draftReset}
        />
      </Section>

      <Section
        title="How far the guard may go"
        description="Rungs fire in this order, cheapest first. Each is independent; all of them are off unless you say otherwise."
      >
        <Toggle
          checked={config.throttleFleet}
          onChange={(throttleFleet) => patch({ throttleFleet })}
          label="1. Throttle BB concurrency"
          hint="Stops new threads starting. Reversible, loses nothing, and lifted automatically when pressure clears."
        />
        {config.throttleFleet ? (
          <NumberField
            label="Throttled limit"
            value={config.throttleLimit}
            suffix="threads"
            onCommit={(throttleLimit) => patch({ throttleLimit })}
            resetSignal={draftReset}
          />
        ) : null}
        {config.throttledFrom === null ? null : (
          <p className="text-xs text-muted-foreground">
            <Icon name="Info" className="mr-1 inline size-3.5 align-[-2px]" />
            Currently throttled; the previous limit was {config.throttledFrom}.
          </p>
        )}

        <Toggle
          checked={config.steerThreads}
          onChange={(steerThreads) => patch({ steerThreads })}
          label="2. Ask the hungriest threads to release memory"
          hint="Steers up to two live threads. Costs each one a turn; costs no work."
        />

        <div>
          <span className="block text-sm">3. Stop processes automatically</span>
          <span className="block text-xs text-muted-foreground">
            The first rung that destroys something.
          </span>
          <div className="mt-1.5 flex flex-wrap gap-1.5" role="group" aria-label="Stop processes automatically">
            {AUTO_RELIEVE_OPTIONS.map((option) => (
              <Button
                key={option.value}
                type="button"
                size="sm"
                variant={config.autoRelieve === option.value ? "secondary" : "ghost"}
                aria-label={`${option.label}: ${option.hint}`}
                aria-pressed={config.autoRelieve === option.value}
                onClick={() => patch({ autoRelieve: option.value })}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {AUTO_RELIEVE_OPTIONS.find((option) => option.value === config.autoRelieve)?.hint}
          </p>
        </div>

        <Toggle
          checked={config.agentEscalation}
          onChange={(agentEscalation) => patch({ agentEscalation })}
          label="4. Hand the problem to an agent"
          hint="At critical, and only when there is something it could actually do. Starts one thread, at most once every 20 minutes, and runs it unattended with full permissions so it does not stall on an approval nobody is there to give."
        />
        {config.agentEscalation ? (
          <>
            <label className="block">
              <span className="block text-sm">Escalation project</span>
              <select
                value={config.escalationProjectId ?? ""}
                onChange={(event) =>
                  patch({ escalationProjectId: event.target.value === "" ? null : event.target.value })
                }
                className="mt-1.5 h-7 w-full rounded-md border border-input bg-transparent px-2 text-xs"
              >
                <option value="">Choose a project…</option>
                {/* The select is controlled from the saved config, so the
                    saved id needs a matching option even while the project
                    list has not loaded, failed to load, or no longer
                    contains it. Without one the browser shows a blank
                    selection that diverges from the saved value. */}
                {config.escalationProjectId !== null &&
                !projects.some((project) => project.id === config.escalationProjectId) ? (
                  <option value={config.escalationProjectId}>{config.escalationProjectId}</option>
                ) : null}
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              {config.escalationProjectId === null ? (
                <span className="mt-1 block text-xs text-destructive/80">
                  Without a project the guard logs the escalation and does nothing.
                </span>
              ) : null}
            </label>
            {projectsError === null ? null : (
              <span className="flex flex-wrap items-center gap-2 text-xs text-destructive/80">
                <span>Could not load projects: {projectsError}</span>
                <button type="button" className="underline" onClick={() => loadProjects()}>
                  Retry
                </button>
              </span>
            )}
          </>
        ) : null}
      </Section>

      <p className="text-xs text-muted-foreground">
        Every automatic action is written to the Activity tab with the numbers that triggered it.
      </p>
    </div>
  );
}

export { Button };
