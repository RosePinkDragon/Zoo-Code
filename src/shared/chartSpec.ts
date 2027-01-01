import { z } from "zod"

/** The palette has eight validated colors. A ninth series cannot get a distinct one. */
export const MAX_SERIES = 8
export const MAX_POINTS = 500
/** Scatter dots of different series can touch, and only three colors stay distinct in every pair. */
const MAX_SCATTER_SERIES = 3
const MAX_SLICES = 6

const CHART_TYPES = ["bar", "stacked-bar", "line", "area", "scatter", "pie"] as const
export type ChartType = (typeof CHART_TYPES)[number]

// Models often quote numbers. Accept a numeric string, but not free text.
// The limits keep the axis arithmetic away from infinity and from zero-size steps.
const numeric = z
	.union([
		z.number(),
		z
			.string()
			.regex(/^\s*-?\d+(\.\d+)?(e[+-]?\d+)?\s*$/i)
			.transform(Number),
	])
	.refine((value) => Math.abs(value) <= 1e100)
	.transform((value) => (Math.abs(value) < 1e-100 ? 0 : value))
const label = z.union([z.string().max(200), z.number()]).transform(String)
const shortText = z.string().max(200).optional()

const rawSpecSchema = z.object({
	type: z.enum(CHART_TYPES),
	title: shortText,
	unit: z.string().max(20).optional(),
	xLabel: shortText,
	yLabel: shortText,
	labels: z.array(label).max(MAX_POINTS).optional(),
	series: z
		.array(
			z.object({
				name: z.string().max(200).default(""),
				data: z.array(z.union([z.null(), numeric, z.tuple([numeric, numeric])])).max(MAX_POINTS),
			}),
		)
		.min(1)
		.max(MAX_SERIES),
})

interface ChartBase {
	title?: string
	unit: string
	xLabel?: string
	yLabel?: string
}
export interface CategorySeries {
	name: string
	values: (number | null)[]
}
export interface CategoryChart extends ChartBase {
	type: Exclude<ChartType, "scatter">
	labels: string[]
	series: CategorySeries[]
}
export interface ScatterChart extends ChartBase {
	type: "scatter"
	series: { name: string; points: [number, number][] }[]
}
export type Chart = CategoryChart | ScatterChart

export type ChartParseResult = { ok: true; chart: Chart } | { ok: false; error: string }

const fail = (error: string): ChartParseResult => ({ ok: false, error })

/** Parses the JSON from a `chart` code block. The input is model output, so nothing in it is trusted. */
export function parseChart(source: string, otherLabel = "Other"): ChartParseResult {
	let json: unknown
	try {
		json = JSON.parse(source)
	} catch (error) {
		return fail(error instanceof Error ? error.message : "Invalid JSON")
	}
	const parsed = rawSpecSchema.safeParse(json)
	if (!parsed.success) {
		const issue = parsed.error.issues[0]
		return fail(`${issue.path.join(".") || "chart"}: ${issue.message}`)
	}
	const { type, title, unit = "", xLabel, yLabel, labels, series } = parsed.data
	const base = { title, unit, xLabel, yLabel }

	if (type === "scatter") {
		if (series.length > MAX_SCATTER_SERIES) return fail(`series: scatter supports up to ${MAX_SCATTER_SERIES}`)
		const scatter = series.map(({ name, data }) => ({
			name,
			points: data.filter((point): point is [number, number] => Array.isArray(point)),
		}))
		if (scatter.some(({ points }, i) => points.length !== series[i].data.length || !points.length))
			return fail("series.data: scatter needs [x, y] pairs")
		return { ok: true, chart: { ...base, type, series: scatter } }
	}

	if (!labels?.length) return fail("labels: required for this chart type")
	const categories: CategorySeries[] = []
	for (const { name, data } of series) {
		if (data.length !== labels.length)
			return fail(`series.data: "${name}" has ${data.length} values for ${labels.length} labels`)
		const values = data.filter((value): value is number | null => !Array.isArray(value))
		if (values.length !== data.length) return fail("series.data: only scatter accepts [x, y] pairs")
		categories.push({ name, values })
	}
	if (categories.every(({ values }) => values.every((value) => value === null))) return fail("series.data: no values")
	if (type !== "pie") return { ok: true, chart: { ...base, type, labels, series: categories } }

	if (categories.length !== 1) return fail("series: pie supports one series")
	const slices = labels
		.map((name, i) => ({ name, value: categories[0].values[i] ?? 0 }))
		.sort((a, b) => b.value - a.value)
	if (slices.some(({ value }) => value < 0)) return fail("series.data: pie values cannot be negative")
	if (!slices.some(({ value }) => value > 0)) return fail("series.data: pie needs a value above zero")
	if (slices.length > MAX_SLICES) {
		const rest = slices.splice(MAX_SLICES - 1)
		slices.push({ name: otherLabel, value: rest.reduce((sum, { value }) => sum + value, 0) })
	}
	return {
		ok: true,
		chart: {
			...base,
			type,
			labels: slices.map(({ name }) => name),
			series: [{ name: categories[0].name, values: slices.map(({ value }) => value) }],
		},
	}
}

