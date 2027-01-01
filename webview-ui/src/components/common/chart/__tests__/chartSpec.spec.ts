import { type CategoryChart, formatValue, niceTicks, parseChart, stackSegments, valueDomain } from "@roo/chartSpec"

const parse = (spec: unknown) => parseChart(JSON.stringify(spec))
const category = (spec: unknown) => {
	const result = parse(spec)
	if (!result.ok || result.chart.type === "scatter") throw new Error(result.ok ? "scatter" : result.error)
	return result.chart
}

describe("parseChart", () => {
	it("accepts numeric strings, numeric labels and missing values", () => {
		const chart = category({ type: "line", labels: [2024, 2025, 2026], series: [{ data: ["1.5", null, 3] }] })
		expect(chart.labels).toEqual(["2024", "2025", "2026"])
		expect(chart.series[0].values).toEqual([1.5, null, 3])
	})

	it.each([
		["incomplete JSON", '{"type":"bar","labels":["a"'],
		["an unknown type", JSON.stringify({ type: "radar", labels: ["a"], series: [{ data: [1] }] })],
		["text in the data", JSON.stringify({ type: "bar", labels: ["a"], series: [{ data: ["lots"] }] })],
		["a length mismatch", JSON.stringify({ type: "bar", labels: ["a", "b"], series: [{ data: [1] }] })],
		["no labels", JSON.stringify({ type: "bar", series: [{ data: [1] }] })],
		["pairs outside scatter", JSON.stringify({ type: "bar", labels: ["a"], series: [{ data: [[1, 2]] }] })],
		["single values in scatter", JSON.stringify({ type: "scatter", series: [{ data: [1, 2] }] })],
		["only missing values", JSON.stringify({ type: "line", labels: ["a"], series: [{ data: [null] }] })],
		["a negative slice", JSON.stringify({ type: "pie", labels: ["a", "b"], series: [{ data: [1, -1] }] })],
		[
			"too many series",
			JSON.stringify({ type: "bar", labels: ["a"], series: Array.from({ length: 9 }, () => ({ data: [1] })) }),
		],
	])("rejects %s with a reason", (_, source) => {
		const result = parseChart(source)
		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.error).not.toBe("")
	})

	it("sorts slices and folds the small ones without losing any of the total", () => {
		const chart = category({
			type: "pie",
			labels: ["a", "b", "c", "d", "e", "f", "g", "h"],
			series: [{ data: [1, 2, 3, 4, 5, 6, 7, 8] }],
		})
		expect(chart.labels).toEqual(["h", "g", "f", "e", "d", "Other"])
		expect(chart.series[0].values.reduce<number>((sum, value) => sum + (value ?? 0), 0)).toBe(36)
	})
})

describe("chart scales", () => {
	const chart = (type: CategoryChart["type"], ...values: number[][]): CategoryChart => ({
		type,
		unit: "",
		labels: values[0].map(String),
		series: values.map((data) => ({ name: "", values: data })),
	})

	it.each([
		[0, 97],
		[-12, 30],
		[0, 0],
		[5, 5],
		[-3, -3],
		[0.001, 0.0042],
		[98.2, 99.1],
	])("covers %d to %d with increasing round ticks", (min, max) => {
		const ticks = niceTicks(min, max)
		expect(ticks.length).toBeGreaterThan(1)
		expect(ticks.length).toBeLessThan(9)
		expect(ticks[0]).toBeLessThanOrEqual(min)
		expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(max)
		expect([...ticks].sort((a, b) => a - b)).toEqual(ticks)
	})

	it.each([
		[1e15, 1e15 + 0.125],
		[1_700_000_000_001, 1_700_000_000_002],
		[-1e100, 1e100],
		[0, 1e-100],
	])("gives a few different ticks for the extreme range %s to %s", (min, max) => {
		const ticks = niceTicks(min, max)
		expect(ticks.length).toBeGreaterThan(1)
		expect(ticks.length).toBeLessThan(9)
		expect(new Set(ticks).size).toBe(ticks.length)
		expect(ticks.every(Number.isFinite)).toBe(true)
	})

	it("refuses numbers that are too large and treats tiny ones as zero", () => {
		const bar = (data: unknown[]) => ({ type: "bar", labels: ["a", "b"], series: [{ name: "s", data }] })
		expect(parse(bar(["1e999", 1])).ok).toBe(false)
		expect(parse(bar([1e101, 1])).ok).toBe(false)
		expect(category(bar(["5e-324", -5e-324])).series[0].values).toEqual([0, 0])
	})

	it("keeps the axis text of very large values short", () => {
		expect(formatValue(1e100, "", true).length).toBeLessThan(8)
	})

	it("starts bars at zero and lets a line zoom in", () => {
		expect(valueDomain(chart("bar", [98, 99]))).toEqual([0, 99])
		expect(valueDomain(chart("line", [98, 99]))).toEqual([98, 99])
		expect(valueDomain(chart("line", [10, 99]))).toEqual([0, 99])
	})

	it("uses stack totals, with negative values below zero", () => {
		const stacked = chart("stacked-bar", [3, -2], [4, -5], [-1, 6])
		expect(valueDomain(stacked)).toEqual([-7, 7])
		expect(stackSegments(stacked.series)).toEqual([
			[
				[0, 3],
				[0, -2],
			],
			[
				[3, 7],
				[-2, -7],
			],
			[
				[0, -1],
				[0, 6],
			],
		])
	})
})

it("formats units and large values", () => {
	expect(formatValue(42, "%")).toBe("42%")
	expect(formatValue(-5, "$")).toBe("-$5")
	expect(formatValue(1.5, "s")).toBe("1.5 s")
	expect(formatValue(12_900, "", true)).toBe("12.9K")
})
