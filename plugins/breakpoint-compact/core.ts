/**
 * Pure logic for breakpoint-compact: settings resolution, breakpoint tracking,
 * and template rendering. No omp imports, so it is testable in isolation.
 */

export interface BreakpointSettings {
	/** Ascending, de-duplicated context-usage percentages (0 < p < 100) that trigger a one-time nudge. */
	softBreakpoints: number[];
	/** `self_compact` refuses below this context-usage percentage. */
	minPercent: number;
	/** Whether subagents get nudges and may call `self_compact`. */
	includeSubagents: boolean;
}

export const DEFAULT_SETTINGS: BreakpointSettings = {
	softBreakpoints: [50, 65, 80],
	minPercent: 35,
	includeSubagents: false,
};

/** Parses "50, 65,80" into [50, 65, 80]; drops entries outside (0, 100) and non-numbers. */
export function parseBreakpoints(value: unknown): number[] | undefined {
	let parts: unknown[];
	if (Array.isArray(value)) parts = value;
	else if (typeof value === "string") parts = value.split(/[\s,]+/).filter(Boolean);
	else if (typeof value === "number") parts = [value];
	else return undefined;
	const out = new Set<number>();
	for (const part of parts) {
		const n = typeof part === "number" ? part : Number(part);
		if (Number.isFinite(n) && n > 0 && n < 100) out.add(n);
	}
	return [...out].sort((a, b) => a - b);
}

function toNumber(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
	return Number.isFinite(n) ? n : undefined;
}

function toBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") return ["true", "yes", "1"].includes(value.trim().toLowerCase());
	return undefined;
}

/** Applies plugin-settings values over defaults; invalid values fall back to the default. */
export function resolveSettings(raw: Record<string, unknown> | undefined): BreakpointSettings {
	const breakpoints = parseBreakpoints(raw?.softBreakpoints);
	const minPercent = toNumber(raw?.minPercent);
	return {
		softBreakpoints: breakpoints ?? DEFAULT_SETTINGS.softBreakpoints,
		minPercent:
			minPercent !== undefined && minPercent >= 0 && minPercent < 100 ? minPercent : DEFAULT_SETTINGS.minPercent,
		includeSubagents: toBoolean(raw?.includeSubagents) ?? DEFAULT_SETTINGS.includeSubagents,
	};
}

/**
 * Tracks which soft breakpoints already produced a nudge.
 *
 * Each breakpoint fires once per crossing. A breakpoint re-arms when usage
 * drops back below it (compaction, shake, pruning), so the next climb nudges again.
 */
export class BreakpointTracker {
	#fired = new Set<number>();

	/** Returns the highest newly crossed breakpoint, or undefined when nothing new was crossed. */
	update(percent: number, breakpoints: readonly number[]): number | undefined {
		for (const b of this.#fired) if (b > percent) this.#fired.delete(b);
		let hit: number | undefined;
		for (const b of breakpoints) {
			if (b > percent) break;
			if (this.#fired.has(b)) continue;
			this.#fired.add(b);
			hit = b;
		}
		return hit;
	}

	reset(): void {
		this.#fired.clear();
	}
}

/** Replaces `{{name}}` placeholders; unknown names render empty. */
export function render(template: string, vars: Record<string, string | number>): string {
	return template
		.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
			const value = vars[name];
			return value === undefined ? "" : String(value);
		})
		.trim();
}

/** Compaction rejections that make no history change; omp still resumes the turn after them. */
export function isNoOpCompactionError(message: string): boolean {
	return /nothing to compact|already compacted/i.test(message);
}

/** Compaction errors caused by an interrupt; the user owns what happens next. */
export function isCancelledCompactionError(message: string): boolean {
	return /cancel|abort/i.test(message);
}

export function formatPercent(percent: number): string {
	return `${Math.round(percent * 10) / 10}%`;
}
