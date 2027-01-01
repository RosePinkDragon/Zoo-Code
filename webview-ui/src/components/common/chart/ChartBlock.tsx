import { useEffect, useId, useMemo, useRef, useState } from "react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@src/lib/utils"

import CodeBlock from "../CodeBlock"
import { PreviewFrame, type PreviewTab } from "./PreviewFrame"
import {
	type CategoryChart,
	type Chart,
	type ScatterChart,
	formatValue,
	labelStride,
	niceTicks,
	parseChart,
	stackSegments,
	valueDomain,
} from "@roo/chartSpec"

const PLOT_HEIGHT = 200
const TOP = 12
const AXIS_HEIGHT = 24
const CHAR_WIDTH = 6.5
const seriesColor = (index: number) => `var(--zoo-chart-${index + 1})`

interface Tip {
	x: number
	y: number
	title: string
	rows: { name: string; value: string; color: string }[]
}
interface PlotProps<T> {
	chart: T
	width: number
	active: number | null
	setActive: (index: number | null) => void
}

const truncate = (text: string, pixels: number) => {
	const max = Math.max(1, Math.floor(pixels / CHAR_WIDTH))
	if (text.length <= max) return text
	const keep = Math.max(1, max - 1)
	// The end of a path names the file, so cut the start.
	return /[\\/]/.test(text) ? "…" + text.slice(-keep) : text.slice(0, keep) + "…"
}

/** A bar with a rounded data end and a square end on the baseline. */
function barPath(x: number, y: number, w: number, h: number, end: "top" | "bottom" | "left" | "right", r = 4) {
	r = Math.min(r, w / 2, h / 2)
	const [tl, tr, br, bl] = {
		top: [r, r, 0, 0],
		bottom: [0, 0, r, r],
		left: [r, 0, 0, r],
		right: [0, r, r, 0],
	}[end]
	return (
		`M${x + tl},${y}H${x + w - tr}a${tr},${tr} 0 0 1 ${tr},${tr}V${y + h - br}a${br},${br} 0 0 1 ${-br},${br}` +
		`H${x + bl}a${bl},${bl} 0 0 1 ${-bl},${-bl}V${y + tl}a${tl},${tl} 0 0 1 ${tl},${-tl}Z`
	)
}

function categoryTip(chart: CategoryChart, index: number, x: number, y: number): Tip {
	return {
		x,
		y,
		title: chart.labels[index],
		rows: chart.series.map(({ name, values }, i) => ({
			name,
			value: values[index] === null ? "–" : formatValue(values[index], chart.unit),
			color: seriesColor(i),
		})),
	}
}

function isHorizontal(chart: CategoryChart, width: number) {
	if (chart.type !== "bar" && chart.type !== "stacked-bar") return false
	const longest = Math.max(...chart.labels.map((label) => label.length))
	return chart.labels.length <= 30 && longest * CHAR_WIDTH > (width - 60) / chart.labels.length
}

function drawHorizontalBars({ chart, width, active, setActive }: PlotProps<CategoryChart>) {
	const stacked = chart.type === "stacked-bar"
	const rows = stacked ? 1 : chart.series.length
	const thickness = rows > 3 ? 8 : 14
	const band = rows * (thickness + 2) + 12
	const left = Math.min(width * 0.4, Math.max(...chart.labels.map((l) => l.length)) * CHAR_WIDTH + 12)
	const right = width - 56
	const domain = valueDomain(chart)
	let ticks = niceTicks(...domain, 4)
	const tickWidth = Math.max(...ticks.map((tick) => formatValue(tick, chart.unit, true).length)) * CHAR_WIDTH + 12
	if (ticks.length * tickWidth > right - left) ticks = niceTicks(...domain, 2)
	const [min, max] = [ticks[0], ticks[ticks.length - 1]]
	const scale = (value: number) => left + ((value - min) / (max - min)) * (right - left)
	const bottom = TOP + band * chart.labels.length
	const segments = stacked ? stackSegments(chart.series) : undefined
	return {
		height: bottom + AXIS_HEIGHT,
		tip: active === null ? undefined : categoryTip(chart, active, (left + right) / 2, TOP + band * active),
		body: (
			<>
				{ticks.map((tick) => (
					<g key={tick}>
						<line
							x1={scale(tick)}
							x2={scale(tick)}
							y1={TOP}
							y2={bottom}
							className="stroke-vscode-panel-border"
						/>
						<text
							x={scale(tick)}
							y={bottom + 16}
							textAnchor="middle"
							className="fill-vscode-descriptionForeground">
							{formatValue(tick, chart.unit, true)}
						</text>
					</g>
				))}
				{chart.labels.map((label, i) => (
					<g
						key={i}
						data-testid="chart-hit"
						opacity={active === null || active === i ? 1 : 0.5}
						onPointerMove={() => setActive(i)}>
						<rect x={0} y={TOP + band * i} width={width} height={band} fill="transparent" />
						<text
							x={left - 8}
							y={TOP + band * (i + 0.5)}
							textAnchor="end"
							dominantBaseline="central"
							className="fill-vscode-foreground">
							{truncate(label, left - 8)}
						</text>
						{chart.series.map(({ values }, s) => {
							const value = values[i]
							if (value === null || value === 0) return null
							const [from, to] = segments ? segments[s][i] : [0, value]
							const x = Math.min(scale(from), scale(to))
							const y = TOP + band * i + 6 + (stacked ? 0 : s * (thickness + 2))
							const w = Math.max(1, Math.abs(scale(to) - scale(from)) - (stacked ? 2 : 0))
							return (
								<g key={s}>
									<path
										d={barPath(x, y, w, thickness, value < 0 ? "left" : "right", stacked ? 0 : 4)}
										fill={seriesColor(s)}
									/>
									{chart.series.length === 1 && value > 0 && (
										<text
											x={x + w + 6}
											y={y + thickness / 2}
											dominantBaseline="central"
											className="fill-vscode-foreground">
											{formatValue(value, chart.unit, true)}
										</text>
									)}
								</g>
							)
						})}
					</g>
				))}
			</>
		),
	}
}

