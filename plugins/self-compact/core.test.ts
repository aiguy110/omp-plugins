import { describe, expect, test } from "bun:test";
import {
	BreakpointTracker,
	DEFAULT_SETTINGS,
	isNoOpCompactionError,
	parseBreakpoints,
	render,
	resolveSettings,
} from "./core";

describe("resolveSettings", () => {
	test("parses lock-file strings the way `omp plugin config set` stores them", () => {
		expect(resolveSettings({ softBreakpoints: "80, 40,60,40", minPercent: "25", includeSubagents: "yes" })).toEqual({
			softBreakpoints: [40, 60, 80],
			minPercent: 25,
			includeSubagents: true,
		});
	});

	test("falls back to defaults for invalid values instead of disabling the plugin", () => {
		expect(resolveSettings({ minPercent: "abc", softBreakpoints: 7 })).toEqual({
			...DEFAULT_SETTINGS,
			softBreakpoints: [7],
		});
		expect(resolveSettings({ minPercent: 150 }).minPercent).toBe(DEFAULT_SETTINGS.minPercent);
	});

	test("drops out-of-range breakpoints; an empty list disables nudges", () => {
		expect(parseBreakpoints("0, 100, 55, x")).toEqual([55]);
		expect(resolveSettings({ softBreakpoints: "" }).softBreakpoints).toEqual([]);
	});
});

describe("BreakpointTracker", () => {
	const bps = [50, 65, 80];

	test("nudges once per breakpoint crossing", () => {
		const t = new BreakpointTracker();
		expect(t.update(40, bps)).toBeUndefined();
		expect(t.update(51, bps)).toBe(50);
		expect(t.update(60, bps)).toBeUndefined();
		expect(t.update(66, bps)).toBe(65);
	});

	test("a jump over several breakpoints yields one nudge at the highest", () => {
		const t = new BreakpointTracker();
		expect(t.update(82, bps)).toBe(80);
		expect(t.update(83, bps)).toBeUndefined();
	});

	test("re-arms breakpoints once usage falls back below them", () => {
		const t = new BreakpointTracker();
		t.update(70, bps);
		expect(t.update(55, bps)).toBeUndefined();
		expect(t.update(66, bps)).toBe(65);
		t.update(20, bps);
		expect(t.update(52, bps)).toBe(50);
	});

	test("reset re-arms everything", () => {
		const t = new BreakpointTracker();
		t.update(70, bps);
		t.reset();
		expect(t.update(70, bps)).toBe(65);
	});
});

test("render fills placeholders and blanks unknown ones", () => {
	expect(render("at {{percent}} ({{missing}})\n", { percent: "51%" })).toBe("at 51% ()");
});

test("no-op compaction errors are told apart from real failures", () => {
	expect(isNoOpCompactionError("Nothing to compact (session too small)")).toBe(true);
	expect(isNoOpCompactionError("summarizer request failed: 500")).toBe(false);
});
