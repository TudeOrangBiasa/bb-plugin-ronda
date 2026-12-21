// Ronda service monitors (Phase 2): user-defined HTTP(S) targets the
// local guard probes on an interval. Local-host probes only: when a remote
// machine is selected this panel is read-only, mirroring the Relief tab.
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { toneText } from "@/lib/ui";
import { GenuiRenderer } from "@/components/genui-renderer";
import type { UiAction, UiNode } from "@/lib/ui-spec";
import type { MonitorStripPoint, MonitorWithUptime } from "@/lib/contract";

/**
 * Local view type: the backend worker is adding `strip90` (90 daily buckets)
 * to the monitorsList payload additively. Declaring it optional here keeps
 * this panel typecorrect and rendering against both the old payload (no
 * strip90: the 90d strip is simply not rendered) and the new one, without
 * editing lib/contract.ts from this slice.
 */
type MonitorView = MonitorWithUptime & { strip90?: MonitorStripPoint[] };

type MonitorDraft = {
  name: string;
  url: string;
  intervalSec: number;
  expectedMin: number;
  expectedMax: number;
  timeoutSec: number;
};
import type { rpcContract } from "../server";

const SERVICES_POLL_MS = 30_000;

/**
 * Clone a monitor card spec dropping the buttons `remove` rejects. The shell
 * uses this to hide Pause while editing and Edit/Pause while a delete
 * confirmation is open, exactly as the old handwritten MonitorCard did; the
 * spec itself is a snapshot and knows nothing about shell state.
 */
function filterMonitorButtons(node: UiNode, remove: (action: UiAction) => boolean): UiNode {
  if (node.kind === "card" || node.kind === "row" || node.kind === "stack") {
    return {
      ...node,
      children: node.children
        .map((child) => filterMonitorButtons(child, remove))
        .filter((child) => !(child.kind === "button" && remove(child.action))),
    };
  }
  return node;
}

/**
 * The monitor a spec card belongs to, read from its toggle/edit button
 * actions. Matching by monitorId (not by position or title) keeps cards
 * aligned when the builder orders by state or prepends diagnostic cards.
 */
