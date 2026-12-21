# Credits

Ronda (`bb-plugin-ronda`) is a renamed and extended fork of
[bb-plugin-ballast](https://github.com/braedonsaunders/bb-plugin-ballast) by
Braedon Saunders, used under the MIT license in [LICENSE](LICENSE). The
original plugin was briefly installed as Observe before this rename.

Upstream provided the core idea and implementation: memory pressure grading,
per-thread attribution, the relief ladder, safe process classification, and
the Go core.

Changes in this repository:

- Renamed the plugin and package to Ronda (`bb-plugin-ronda`).
- Added CPU, GPU, temperature, disk, network, and history telemetry.
- Added the declarative UI spec renderer and dashboard tabs.
- Added HTTP service monitors, Prometheus exposition, and the status page.
- Added multi-machine switching and the packed host binary extraction path.
- Renamed agent tools to `ronda_status`, `ronda_plan`, and `ronda_relieve` and
  renamed CLI commands to `bb ronda`.
