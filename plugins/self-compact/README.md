# self-compact

An [omp](https://github.com/can1357/oh-my-pi) extension that lets the agent compact its own context at natural breakpoints, and nudges it to do so once context usage crosses configurable soft breakpoints. Thresholds depend on the model's context window, so a 64k local model and a 1M-token model each get sensible trigger points.

Compaction itself is omp's own (`ctx.compact()`): your `compaction.methodOrder`, threshold, and automatic compaction keep working unchanged as the hard backstop.

## Tools

- `view_context` — tokens used, context window, percent, this model's soft breakpoints and `self_compact` minimum in tokens, and whether `self_compact` is currently allowed.
- `self_compact({ note_to_self })` — refuses below the minimum; otherwise ends the turn, compacts, returns the note verbatim, and omp resumes the work (`compaction.autoContinue`, default on). The note is also passed to the summarizer as additional context.

## Soft breakpoints

Each time context usage first crosses a breakpoint, the next tool result carries a one-time nudge asking the agent to `self_compact` at its next natural breakpoint. A breakpoint re-arms once usage falls back below it (after any compaction or shake).

On omp builds with `pi.setContextMarkers` (currently the [Tandem fork](https://github.com/aiguy110/oh-my-pi/tree/tandem)), the soft breakpoints and the `self_compact` minimum are also published as context markers, which ACP clients such as Tandem draw on their context usage gauge. Other omp builds skip this.

## Install

```sh
omp plugin marketplace add aiguy110/omp-plugins
omp plugin install self-compact@aiguy110
```

Restart omp sessions after installing. For automatic upgrades, set `marketplace.autoUpdate: auto` in `~/.omp/agent/config.yml`.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `thresholds` | `0: 50%, 65%, 80% / 35%; 300k: 110k, 150k, 190k / 80k` | Tiers by context window (see below). |
| `includeSubagents` | `false` | Also nudge subagents and let them call `self_compact`. |

`thresholds` is a `;`-separated list of tiers, each `<window>: <breakpoints> / <min>`:

- `<window>` is the smallest context window (in tokens: `0`, `300k`, `1m`) the tier applies to. A model uses the tier with the largest window at or below its own; the first tier must start at `0`.
- `<breakpoints>` are the soft breakpoints, comma-separated; leave empty to disable nudges for that tier.
- `<min>` is the usage below which `self_compact` refuses.
- Values are percentages of the window (`50%`, or a bare number below 100) or token counts (`120k`, `1.5m`, or a bare number of 100 and up).
- No threshold exceeds 90% of the window; larger values are capped and a warning is logged.

With the defaults:

| Window | Soft breakpoints | Minimum |
| --- | --- | --- |
| 64k | 32k, 41.6k, 51.2k | 22.4k |
| 200k | 100k, 130k, 160k | 70k |
| 300k and up (e.g. 1M) | 110k, 150k, 190k | 80k |

```sh
omp plugin config set omp-self-compact thresholds "0: 50%, 65%, 80% / 35%; 150k: 60k, 90k, 120k / 50k; 500k: 100k, 140k / 70k"
omp plugin config list omp-self-compact
```

Settings are re-read at every turn start; an invalid `thresholds` value logs a warning and uses the defaults.

## Development

```sh
bun test plugins/self-compact
omp -e ./plugins/self-compact   # load from a checkout without installing
```
