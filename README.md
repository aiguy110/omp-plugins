# omp-plugins

An omp plugin marketplace.

```sh
omp plugin marketplace add aiguy110/omp-plugins
omp plugin discover aiguy110
```

| Plugin | Description |
| --- | --- |
| [`self-compact`](plugins/self-compact) | Agent-triggered compaction at natural breakpoints, with soft-breakpoint nudges. |

To release a plugin change, bump `version` in both its `package.json` and `.omp-plugin/marketplace.json`; installs with `marketplace.autoUpdate: auto` pick it up.
