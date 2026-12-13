/**
 * self-compact: lets the agent compact its own context at natural
 * breakpoints, and nudges it toward doing so once usage crosses configured
 * soft breakpoints. Thresholds come from tiers keyed by the model's context
 * window. Compaction itself is omp's own (`ctx.compact()`), so the configured
 * `compaction.methodOrder`, thresholds, and auto-compaction backstop stay untouched.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
	BreakpointTracker,
	formatPercent,
	formatTokens,
	isCancelledCompactionError,
	isNoOpCompactionError,
	type ResolvedThresholds,
	render,
	resolveSettings,
	resolveThresholds,
	type SelfCompactSettings,
	WINDOW_CAP,
} from "./core";

const HANDOFF_TYPE = "self-compact-handoff";
const NUDGE_SOURCES = new Set(["self_compact", "view_context"]);

async function loadPrompts() {
	const read = (name: string) => Bun.file(path.join(import.meta.dir, "prompts", name)).text();
	const [selfCompactTool, viewContextTool, nudge, refused, started, handoff, handoffNoOp, failed, summaryContext] =
		await Promise.all([
			read("self-compact-tool.md"),
			read("view-context-tool.md"),
			read("nudge.md"),
			read("refused.md"),
			read("started.md"),
			read("handoff.md"),
			read("handoff-noop.md"),
			read("failed.md"),
			read("summary-context.md"),
		]);
	return { selfCompactTool, viewContextTool, nudge, refused, started, handoff, handoffNoOp, failed, summaryContext };
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}

/** Context usage plus the thresholds of the tier matching the current model's window. */
interface Measurement {
	tokens: number;
	contextWindow: number;
	percent: number;
	thresholds: ResolvedThresholds;
}

/** "128k (12.8%)" */
function describe(tokens: number, contextWindow: number): string {
	return `${formatTokens(tokens)} (${formatPercent((tokens / contextWindow) * 100)})`;
}

interface PendingCompaction {
	note: string;
	before: string;
}

interface ContextMarker {
	tokens: number;
	kind: string;
	label?: string;
}

/** `pi.setContextMarkers` exists only on omp builds that draw extension markers on context gauges. */
type MarkerAPI = ExtensionAPI & { setContextMarkers?: (markers: readonly ContextMarker[] | undefined) => void };

