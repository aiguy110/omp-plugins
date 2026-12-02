import { describe, expect, test } from "bun:test";
import {
	BreakpointTracker,
	DEFAULT_THRESHOLDS,
	isNoOpCompactionError,
	parseAmount,
	parseTiers,
	render,
	resolveSettings,
	resolveThresholds,
} from "./core";

describe("parseAmount", () => {
	test("bare numbers below 100 are percentages; 100 and up are tokens", () => {
		expect(parseAmount("50")).toEqual({ kind: "percent", value: 50 });
		expect(parseAmount("99.5")).toEqual({ kind: "percent", value: 99.5 });
		expect(parseAmount("100")).toEqual({ kind: "tokens", value: 100 });
		expect(parseAmount("64000")).toEqual({ kind: "tokens", value: 64000 });
	});

	test("suffixes pick the unit explicitly", () => {
		expect(parseAmount("150%")).toBeUndefined();
		expect(parseAmount(" 35% ")).toEqual({ kind: "percent", value: 35 });
		expect(parseAmount("120k")).toEqual({ kind: "tokens", value: 120_000 });
		expect(parseAmount("1.5M")).toEqual({ kind: "tokens", value: 1_500_000 });
		expect(parseAmount("0")).toBeUndefined();
		expect(parseAmount("lots")).toBeUndefined();
	});
});

describe("parseTiers", () => {
	test("tiers sort by window floor regardless of written order", () => {
		const tiers = parseTiers("300k: 110k, 150k / 80k; 0: 50%, 80% / 35%");
		expect(tiers.map(t => t.minWindow)).toEqual([0, 300_000]);
	});

	test("an empty breakpoint list disables nudges for that tier", () => {
		expect(parseTiers("0: / 35%")[0]!.breakpoints).toEqual([]);
	});

	test("rejects input that would leave windows without a tier or with two", () => {
		expect(() => parseTiers("100k: 50% / 35%")).toThrow("start at window 0");
		expect(() => parseTiers("0: 50% / 35%; 0: 60% / 40%")).toThrow("two tiers");
		expect(() => parseTiers("0: 50%, nope / 35%")).toThrow('invalid breakpoint "nope"');
		expect(() => parseTiers("0: 50%")).toThrow("<window>: <breakpoints> / <min>");
	});
});

describe("resolveThresholds", () => {
	const tiers = parseTiers(DEFAULT_THRESHOLDS);

	test("small and mid windows scale with the window; large windows use absolute tokens", () => {
		expect(resolveThresholds(tiers, 64_000)).toMatchObject({ breakpoints: [32_000, 41_600, 51_200], minTokens: 22_400 });
		expect(resolveThresholds(tiers, 200_000)).toMatchObject({ breakpoints: [100_000, 130_000, 160_000], minTokens: 70_000 });
		expect(resolveThresholds(tiers, 1_000_000)).toMatchObject({
			breakpoints: [110_000, 150_000, 190_000],
			minTokens: 80_000,
			capped: false,
		});
	});

	test("a window exactly at a tier floor uses that tier", () => {
		expect(resolveThresholds(tiers, 300_000).tier.minWindow).toBe(300_000);
		expect(resolveThresholds(tiers, 299_999).tier.minWindow).toBe(0);
	});

	test("absolute thresholds that do not fit the window are capped at 90% of it", () => {
		const r = resolveThresholds(parseTiers("0: 50k, 120k / 100k"), 100_000);
		expect(r).toMatchObject({ breakpoints: [50_000, 90_000], minTokens: 90_000, capped: true });
	});
});

describe("resolveSettings", () => {
	test("an invalid thresholds string falls back to the defaults and says why", () => {
		const { settings, error } = resolveSettings({ thresholds: "garbage", includeSubagents: "yes" });
		expect(settings.tiers).toEqual(parseTiers(DEFAULT_THRESHOLDS));
		expect(settings.includeSubagents).toBe(true);
		expect(error).toContain("invalid thresholds");
	});
});

describe("BreakpointTracker", () => {
	const bps = [100_000, 130_000, 160_000];

	test("nudges once per breakpoint crossing", () => {
		const t = new BreakpointTracker();
		expect(t.update(80_000, bps)).toBeUndefined();
		expect(t.update(101_000, bps)).toBe(100_000);
		expect(t.update(120_000, bps)).toBeUndefined();
		expect(t.update(131_000, bps)).toBe(130_000);
	});

	test("a jump over several breakpoints yields one nudge at the highest", () => {
		const t = new BreakpointTracker();
		expect(t.update(170_000, bps)).toBe(160_000);
		expect(t.update(171_000, bps)).toBeUndefined();
	});

	test("re-arms breakpoints once usage falls back below them", () => {
		const t = new BreakpointTracker();
		t.update(140_000, bps);
		expect(t.update(110_000, bps)).toBeUndefined();
		expect(t.update(131_000, bps)).toBe(130_000);
		t.update(20_000, bps);
		expect(t.update(101_000, bps)).toBe(100_000);
	});
});

test("render fills placeholders and blanks unknown ones", () => {
	expect(render("at {{usage}} ({{missing}})\n", { usage: "51k" })).toBe("at 51k ()");
});

test("no-op compaction errors are told apart from real failures", () => {
	expect(isNoOpCompactionError("Nothing to compact (session too small)")).toBe(true);
	expect(isNoOpCompactionError("summarizer request failed: 500")).toBe(false);
});