function specCardMonitorId(node: UiNode): number | null {
  if (node.kind === "card" || node.kind === "row" || node.kind === "stack") {
    for (const child of node.children) {
      const found = specCardMonitorId(child);
      if (found !== null) return found;
    }
    return null;
  }
  if (
    node.kind === "button" &&
    (node.action.type === "monitor-toggle" || node.action.type === "monitor-edit")
  ) {
    return node.action.monitorId;
  }
  return null;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Inline edit form for one monitor. Rendered only while editing, so its
 * draft state mounts fresh from the monitor each time the form opens and no
 * sync effect is needed when another monitor was edited before.
 */
function MonitorEditForm({
  view,
  busy,
  errorText,
  onCancel,
  onSave,
  onDirty,
}: {
  view: MonitorView;
  busy: boolean;
  errorText: string | null;
  onCancel: () => void;
  onSave: (draft: MonitorDraft) => void;
  onDirty: () => void;
}) {
  const { monitor } = view;
  const idPrefix = `ronda-monitor-edit-${monitor.id}`;
  const [name, setName] = useState(monitor.name);
  const [url, setUrl] = useState(monitor.url);
  const [intervalDraft, setIntervalDraft] = useState(String(monitor.intervalSec));
  const [expectedMinDraft, setExpectedMinDraft] = useState(String(monitor.expectedMin));
  const [expectedMaxDraft, setExpectedMaxDraft] = useState(String(monitor.expectedMax));
  const [timeoutDraft, setTimeoutDraft] = useState(String(monitor.timeoutSec));
  const [localError, setLocalError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const intervalSec = Number(intervalDraft);
    const expectedMin = Number(expectedMinDraft);
    const expectedMax = Number(expectedMaxDraft);
    const timeoutSec = Number(timeoutDraft);
    if (
      ![intervalSec, expectedMin, expectedMax, timeoutSec].every((value) => Number.isFinite(value))
    ) {
      setLocalError("Interval, expected status, and timeout must be numbers.");
      return;
    }
    setLocalError(null);
    onSave({
      name: name.trim(),
      url: url.trim(),
      intervalSec: Math.round(intervalSec),
      expectedMin: Math.round(expectedMin),
      expectedMax: Math.round(expectedMax),
      timeoutSec: Math.round(timeoutSec),
    });
  };

  // Editing any field supersedes the last validation/server error: the text
  // described the previous draft, so keeping it visible while the user fixes
  // the draft is exactly the sticky-error bug. Resubmitting re-derives it.
  const changed =
    (apply: (value: string) => void) =>
    (event: ChangeEvent<HTMLInputElement>) => {
      apply(event.target.value);
      setLocalError(null);
      onDirty();
    };

  const labelClass = "block text-xs font-medium text-muted-foreground";
  const inputClass = "mt-1 h-8";
  const shownError = localError ?? errorText;

  return (
    <form onSubmit={submit} className="mt-3 space-y-3 border-t border-border pt-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_1.4fr]">
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-name`}>
            Name
          </label>
          <Input
            id={`${idPrefix}-name`}
            value={name}
            className={inputClass}
            onChange={changed(setName)}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-url`}>
            URL
          </label>
          <Input
            id={`${idPrefix}-url`}
            value={url}
            inputMode="url"
            autoCapitalize="off"
            spellCheck={false}
            className={inputClass}
            onChange={changed(setUrl)}
          />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-interval`}>
            Interval (seconds)
          </label>
          <Input
            id={`${idPrefix}-interval`}
            value={intervalDraft}
            inputMode="numeric"
            className={cn(inputClass, "tabular-nums")}
            onChange={changed(setIntervalDraft)}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-expected-min`}>
            Expected min status
          </label>
          <Input
            id={`${idPrefix}-expected-min`}
            value={expectedMinDraft}
            inputMode="numeric"
            className={cn(inputClass, "tabular-nums")}
            onChange={changed(setExpectedMinDraft)}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-expected-max`}>
            Expected max status
          </label>
          <Input
            id={`${idPrefix}-expected-max`}
            value={expectedMaxDraft}
            inputMode="numeric"
            className={cn(inputClass, "tabular-nums")}
            onChange={changed(setExpectedMaxDraft)}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor={`${idPrefix}-timeout`}>
            Timeout (seconds)
          </label>
          <Input
            id={`${idPrefix}-timeout`}
            value={timeoutDraft}
            inputMode="numeric"
            className={cn(inputClass, "tabular-nums")}
            onChange={changed(setTimeoutDraft)}
          />
        </div>
      </div>
      {shownError === null ? null : (
        <p className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">
          {shownError}
        </p>
      )}
      <div className="flex items-center gap-1.5">
        <Button
          type="submit"
          size="sm"
          disabled={busy}
          aria-label={`Save changes to ${monitor.name}`}
        >
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          aria-label={`Cancel editing ${monitor.name}`}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function ServicesPanel({
  isRemote,
  machineName,
}: {
  isRemote: boolean;
  machineName?: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [monitors, setMonitors] = useState<MonitorView[]>([]);
  const [spec, setSpec] = useState<UiNode | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Failures of the per-monitor actions (toggle, delete, diagnose) used to
  // share loadError with the poll, so they were only cleared incidentally
  // when a later monitorsList poll happened to succeed, and a successful
  // diagnose (which triggers no poll) never cleared one at all. They now
  // have their own state, cleared when the action is retried or succeeds.
  const [actionError, setActionError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [intervalDraft, setIntervalDraft] = useState("60");
  const [expectedMinDraft, setExpectedMinDraft] = useState("200");
  const [expectedMaxDraft, setExpectedMaxDraft] = useState("399");
  const [formError, setFormError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [diagnoseBusy, setDiagnoseBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (isRemote) return;
    // Both halves of a load cycle settle together before loadError moves.
    // Settling them independently let a monitorsList success clear an error
    // that the same cycle's uiSpec failure then re-set (and a uiSpec success
    // never cleared its own failure: clearing depended on the sibling call
    // happening to land afterwards).
    Promise.allSettled([
      rpc.call("monitorsList", {}),
      // Monitor cards are spec-rendered; the handwritten shell keeps the add
      // form, the edit form, and the two-step delete confirm around them.
      rpc.call("uiSpec", { tab: "services" }),
    ]).then(([monitorsResult, specResult]) => {
      if (monitorsResult.status === "fulfilled") {
        // Defensive: strip90 is additive on the payload and not yet in the
        // contract type, hence the local MonitorView intersection above.
        setMonitors(monitorsResult.value.monitors as MonitorView[]);
      }
      if (specResult.status === "fulfilled") {
        setSpec(specResult.value.spec);
      }
      if (monitorsResult.status === "fulfilled" && specResult.status === "fulfilled") {
        setLoadError(null);
      } else if (monitorsResult.status === "rejected") {
        setLoadError(errorMessage(monitorsResult.reason));
      } else if (specResult.status === "rejected") {
        setLoadError(errorMessage(specResult.reason));
      }
    });
  }, [rpc, isRemote]);

  useEffect(() => {
    load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, SERVICES_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  useRealtime("pressure", load);

  // The panel stays mounted across a machine switch (only the tab unmounts
  // it), so per-monitor UI state and errors from the local view would
  // otherwise resurface unchanged when switching back. Reset them on entry
  // to the remote view; the local load that follows clears data errors.
  useEffect(() => {
    if (!isRemote) return;
    setLoadError(null);
    setActionError(null);
    setFormError(null);
    setAdding(false);
    setBusyId(null);
    setDiagnoseBusy(false);
    setConfirmDeleteId(null);
    setEditingId(null);
    setEditError(null);
  }, [isRemote]);

  // A monitor can disappear from the polled list without this panel deleting
  // it (deleted elsewhere, or the list changed under an open form). Editing
  // or confirming-delete state pointing at a vanished id must not linger:
  // its error text would reappear for a later monitor reusing the slot.
  useEffect(() => {
    const exists = (id: number) => monitors.some((view) => view.monitor.id === id);
    if (editingId !== null && !exists(editingId)) {
      setEditingId(null);
      setEditError(null);
    }
    if (confirmDeleteId !== null && !exists(confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
    if (busyId !== null && !exists(busyId)) {
      setBusyId(null);
    }
    // A save that fails after its monitor vanished (or its form closed)
    // would otherwise leave an editError no form is open to show or clear.
    if (editingId === null && editError !== null) {
      setEditError(null);
    }
  }, [monitors, editingId, confirmDeleteId, busyId, editError]);

  if (isRemote) {
    return (
      <div className="px-4 pt-4 md:px-5">
        <Card className="p-4">
          <p className="max-w-md text-sm text-muted-foreground">
            Service monitors are probes that run on this machine, so they are read-only while{" "}
            {machineName ?? "another machine"} is selected. Switch back to This machine to add,
            pause, or delete monitors.
          </p>
        </Card>
      </div>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const intervalSec = Number(intervalDraft);
    const expectedMin = Number(expectedMinDraft);
    const expectedMax = Number(expectedMaxDraft);
    if (!Number.isFinite(intervalSec)) {
      setFormError("Interval must be a number of seconds (minimum 30).");
      return;
    }
    if (!Number.isFinite(expectedMin) || !Number.isFinite(expectedMax)) {
      setFormError("Expected status range must be two numbers (for example 200 to 399).");
      return;
    }
    setAdding(true);
    setFormError(null);
    rpc
      .call("monitorsUpsert", {
        name: name.trim(),
        url: url.trim(),
        intervalSec: Math.round(intervalSec),
        expectedMin: Math.round(expectedMin),
        expectedMax: Math.round(expectedMax),
      })
      .then(
        () => {
          setName("");
          setUrl("");
          setAdding(false);
          load();
        },
        (cause: unknown) => {
          setAdding(false);
          setFormError(errorMessage(cause));
        },
      );
  };

  const toggleEdit = (id: number) => {
    setConfirmDeleteId(null);
    setEditError(null);
    setEditingId((current) => (current === id ? null : id));
  };

  const saveEdit = (view: MonitorView, draft: MonitorDraft) => {
    setBusyId(view.monitor.id);
    setEditError(null);
    rpc.call("monitorsUpsert", { id: view.monitor.id, ...draft }).then(
      () => {
        setBusyId(null);
        setEditingId(null);
        setEditError(null);
        load();
      },
      (cause: unknown) => {
        setBusyId(null);
        setEditError(errorMessage(cause));
      },
    );
  };

  // The only actions a services spec can carry. Toggle goes through the
  // existing monitorsToggle RPC and refreshes both data and spec; edit opens
  // the existing handwritten edit form below that monitor's card.
  const handleSpecAction = (action: UiAction) => {
    if (action.type === "monitor-toggle") {
      setBusyId(action.monitorId);
      setActionError(null);
      rpc.call("monitorsToggle", { id: action.monitorId, enabled: action.enabled }).then(
        () => {
          setBusyId(null);
          setActionError(null);
          load();
        },
        (cause: unknown) => {
          setBusyId(null);
          setActionError(errorMessage(cause));
        },
      );
      return;
    }
    if (action.type === "monitor-edit") {
      toggleEdit(action.monitorId);
      return;
    }
    if (action.type === "diagnose") {
      setDiagnoseBusy(true);
      setActionError(null);
      rpc.call("escalate", { note: action.topic }).then(
        () => {
          setDiagnoseBusy(false);
          // Diagnose triggers no reload, so this clear is its only recovery
          // path from a previous action failure shown in the same banner.
          setActionError(null);
        },
        (cause: unknown) => {
          setDiagnoseBusy(false);
          setActionError(errorMessage(cause));
        },
      );
      return;
    }
    if (action.type === "refresh") load();
  };

  const remove = (id: number) => {
    setBusyId(id);
    setActionError(null);
    rpc.call("monitorsDelete", { id }).then(
      () => {
        setBusyId(null);
        setActionError(null);
        setConfirmDeleteId((current) => (current === id ? null : current));
        setEditingId((current) => (current === id ? null : current));
        setEditError(null);
        load();
      },
      (cause: unknown) => {
        setBusyId(null);
        setActionError(errorMessage(cause));
      },
    );
  };

  const downCount = monitors.filter((view) => view.state === "down").length;
  // An action failure is fresher and more specific than a poll failure, so
  // it takes the single banner slot while it is present.
  const bannerError = actionError ?? loadError;

  return (
    <div className="space-y-3 px-4 py-4 md:px-5">
      {bannerError === null ? null : (
        <p className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">
          {bannerError}
        </p>
      )}

      <Card className="p-4">
        <form onSubmit={submit} className="space-y-3">
          <h3 className="text-sm font-medium">Add monitor</h3>
          <div className="grid items-end gap-3 sm:grid-cols-[1fr_1.4fr_7rem_6rem_6rem_auto]">
            <div>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="ronda-monitor-name">
                Name
              </label>
              <Input
                id="ronda-monitor-name"
                value={name}
                placeholder="Homelab health"
                className="mt-1 h-8"
                onChange={(event) => {
                  setName(event.target.value);
                  setFormError(null);
                }}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="ronda-monitor-url">
                URL
              </label>
              <Input
                id="ronda-monitor-url"
                value={url}
                placeholder="https://nas.local/health"
                inputMode="url"
                autoCapitalize="off"
                spellCheck={false}
                className="mt-1 h-8"
                onChange={(event) => {
                  setUrl(event.target.value);
                  setFormError(null);
                }}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="ronda-monitor-interval">
                Interval (seconds)
              </label>
              <Input
                id="ronda-monitor-interval"
                value={intervalDraft}
                inputMode="numeric"
                className="mt-1 h-8 tabular-nums"
                onChange={(event) => {
                  setIntervalDraft(event.target.value);
                  setFormError(null);
                }}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="ronda-monitor-expected-min">
                Expected min status
              </label>
              <Input
                id="ronda-monitor-expected-min"
                value={expectedMinDraft}
                inputMode="numeric"
                className="mt-1 h-8 tabular-nums"
                onChange={(event) => {
                  setExpectedMinDraft(event.target.value);
                  setFormError(null);
                }}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-muted-foreground" htmlFor="ronda-monitor-expected-max">
                Expected max status
              </label>
              <Input
                id="ronda-monitor-expected-max"
                value={expectedMaxDraft}
                inputMode="numeric"
                className="mt-1 h-8 tabular-nums"
                onChange={(event) => {
                  setExpectedMaxDraft(event.target.value);
                  setFormError(null);
                }}
              />
            </div>
            <Button type="submit" size="sm" disabled={adding} aria-label="Add monitor">
              {adding ? "Adding…" : "Add monitor"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Probed from this machine every interval (minimum 30s). A service counts as up when its
            status falls inside your expected range (default 200 to 399).
          </p>
          {formError === null ? null : (
            <p className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">
              {formError}
            </p>
          )}
        </form>
      </Card>

      {spec === null ? (
        <p className="px-1 text-sm text-muted-foreground">Loading monitors…</p>
      ) : monitors.length === 0 ? (
        <GenuiRenderer spec={spec} bare onAction={handleSpecAction} />
      ) : (
        <>
          {spec.kind === "stack"
            ? spec.children
                .filter((child) => child.kind === "card" && specCardMonitorId(child) === null)
                .map((child, index) => (
                  <GenuiRenderer
                    key={`spec-extra-${index}`}
                    spec={child}
                    bare
                    onAction={handleSpecAction}
                    disabledForAction={(action) => action.type === "diagnose" && diagnoseBusy}
                  />
                ))
            : null}
          <div className="flex items-baseline justify-between gap-2 px-1">
            <h2 className="text-sm font-medium">Monitors</h2>
            {downCount > 0 ? (
              <span className={cn("text-xs tabular-nums", toneText.critical)}>{downCount} down</span>
            ) : null}
          </div>
          {monitors.map((view, index) => {
            const id = view.monitor.id;
            const editing = editingId === id;
            const confirmingDelete = confirmDeleteId === id;
            const cardNode =
              spec.kind === "stack"
                ? spec.children.find(
                    (child) => child.kind === "card" && specCardMonitorId(child) === id,
                  )
                : undefined;
            const filtered =
              cardNode === undefined
                ? undefined
                : filterMonitorButtons(cardNode, (action) =>
                    (action.type === "monitor-toggle" || action.type === "monitor-edit") &&
                    action.monitorId === id &&
                    ((editing && action.type === "monitor-toggle") || confirmingDelete),
                  );
            return (
              <div key={id} className="space-y-2">
                {filtered !== undefined ? (
                  <GenuiRenderer
                    spec={filtered}
                    bare
                    onAction={handleSpecAction}
                    disabledForAction={(action) =>
                      busyId !== null &&
                      (action.type === "monitor-toggle" || action.type === "monitor-edit") &&
                      action.monitorId === busyId
                    }
                  />
                ) : null}
                {editing ? (
                  <Card className="p-4">
                    <MonitorEditForm
                      key={view.monitor.id}
                      view={view}
                      busy={busyId === id}
                      errorText={editError}
                      onCancel={() => toggleEdit(id)}
                      onSave={(draft) => saveEdit(view, draft)}
                      onDirty={() => setEditError(null)}
                    />
                  </Card>
                ) : null}
                {confirmingDelete ? (
                  <Card className="p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm">Delete {view.monitor.name}?</span>
                      <span className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={busyId === id}
                          aria-label={`Confirm delete ${view.monitor.name}`}
                          onClick={() => remove(id)}
                        >
                          Confirm delete
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busyId === id}
                          aria-label={`Cancel delete ${view.monitor.name}`}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                      </span>
                    </div>
                  </Card>
                ) : editing ? null : (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busyId === id}
                      aria-label={`Delete ${view.monitor.name}`}
                      onClick={() => setConfirmDeleteId(id)}
                    >
                      Delete
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
