# breakpoint-compact

An [omp](https://github.com/can1357/oh-my-pi) extension that lets the agent compact its own context at natural breakpoints, and nudges it to do so once context usage crosses configurable soft breakpoints.

Compaction itself is omp's own (`ctx.compact()`): your `compaction.methodOrder`, threshold, and automatic compaction keep working unchanged as the hard backstop.

## Tools

- `view_context` — tokens used, context window, percent, soft breakpoints, and whether `self_compact` is currently allowed.
- `self_compact({ note_to_self })` — refuses below `minPercent`; otherwise ends the turn, compacts, returns the note verbatim, and omp resumes the work (`compaction.autoContinue`, default on). The note is also passed to the summarizer as additional context.

## Soft breakpoints

Each time context usage first crosses a breakpoint, the next tool result carries a one-time nudge asking the agent to `self_compact` at its next natural breakpoint. A breakpoint re-arms once usage falls back below it (after any compaction or shake).

## Install

```sh
omp plugin marketplace add aiguy110/omp-plugins
omp plugin install breakpoint-compact@aiguy110
```

Restart omp sessions after installing. For automatic upgrades, set `marketplace.autoUpdate: auto` in `~/.omp/agent/config.yml`.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `softBreakpoints` | `50,65,80` | Context-usage percentages that each nudge once per crossing. Empty disables nudges. |
| `minPercent` | `35` | `self_compact` refuses below this usage. Keep it at or below the first breakpoint. |
| `includeSubagents` | `false` | Also nudge subagents and let them call `self_compact`. |

```sh
omp plugin config set omp-breakpoint-compact softBreakpoints "40,60,75"
omp plugin config list omp-breakpoint-compact
```

Settings are re-read at every turn start.

## Development

```sh
bun test plugins/breakpoint-compact
omp -e ./plugins/breakpoint-compact   # load from a checkout without installing
```
