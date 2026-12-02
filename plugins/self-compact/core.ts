/**
 * Pure logic for self-compact: threshold tiers, breakpoint tracking, and
 * template rendering. No omp imports, so it is testable in isolation.
 */

/** A threshold: a share of the context window, or an absolute token count. */
export type Amount = { kind: "percent"; value: number } | { kind: "tokens"; value: number };

/** Thresholds for every model whose context window is at least `minWindow` tokens (until the next tier). */
export interface Tier {
	minWindow: number;
	breakpoints: Amount[];
	min: Amount;
}

export interface SelfCompactSettings {
	/** Ascending by `minWindow`; the first tier always starts at 0. */
	tiers: Tier[];
	/** Whether subagents get nudges and may call `self_compact`. */
	includeSubagents: boolean;
}

/** Thresholds resolved for one context window, in tokens. */
export interface ResolvedThresholds {
	tier: Tier;
	/** Ascending, de-duplicated soft breakpoints. */
	breakpoints: number[];
	/** `self_compact` refuses below this many tokens. */
	minTokens: number;
	/** True when some threshold exceeded the window cap and was lowered to it. */
	capped: boolean;
}

/** No threshold may sit above this share of the window; omp's own auto-compaction owns the rest. */
export const WINDOW_CAP = 0.9;

export const DEFAULT_THRESHOLDS = "0: 50%, 65%, 80% / 35%; 300k: 110k, 150k, 190k / 80k";

/**
 * Parses `50%`, `120k`, `1.5m`, `40000`, or a bare `50`.
 * Bare numbers below 100 are percentages; 100 and above are tokens.
 */
export function parseAmount(raw: string): Amount | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*(%|k|m)?$/i.exec(raw.trim());
	if (!match) return undefined;
	const n = Number(match[1]);
	const unit = match[2]?.toLowerCase();
	if (unit === "%" || (unit === undefined && n < 100)) {
		return n > 0 && n < 100 ? { kind: "percent", value: n } : undefined;
	}
	const tokens = Math.round(unit === "k" ? n * 1_000 : unit === "m" ? n * 1_000_000 : n);
	return tokens > 0 ? { kind: "tokens", value: tokens } : undefined;
}

/** Parses a tier's window floor: always a token count (`0`, `300k`, `1m`, `64000`). */
function parseWindow(raw: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*(k|m)?$/i.exec(raw.trim());
	if (!match) return undefined;
	const n = Number(match[1]);
	const unit = match[2]?.toLowerCase();
	return Math.round(unit === "k" ? n * 1_000 : unit === "m" ? n * 1_000_000 : n);
}

/**
 * Parses `"<minWindow>: <breakpoint>, ... / <min>; ..."`.
 * Throws with a readable message on malformed input.
 */
export function parseTiers(spec: string): Tier[] {
	const tiers: Tier[] = [];
	for (const chunk of spec.split(";")) {
		const tierText = chunk.trim();
		if (!tierText) continue;
		const colon = tierText.indexOf(":");
		const slash = tierText.lastIndexOf("/");
		if (colon === -1 || slash < colon) {
			throw new Error(`tier "${tierText}" must look like "<window>: <breakpoints> / <min>"`);
		}
		const minWindow = parseWindow(tierText.slice(0, colon));
		if (minWindow === undefined) throw new Error(`tier "${tierText}": invalid window "${tierText.slice(0, colon).trim()}"`);
		const breakpoints: Amount[] = [];
		for (const part of tierText.slice(colon + 1, slash).split(",")) {
			if (!part.trim()) continue;
			const amount = parseAmount(part);
			if (!amount) throw new Error(`tier "${tierText}": invalid breakpoint "${part.trim()}"`);
			breakpoints.push(amount);
		}
		const min = parseAmount(tierText.slice(slash + 1));
		if (!min) throw new Error(`tier "${tierText}": invalid minimum "${tierText.slice(slash + 1).trim()}"`);
		tiers.push({ minWindow, breakpoints, min });
	}
	if (tiers.length === 0) throw new Error("no tiers given");
	tiers.sort((a, b) => a.minWindow - b.minWindow);
	for (let i = 1; i < tiers.length; i++) {
		if (tiers[i]!.minWindow === tiers[i - 1]!.minWindow) throw new Error(`two tiers start at ${tiers[i]!.minWindow}`);
	}
	if (tiers[0]!.minWindow !== 0) throw new Error("the first tier must start at window 0");
	return tiers;
}

function toBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") return ["true", "yes", "1"].includes(value.trim().toLowerCase());
	return undefined;
}

/** Applies plugin-settings values over defaults; an invalid `thresholds` falls back to the default and reports why. */
export function resolveSettings(raw: Record<string, unknown> | undefined): {
	settings: SelfCompactSettings;
	error?: string;
} {
	const includeSubagents = toBoolean(raw?.includeSubagents) ?? false;
	const spec = raw?.thresholds;
	if (typeof spec === "string" && spec.trim()) {
		try {
			return { settings: { tiers: parseTiers(spec), includeSubagents } };
		} catch (error) {
			return {
				settings: { tiers: parseTiers(DEFAULT_THRESHOLDS), includeSubagents },
				error: `invalid thresholds setting (${error instanceof Error ? error.message : String(error)}); using defaults`,
			};
		}
	}
	return { settings: { tiers: parseTiers(DEFAULT_THRESHOLDS), includeSubagents } };
}

/** Picks the tier for `contextWindow` and converts its thresholds to tokens, capped at `WINDOW_CAP` of the window. */
export function resolveThresholds(tiers: readonly Tier[], contextWindow: number): ResolvedThresholds {
	let tier = tiers[0]!;
	for (const candidate of tiers) if (candidate.minWindow <= contextWindow) tier = candidate;
	const cap = Math.floor(contextWindow * WINDOW_CAP);
	let capped = false;
	const toTokens = (amount: Amount): number => {
		const tokens = amount.kind === "percent" ? Math.round((amount.value / 100) * contextWindow) : amount.value;
		if (tokens > cap) {
			capped = true;
			return cap;
		}
		return tokens;
	};
	const breakpoints = [...new Set(tier.breakpoints.map(toTokens))].sort((a, b) => a - b);
	const minTokens = toTokens(tier.min);
	return { tier, breakpoints, minTokens, capped };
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
	update(tokens: number, breakpoints: readonly number[]): number | undefined {
		for (const b of this.#fired) if (b > tokens) this.#fired.delete(b);
		let hit: number | undefined;
		for (const b of breakpoints) {
			if (b > tokens) break;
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

/** 950 -> "950", 128000 -> "128k", 1048576 -> "1.05m". */
export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${Math.round(tokens / 10_000) / 100}m`;
	if (tokens >= 1_000) return `${Math.round(tokens / 100) / 10}k`;
	return String(Math.round(tokens));
}
