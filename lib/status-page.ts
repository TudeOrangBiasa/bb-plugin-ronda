/**
 * Read-only status page for service monitors, rendered server-side to a
 * single self-contained HTML document: inline <style> only, no scripts,
 * no external assets, nothing fetched from the network.
 *
 * Monitor names and URLs are user input, so every interpolated value is
 * HTML-escaped before it reaches the page. A monitor named
 * `<script>alert(1)</script>` renders as inert text.
 *
 * Overall state derivation (documented choice):
 * - "down" when any monitor's derived state is down.
 * - otherwise "degraded" when any monitor is pending or paused (not
 *   confirmed up), including the all-pending case.
 * - otherwise "up", including the zero-monitors case (nothing to be down).
 */
import type { MonitorState, MonitorWithUptime } from "./contract";

export type StatusOverallState = "up" | "degraded" | "down";

export function statusOverallState(
  monitors: readonly Pick<MonitorWithUptime, "state">[],
): StatusOverallState {
  if (monitors.some((monitor) => monitor.state === "down")) return "down";
  if (monitors.some((monitor) => monitor.state === "pending" || monitor.state === "paused")) {
    return "degraded";
  }
  return "up";
}

/** Escape a value for HTML text and attribute contexts. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatChecked(atMs: number | null): string {
  return atMs === null ? "never" : new Date(atMs).toISOString();
}

function formatLatency(latencyMs: number | null): string {
  return latencyMs === null ? "n/a" : `${latencyMs} ms`;
}

function formatUptime(uptime24h: number | null): string {
  return uptime24h === null ? "n/a" : `${uptime24h}%`;
}

const STATE_LABEL: Record<MonitorState, string> = {
  up: "Up",
  down: "Down",
  pending: "Pending",
  paused: "Paused",
};

/** Render the status page for the given monitors at `generatedAtMs`. */
export function renderStatusPage(
  monitors: readonly MonitorWithUptime[],
  generatedAtMs: number,
): string {
  const overall = statusOverallState(monitors);
  const rows =
    monitors.length === 0
      ? `<p>No service monitors configured.</p>`
      : [
          `<table>`,
          `<thead><tr><th>Monitor</th><th>State</th><th>Last checked</th><th>Latency</th><th>Uptime 24h</th></tr></thead>`,
          `<tbody>`,
          ...monitors.map((entry) => {
            const name = escapeHtml(entry.monitor.name);
            const url = escapeHtml(entry.monitor.url);
            const state = escapeHtml(entry.state);
            const label = escapeHtml(STATE_LABEL[entry.state]);
            const checked = escapeHtml(formatChecked(entry.lastCheckedAtMs));
            const latency = escapeHtml(formatLatency(entry.lastLatencyMs));
            const uptime = escapeHtml(formatUptime(entry.uptime24h));
            return `<tr><td><span class="name">${name}</span> <span class="url">${url}</span></td><td><span class="badge state-${state}">${label}</span></td><td>${checked}</td><td>${latency}</td><td>${uptime}</td></tr>`;
          }),
          `</tbody>`,
          `</table>`,
        ].join("\n");

  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>Ronda status</title>`,
    `<style>`,
    `body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:56rem;padding:0 1rem;color:#111;background:#fafafa}`,
    `table{border-collapse:collapse;width:100%;background:#fff}`,
    `th,td{border:1px solid #ddd;padding:.5rem .75rem;text-align:left;vertical-align:top}`,
    `.url{color:#666;font-size:.85em}`,
    `.badge{font-weight:600}`,
    `.state-up{color:#137333}.state-down{color:#b3261e}.state-pending,.state-paused{color:#8a6d00}`,
    `.overall-down{color:#b3261e}.overall-degraded{color:#8a6d00}.overall-up{color:#137333}`,
    `</style>`,
    `</head>`,
    `<body>`,
    `<h1>Ronda status</h1>`,
    `<p>Overall: <span class="overall-${escapeHtml(overall)}">${escapeHtml(overall)}</span></p>`,
    rows,
    `<p>Generated ${escapeHtml(new Date(generatedAtMs).toISOString())}</p>`,
    `</body>`,
    `</html>`,
    ``,
  ].join("\n");
}
