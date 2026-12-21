## Know what is holding the machine before it starts paging

Ronda reads physical memory the way Activity Monitor does, attributes usage to
process trees and BB threads, and samples CPU, GPU, temperatures, disk, and
network over time. Its dashboard shows pressure in plain terms and keeps a
history you can inspect.

## Shed load in cost order

A four-rung ladder keeps intervention proportional: throttle BB concurrency,
ask running threads to release memory, stop disposable processes, or hand the
plan to an agent. Every rung is off until you turn it on, and the guard logs
what it did and why. Processes are targets only when they are headless
browsers, dev servers, test runners, or build tools with nothing waiting on
them.

## Monitor services and export metrics

User-defined HTTP(S) monitors track state, latency, and 24-hour uptime. A
token-protected Prometheus endpoint exports memory, CPU, temperature, GPU, and
monitor series, and a read-only status page serves local operators. The panel
can also switch between the local machine and enrolled BB hosts.

## Requirements

macOS or Linux. No account or external service. Swap, compression, GPU, and
kernel pressure fields are read where the platform exposes them. See the
repository README for the CLI, agent tools, settings, and development setup.