export default async function selfCompact(pi: ExtensionAPI) {
	const z = pi.zod;
	const [prompts, pkg] = await Promise.all([
		loadPrompts(),
		Bun.file(path.join(import.meta.dir, "package.json")).json() as Promise<{ name: string }>,
	]);

	let settings: SelfCompactSettings = resolveSettings(undefined).settings;
	let reportedError: string | undefined;
	const refreshSettings = async (cwd: string) => {
		try {
			const resolved = resolveSettings(await getPluginSettings(pkg.name, cwd));
			settings = resolved.settings;
			if (resolved.error && resolved.error !== reportedError) pi.logger.warn(`self-compact: ${resolved.error}`);
			reportedError = resolved.error;
		} catch (error) {
			pi.logger.warn("self-compact: failed to read plugin settings; keeping previous values", { error });
		}
	};
	await refreshSettings(process.cwd());

	const tracker = new BreakpointTracker();
	const cappedWindows = new Set<number>();
	let pending: PendingCompaction | undefined;

	const enabledFor = (ctx: ExtensionContext) => ctx.agent.kind === "main" || settings.includeSubagents;
	const measure = (ctx: ExtensionContext): Measurement | undefined => {
		const usage = ctx.getContextUsage();
		if (!usage || usage.contextWindow <= 0) return undefined;
		const thresholds = resolveThresholds(settings.tiers, usage.contextWindow);
		if (thresholds.capped && !cappedWindows.has(usage.contextWindow)) {
			cappedWindows.add(usage.contextWindow);
			pi.logger.warn(
				`self-compact: thresholds above ${WINDOW_CAP * 100}% of a ${formatTokens(usage.contextWindow)} window were capped`,
			);
		}
		return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent, thresholds };
	};

	const deliverNote = (template: string, vars: Record<string, string>, triggerTurn: boolean) => {
		pi.sendMessage(
			{ customType: HANDOFF_TYPE, content: render(template, vars), display: true },
			{ deliverAs: "nextTurn", triggerTurn },
		);
	};

	// Hosts with a context gauge (e.g. Tandem over ACP) mark this model's thresholds.
	const { setContextMarkers } = pi as MarkerAPI;
	const publishMarkers = (ctx: ExtensionContext) => {
		if (!setContextMarkers) return;
		const contextWindow = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		if (!enabledFor(ctx) || contextWindow <= 0) {
			setContextMarkers(undefined);
			return;
		}
		const { breakpoints, minTokens } = resolveThresholds(settings.tiers, contextWindow);
		const markers: ContextMarker[] = breakpoints.map(tokens => ({
			tokens,
			kind: "soft_breakpoint",
			label: "self-compact soft breakpoint",
		}));
		if (minTokens > 0) markers.unshift({ tokens: minTokens, kind: "self_compact_min", label: "self_compact allowed" });
		setContextMarkers(markers.filter(marker => marker.tokens > 0));
	};

	pi.on("session_start", async (_event, ctx) => {
		await refreshSettings(ctx.cwd);
		publishMarkers(ctx);
	});
	pi.on("turn_start", async (_event, ctx) => {
		await refreshSettings(ctx.cwd);
		publishMarkers(ctx);
	});

	pi.registerTool({
		name: "view_context",
		label: "View Context",
		description: render(prompts.viewContextTool, {}),
		parameters: z.object({}),
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const m = measure(ctx);
			if (!m) return text("Context usage is unknown for this model.");
			const report = {
				tokens: m.tokens,
				contextWindow: m.contextWindow,
				percent: Math.round(m.percent * 10) / 10,
				tierForWindowsFrom: m.thresholds.tier.minWindow,
				softBreakpointTokens: m.thresholds.breakpoints,
				selfCompactMinTokens: m.thresholds.minTokens,
				selfCompactAllowed: enabledFor(ctx) && m.tokens >= m.thresholds.minTokens,
			};
			return text(JSON.stringify(report, null, 2));
		},
	});

	pi.registerTool({
		name: "self_compact",
		label: "Self Compact",
		description: render(prompts.selfCompactTool, {}),
		parameters: z.object({
			note_to_self: z
				.string()
				.min(1)
				.describe("Handoff note returned verbatim after compaction: goal, done, state, decisions, NEXT ACTION."),
		}),
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!enabledFor(ctx)) return text("self_compact is disabled for subagents.");
			if (pending) return text("A self_compact is already in progress.");
			const m = measure(ctx);
			if (!m) return text("Not compacted: context usage is unknown for this model.");
			if (m.tokens < m.thresholds.minTokens) {
				return text(
					render(prompts.refused, {
						usage: describe(m.tokens, m.contextWindow),
						min: describe(m.thresholds.minTokens, m.contextWindow),
					}),
				);
			}

			const note = params.note_to_self.trim();
			pending = { note, before: describe(m.tokens, m.contextWindow) };
			// Not awaited: compaction aborts this very turn and waits for it to unwind.
			// The returned promise rejects on failure (and on no-ops), so it must be caught.
			ctx.compact().catch(error => {
				const current = pending;
				pending = undefined;
				if (!current) return;
				const message = error instanceof Error ? error.message : String(error);
				if (isNoOpCompactionError(message)) {
					// omp resumes the turn after a no-op; the note rides along with it.
					deliverNote(prompts.handoffNoOp, { now: current.before, note: current.note }, false);
					return;
				}
				// A user interrupt hands control back; keep the note for their next prompt.
				deliverNote(prompts.failed, { error: message, note: current.note }, !isCancelledCompactionError(message));
			});
			return text(render(prompts.started, {}));
		},
	});

	// Feed the note to the summarizer too (LLM-summary methods only; others ignore it).
	pi.on("session.compacting", async () => {
		if (!pending) return undefined;
		return { context: [render(prompts.summaryContext, { note: pending.note })] };
	});

	pi.on("session_compact", async (_event, ctx) => {
		tracker.reset();
		const current = pending;
		pending = undefined;
		if (!current) return;
		const m = measure(ctx);
		const after = m ? describe(m.tokens, m.contextWindow) : "unknown";
		// nextTurn without triggerTurn: lands in context ahead of omp's auto-continue resume.
		deliverNote(prompts.handoff, { before: current.before, after, note: current.note }, false);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (pending || NUDGE_SOURCES.has(event.toolName) || !enabledFor(ctx)) return undefined;
		const m = measure(ctx);
		if (!m) return undefined;
		const breakpoint = tracker.update(m.tokens, m.thresholds.breakpoints);
		if (breakpoint === undefined) return undefined;
		return {
			additionalContext: render(prompts.nudge, {
				usage: describe(m.tokens, m.contextWindow),
				breakpoint: formatTokens(breakpoint),
			}),
		};
	});
}