function drawVerticalPlot({ chart, width, active, setActive }: PlotProps<CategoryChart>) {
	const isBar = chart.type === "bar" || chart.type === "stacked-bar"
	const stacked = chart.type === "stacked-bar"
	const ticks = niceTicks(...valueDomain(chart))
	const [min, max] = [ticks[0], ticks[ticks.length - 1]]
	const tickText = ticks.map((tick) => formatValue(tick, chart.unit, true))
	const left = Math.max(...tickText.map((text) => text.length)) * CHAR_WIDTH + 10
	const right = width - 12
	const bottom = TOP + PLOT_HEIGHT
	const y = (value: number) => bottom - ((value - min) / (max - min)) * PLOT_HEIGHT
	const count = chart.labels.length
	const band = (right - left) / (isBar ? count : Math.max(1, count - 1))
	const center = (i: number) => (isBar ? left + band * (i + 0.5) : count === 1 ? (left + right) / 2 : left + band * i)
	const longest = Math.min(14, Math.max(...chart.labels.map((label) => label.length)))
	const stride = labelStride(count, right - left, longest * CHAR_WIDTH + 12)
	const columns = stacked ? 1 : chart.series.length
	const barWidth = Math.max(1, Math.min(24, (band * 0.75 - 2 * (columns - 1)) / columns))
	const segments = stacked ? stackSegments(chart.series) : undefined
	return {
		height: bottom + AXIS_HEIGHT,
		tip: active === null ? undefined : categoryTip(chart, active, center(active), TOP),
		body: (
			<>
				{ticks.map((tick, i) => (
					<g key={tick}>
						<line x1={left} x2={right} y1={y(tick)} y2={y(tick)} className="stroke-vscode-panel-border" />
						<text
							x={left - 6}
							y={y(tick)}
							textAnchor="end"
							dominantBaseline="central"
							className="fill-vscode-descriptionForeground">
							{tickText[i]}
						</text>
					</g>
				))}
				{chart.labels.map((label, i) =>
					i % stride ? null : (
						<text
							key={i}
							x={center(i)}
							y={bottom + 16}
							textAnchor={
								isBar || count === 1 ? "middle" : i === 0 ? "start" : i === count - 1 ? "end" : "middle"
							}
							className="fill-vscode-descriptionForeground">
							{truncate(label, 14 * CHAR_WIDTH)}
						</text>
					),
				)}
				{active !== null && !isBar && (
					<line
						x1={center(active)}
						x2={center(active)}
						y1={TOP}
						y2={bottom}
						className="stroke-vscode-descriptionForeground"
					/>
				)}
				{chart.series.map(({ values }, s) => {
					const color = seriesColor(s)
					if (isBar) {
						return values.map((value, i) => {
							if (value === null || value === 0) return null
							const [from, to] = segments ? segments[s][i] : [0, value]
							const top = Math.min(y(from), y(to))
							const x =
								center(i) - (columns * (barWidth + 2) - 2) / 2 + (stacked ? 0 : s * (barWidth + 2))
							const h = Math.max(1, Math.abs(y(to) - y(from)) - (stacked ? 2 : 0))
							return (
								<path
									key={`${s}-${i}`}
									d={barPath(x, top, barWidth, h, value < 0 ? "bottom" : "top", stacked ? 0 : 4)}
									fill={color}
									opacity={active === null || active === i ? 1 : 0.5}
								/>
							)
						})
					}
					// A null value leaves a gap. Each run of values is its own path.
					const runs: number[][] = []
					values.forEach((value, i) => {
						if (value === null) return
						if (i > 0 && values[i - 1] !== null) runs[runs.length - 1].push(i)
						else runs.push([i])
					})
					return (
						<g key={s}>
							{runs.map((run) => {
								const line = run.map((i) => `${center(i)},${y(values[i] ?? 0)}`).join("L")
								return (
									<g key={run[0]}>
										{chart.type === "area" && (
											<path
												d={`M${center(run[0])},${y(0)}L${line}L${center(run[run.length - 1])},${y(0)}Z`}
												fill={color}
												opacity={0.1}
											/>
										)}
										{run.length === 1 ? (
											<circle
												cx={center(run[0])}
												cy={y(values[run[0]] ?? 0)}
												r={4}
												fill={color}
											/>
										) : (
											<path
												d={`M${line}`}
												fill="none"
												stroke={color}
												strokeWidth={2}
												strokeLinejoin="round"
												strokeLinecap="round"
											/>
										)}
									</g>
								)
							})}
							{active !== null && values[active] !== null && (
								<circle
									cx={center(active)}
									cy={y(values[active] ?? 0)}
									r={4}
									fill={color}
									strokeWidth={2}
									className="stroke-vscode-editor-background"
								/>
							)}
						</g>
					)
				})}
				<rect
					data-testid="chart-hit"
					x={left}
					y={TOP}
					width={Math.max(0, right - left)}
					height={PLOT_HEIGHT}
					fill="transparent"
					onPointerMove={(event) => {
						const offset = event.clientX - event.currentTarget.getBoundingClientRect().left
						const index = isBar ? Math.floor(offset / band) : Math.round(offset / band)
						setActive(Math.max(0, Math.min(count - 1, index || 0)))
					}}
				/>
			</>
		),
	}
}