/** Returns round tick values that cover the range. */
export function niceTicks(min: number, max: number, count = 5): number[] {
	// A range below the precision of the numbers would give equal ticks.
	if (max - min <= Math.max(Math.abs(min), Math.abs(max)) * 1e-12) {
		const pad = Math.abs(min) || 1
		min = Math.min(0, min - (min < 0 ? pad : 0))
		max = Math.max(0, max + (max > 0 ? 0 : pad))
	}
	const rough = (max - min) / Math.max(1, count - 1)
	const magnitude = 10 ** Math.floor(Math.log10(rough))
	const step = ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= rough * 0.999) ?? 10) * magnitude
	const first = Math.floor(min / step + 1e-9)
	const last = Math.ceil(max / step - 1e-9)
	return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(15)))
}

/** Bars, areas and stacks measure from zero. A line can zoom in when its values sit far from zero. */
export function valueDomain(chart: CategoryChart): [number, number] {
	const totals: number[] = []
	if (chart.type === "stacked-bar") {
		chart.labels.forEach((_, i) => {
			const values = chart.series.map(({ values }) => values[i] ?? 0)
			totals.push(
				values.filter((v) => v > 0).reduce((a, b) => a + b, 0),
				values.filter((v) => v < 0).reduce((a, b) => a + b, 0),
			)
		})
	} else {
		for (const { values } of chart.series) for (const value of values) if (value !== null) totals.push(value)
	}
	const min = Math.min(...totals)
	const max = Math.max(...totals)
	const zoom = chart.type === "line" && min > 0 && min > max * 0.5 && min !== max
	return [zoom ? min : Math.min(0, min), Math.max(zoom ? max : 0, max)]
}

/** Stacks positive and negative values away from zero. Returns [start, end] per series and label. */
export function stackSegments(series: CategorySeries[]): [number, number][][] {
	const up: number[] = []
	const down: number[] = []
	return series.map(({ values }) =>
		values.map((value, i) => {
			const side = (value ?? 0) < 0 ? down : up
			const start = side[i] ?? 0
			side[i] = start + (value ?? 0)
			return [start, side[i]]
		}),
	)
}

/** Chooses label positions that leave at least `minGap` pixels between neighbors. */
export function labelStride(count: number, width: number, minGap: number): number {
	return Math.max(1, Math.ceil((count * minGap) / Math.max(1, width)))
}

export function formatValue(value: number, unit = "", compact = false): string {
	const text = new Intl.NumberFormat(undefined, {
		maximumFractionDigits: Math.abs(value) < 1 ? 4 : 2,
		...(compact &&
			Math.abs(value) >= 10_000 && {
				// The compact form has no short name above trillions.
				notation: Math.abs(value) >= 1e15 ? ("scientific" as const) : ("compact" as const),
				maximumFractionDigits: 1,
			}),
	}).format(value)
	if (!unit) return text
	// Currency signs go first. Short units such as % stay attached.
	if (/^\p{Sc}$/u.test(unit)) return value < 0 ? `-${unit}${text.slice(1)}` : unit + text
	return unit === "%" ? text + unit : `${text} ${unit}`
}
