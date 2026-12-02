/**
 * breakpoint-compact: lets the agent compact its own context at natural
 * breakpoints, and nudges it toward doing so once usage crosses configured
 * soft breakpoints. Compaction itself is omp's own (`ctx.compact()`), so the
 * configured `compaction.methodOrder`, thresholds, and auto-compaction backstop
 * stay untouched.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
	type BreakpointSettings,
	BreakpointTracker,
	formatPercent,
	isCancelledCompactionError,
	isNoOpCompactionError,
	render,
	resolveSettings,
} from "./core";

const HANDOFF_TYPE = "breakpoint-compact-handoff";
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

interface PendingCompaction {
	note: string;
	beforePercent: number;
}

export default async function breakpointCompact(pi: ExtensionAPI) {
	const z = pi.zod;
	const [prompts, pkg] = await Promise.all([
		loadPrompts(),
		Bun.file(path.join(import.meta.dir, "package.json")).json() as Promise<{ name: string }>,
	]);

	let settings: BreakpointSettings = resolveSettings(undefined);
	const refreshSettings = async (cwd: string) => {
		try {
			settings = resolveSettings(await getPluginSettings(pkg.name, cwd));
		} catch (error) {
			pi.logger.warn("breakpoint-compact: failed to read plugin settings; using defaults", { error });
		}
	};
	// Prime from the process cwd so the tool description shows the configured minimum.
	await refreshSettings(process.cwd());

	const tracker = new BreakpointTracker();
	let pending: PendingCompaction | undefined;

	const enabledFor = (ctx: ExtensionContext) => ctx.agent.kind === "main" || settings.includeSubagents;
	const usagePercent = (ctx: ExtensionContext): number | undefined => {
		const usage = ctx.getContextUsage();
		return usage && usage.contextWindow > 0 ? usage.percent : undefined;
	};

	const deliverNote = (template: string, vars: Record<string, string>, triggerTurn: boolean) => {
		pi.sendMessage(
			{ customType: HANDOFF_TYPE, content: render(template, vars), display: true },
			{ deliverAs: "nextTurn", triggerTurn },
		);
	};

	pi.on("session_start", async (_event, ctx) => {
		await refreshSettings(ctx.cwd);
	});
	pi.on("turn_start", async (_event, ctx) => {
		await refreshSettings(ctx.cwd);
	});

	pi.registerTool({
		name: "view_context",
		label: "View Context",
		description: render(prompts.viewContextTool, {}),
		parameters: z.object({}),
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const usage = ctx.getContextUsage();
			const report = {
				tokens: usage?.tokens ?? null,
				contextWindow: usage?.contextWindow ?? null,
				percent: usage && usage.contextWindow > 0 ? Math.round(usage.percent * 10) / 10 : null,
				softBreakpoints: settings.softBreakpoints,
				selfCompactMinPercent: settings.minPercent,
				selfCompactAllowed:
					enabledFor(ctx) && usage !== undefined && usage.contextWindow > 0 && usage.percent >= settings.minPercent,
			};
			return text(JSON.stringify(report, null, 2));
		},
	});

	pi.registerTool({
		name: "self_compact",
		label: "Self Compact",
		description: render(prompts.selfCompactTool, { minPercent: settings.minPercent }),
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
			const percent = usagePercent(ctx);
			if (percent === undefined) return text("Not compacted: context usage is unknown for this model.");
			if (percent < settings.minPercent) {
				return text(render(prompts.refused, { percent: formatPercent(percent), minPercent: settings.minPercent }));
			}

			const note = params.note_to_self.trim();
			pending = { note, beforePercent: percent };
			// Not awaited: compaction aborts this very turn and waits for it to unwind.
			// The returned promise rejects on failure (and on no-ops), so it must be caught.
			ctx.compact().catch(error => {
				const current = pending;
				pending = undefined;
				if (!current) return;
				const message = error instanceof Error ? error.message : String(error);
				if (isNoOpCompactionError(message)) {
					// omp resumes the turn after a no-op; the note rides along with it.
					const now = formatPercent(usagePercent(ctx) ?? current.beforePercent);
					deliverNote(prompts.handoffNoOp, { now, note: current.note }, false);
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
		const after = formatPercent(usagePercent(ctx) ?? 0);
		// nextTurn without triggerTurn: lands in context ahead of omp's auto-continue resume.
		deliverNote(prompts.handoff, { before: formatPercent(current.beforePercent), after, note: current.note }, false);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (pending || NUDGE_SOURCES.has(event.toolName) || !enabledFor(ctx)) return undefined;
		const percent = usagePercent(ctx);
		if (percent === undefined) return undefined;
		const breakpoint = tracker.update(percent, settings.softBreakpoints);
		if (breakpoint === undefined) return undefined;
		return { additionalContext: render(prompts.nudge, { percent: formatPercent(percent), breakpoint }) };
	});
}