function drawScatter({ chart, width, active, setActive }: PlotProps<ScatterChart>) {
	const points = chart.series.flatMap(({ name, points }, s) => points.map(([px, py]) => ({ name, s, px, py })))
	const xs = points.map(({ px }) => px)
	const ys = points.map(({ py }) => py)
	const xTicks = niceTicks(Math.min(...xs), Math.max(...xs))
	const yTicks = niceTicks(Math.min(...ys), Math.max(...ys))
	const yText = yTicks.map((tick) => formatValue(tick, chart.unit, true))
	const left = Math.max(...yText.map((text) => text.length)) * CHAR_WIDTH + 10
	const right = width - 20
	const bottom = TOP + PLOT_HEIGHT
	const between = (value: number, ticks: number[]) => (value - ticks[0]) / (ticks[ticks.length - 1] - ticks[0])
	const x = (value: number) => left + between(value, xTicks) * (right - left)
	const y = (value: number) => bottom - between(value, yTicks) * PLOT_HEIGHT
	const current = active === null ? undefined : points[active]
	return {
		height: bottom + AXIS_HEIGHT,
		tip: current && {
			x: x(current.px),
			y: TOP,
			title: current.name,
			rows: [
				{ name: chart.xLabel ?? "x", value: formatValue(current.px), color: seriesColor(current.s) },
				{
					name: chart.yLabel ?? "y",
					value: formatValue(current.py, chart.unit),
					color: seriesColor(current.s),
				},
			],
		},
		body: (
			<>
				{yTicks.map((tick, i) => (
					<g key={tick}>
						<line x1={left} x2={right} y1={y(tick)} y2={y(tick)} className="stroke-vscode-panel-border" />
						<text
							x={left - 6}
							y={y(tick)}
							textAnchor="end"
							dominantBaseline="central"
							className="fill-vscode-descriptionForeground">
							{yText[i]}
						</text>
					</g>
				))}
				{xTicks.map((tick) => (
					<text
						key={tick}
						x={x(tick)}
						y={bottom + 16}
						textAnchor="middle"
						className="fill-vscode-descriptionForeground">
						{formatValue(tick, "", true)}
					</text>
				))}
				{points.map(({ s, px, py }, i) => (
					<circle
						key={i}
						cx={x(px)}
						cy={y(py)}
						r={active === i ? 6 : 4}
						fill={seriesColor(s)}
						strokeWidth={2}
						className="stroke-vscode-editor-background"
					/>
				))}
				<rect
					data-testid="chart-hit"
					x={0}
					y={0}
					width={width}
					height={bottom}
					fill="transparent"
					onPointerMove={(event) => {
						const box = event.currentTarget.getBoundingClientRect()
						const distance = points.map(({ px, py }) =>
							Math.hypot(x(px) - (event.clientX - box.left), y(py) - (event.clientY - box.top)),
						)
						const nearest = distance.indexOf(Math.min(...distance))
						setActive(distance[nearest] <= 40 ? nearest : null)
					}}
				/>
			</>
		),
	}
}

function drawPie({ chart, width, active, setActive }: PlotProps<CategoryChart>) {
	const values = chart.series[0].values.map((value) => value ?? 0)
	const total = values.reduce((sum, value) => sum + value, 0)
	const radius = Math.min(84, width / 2 - 12)
	const cx = width / 2
	const cy = TOP + radius
	let start = 0
	const share = (value: number) => formatValue(Math.round((value / total) * 1000) / 10, "%")
	return {
		height: cy + radius + 12,
		tip:
			active === null
				? undefined
				: {
						x: cx,
						y: TOP,
						title: chart.labels[active],
						rows: [
							{
								name: share(values[active]),
								value: formatValue(values[active], chart.unit),
								color: seriesColor(active),
							},
						],
					},
		body: values.map((value, i) => {
			const from = start
			start += value / total
			if (!value) return null
			const ring = radius - 16
			const length = 2 * Math.PI * ring
			// A stroked circle also draws a single full slice, which an arc path cannot.
			const gap = value === total ? 0 : 2
			return (
				<circle
					key={i}
					data-testid="chart-hit"
					cx={cx}
					cy={cy}
					r={ring}
					fill="none"
					stroke={seriesColor(i)}
					strokeWidth={32}
					strokeDasharray={`${Math.max(1, (value / total) * length - gap)} ${length}`}
					transform={`rotate(${from * 360 - 90} ${cx} ${cy})`}
					opacity={active === null || active === i ? 1 : 0.5}
					pointerEvents="stroke"
					onPointerMove={() => setActive(i)}
				/>
			)
		}),
	}
}

function drawChart(chart: Chart, rest: Omit<PlotProps<Chart>, "chart">) {
	if (chart.type === "scatter") return drawScatter({ chart, ...rest })
	if (chart.type === "pie") return drawPie({ chart, ...rest })
	return isHorizontal(chart, rest.width)
		? drawHorizontalBars({ chart, ...rest })
		: drawVerticalPlot({ chart, ...rest })
}

const itemCount = (chart: Chart) =>
	chart.type === "scatter" ? chart.series.reduce((sum, { points }) => sum + points.length, 0) : chart.labels.length

function ChartFigure({ chart }: { chart: Chart }) {
	const container = useRef<HTMLDivElement>(null)
	const [width, setWidth] = useState(400)
	const [active, setActive] = useState<number | null>(null)
	const titleId = useId()

	useEffect(() => {
		const element = container.current
		if (!element) return
		const observer = new ResizeObserver(([entry]) => {
			if (entry.contentRect.width) setWidth(Math.max(180, Math.floor(entry.contentRect.width)))
		})
		observer.observe(element)
		return () => observer.disconnect()
	}, [])

	const count = itemCount(chart)
	const current = active !== null && active < count ? active : null
	const { height, tip, body } = drawChart(chart, { width, active: current, setActive })
	const legend =
		chart.type === "pie"
			? chart.labels
			: chart.series.length > 1
				? chart.series.map(({ name }, i) => name || `${i + 1}`)
				: []
	// Horizontal bars put the categories on the vertical axis.
	const horizontal = chart.type !== "scatter" && isHorizontal(chart, width)
	const [aboveLabel, belowLabel] = horizontal ? [chart.xLabel, chart.yLabel] : [chart.yLabel, chart.xLabel]

	return (
		<div className="flex flex-col gap-2 p-3">
			{chart.title && (
				<div id={titleId} className="font-medium text-vscode-foreground">
					{chart.title}
				</div>
			)}
			{aboveLabel && <div className="text-xs text-vscode-descriptionForeground">{aboveLabel}</div>}
			<div ref={container} className="relative w-full" onPointerLeave={() => setActive(null)}>
				<svg
					role="img"
					tabIndex={0}
					aria-labelledby={chart.title ? titleId : undefined}
					aria-label={chart.title ? undefined : chart.type}
					width={width}
					height={height}
					className="block max-w-full text-[11px]"
					onBlur={() => setActive(null)}
					onKeyDown={(event) => {
						const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
						if (!step) return
						event.preventDefault()
						setActive(current === null ? (step > 0 ? 0 : count - 1) : (current + step + count) % count)
					}}>
					{body}
				</svg>
				{tip && (
					<div
						role="status"
						className={cn(
							"pointer-events-none absolute z-10 flex max-w-[220px] flex-col gap-1 rounded-md border px-2 py-1 text-xs shadow-md",
							"border-vscode-panel-border bg-vscode-editor-background text-vscode-foreground",
						)}
						style={{
							top: tip.y,
							...(tip.x > width / 2 ? { right: width - tip.x + 12 } : { left: tip.x + 12 }),
						}}>
						<span className="truncate text-vscode-descriptionForeground">{tip.title}</span>
						{tip.rows.map(({ name, value, color }, i) => (
							<span key={i} className="flex items-center gap-2">
								<span className="h-0.5 w-3 shrink-0" style={{ background: color }} />
								<span className="font-semibold">{value}</span>
								<span className="truncate text-vscode-descriptionForeground">{name}</span>
							</span>
						))}
					</div>
				)}
			</div>
			{belowLabel && <div className="text-center text-xs text-vscode-descriptionForeground">{belowLabel}</div>}
			{legend.length > 0 && (
				<div role="list" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-vscode-foreground">
					{legend.map((name, i) => (
						<div key={i} role="listitem" className="flex min-w-0 items-center gap-1.5">
							<span className="size-2.5 shrink-0 rounded-xs" style={{ background: seriesColor(i) }} />
							<span className="truncate">{name}</span>
						</div>
					))}
				</div>
			)}
		</div>
	)
}

function ChartTable({ chart }: { chart: Chart }) {
	const head =
		chart.type === "scatter"
			? ["", chart.xLabel ?? "x", chart.yLabel ?? "y"]
			: [chart.xLabel ?? "", ...chart.series.map(({ name }) => name || chart.yLabel || "")]
	const rows =
		chart.type === "scatter"
			? chart.series.flatMap(({ name, points }) =>
					points.map(([x, y]) => [name, formatValue(x), formatValue(y, chart.unit)]),
				)
			: chart.labels.map((label, i) => [
					label,
					...chart.series.map(({ values }) =>
						values[i] === null ? "–" : formatValue(values[i], chart.unit),
					),
				])
	return (
		<div className="max-h-[300px] overflow-auto p-3">
			<table className="w-full text-xs tabular-nums">
				<thead>
					<tr>
						{head.map((cell, i) => (
							<th key={i} className={i ? "text-right" : "text-left"}>
								{cell}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, r) => (
						<tr key={r}>
							{row.map((cell, i) => (
								<td key={i} className={i ? "text-right" : "text-left"}>
									{cell}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	)
}

/** Draws the JSON from a `chart` code block. Incomplete or invalid JSON shows as code. */
export default function ChartBlock({ code }: { code: string }) {
	const { t } = useAppTranslation()
	const [tab, setTab] = useState("chart")
	const [settled, setSettled] = useState(false)
	const result = useMemo(() => parseChart(code, t("common:chart.other")), [code, t])

	// A block that still streams is not an error. Wait until the text stops changing.
	useEffect(() => {
		setSettled(false)
		const timer = setTimeout(() => setSettled(true), 1500)
		return () => clearTimeout(timer)
	}, [code])

	if (!result.ok) {
		return (
			<div>
				{settled && (
					<div role="alert" className="mb-1 text-xs text-vscode-descriptionForeground">
						<span className="codicon codicon-warning mr-1 align-middle text-vscode-editorWarning-foreground" />
						{t("common:chart.error")}: {result.error}
					</div>
				)}
				<CodeBlock source={code} language="json" />
			</div>
		)
	}

	const tabs: PreviewTab[] = [
		{ id: "chart", label: t("common:chart.chart") },
		{ id: "table", label: t("common:chart.table") },
		{ id: "code", label: t("common:mermaid.tabs.code") },
	]
	return (
		<PreviewFrame tabs={tabs} active={tab} onSelect={setTab}>
			{tab === "chart" && <ChartFigure chart={result.chart} />}
			{tab === "table" && <ChartTable chart={result.chart} />}
			{tab === "code" && <CodeBlock source={code} language="json" />}
		</PreviewFrame>
	)
}
