import JSZip from "jszip"
import PptxGenJS from "pptxgenjs"
import { parseChart, type Chart } from "../../shared/chartSpec"
import { isChart, plainText, readMarkdown, type Block, type TextPart } from "./markdown"

type Slide = PptxGenJS.Slide
type Run = PptxGenJS.TextProps
type Row = Extract<Block, { type: "table" }>["rows"][number]
/** A part of a slide. `height` is an estimate, because only PowerPoint knows the real text sizes. */
type Piece = { height: number; spaced?: boolean } & (
	| { type: "text"; runs: Run[] }
	| { type: "code"; text: string }
	| { type: "table"; rows: Row[] }
	| { type: "chart"; chart: Chart }
)

// All positions are in inches, and all text sizes are in points.
const LEFT = 0.6
const WIDTH = 12.13
const TOP = 1.45
const HEIGHT = 5.45
const GAP = 0.2
const TEXT_SIZE = 18
const SMALL_SIZE = 14
const MIN_CHART_HEIGHT = 3
const INDENT = 0.4
const CELL_PADDING = 0.16
const FONT = "Calibri"
const CODE_FONT = "Consolas"
const INK = "24292F"
const MUTED = "57606A"
const ACCENT = "1F3A5F"
const LINE = "D0D7DE"
/** The chart colors of the chat on a light background. */
const COLORS = ["257DE0", "F47230", "00B894", "F2A600", "EE7FAC", "008A17", "6A4CE2", "EC4647"]
const NUMBER_STYLES = ["arabicPeriod", "alphaLcPeriod", "romanLcPeriod"] as const

const lineHeight = (size: number) => (size * 1.2) / 72
/** Wide characters, such as Chinese ones, use the full text size. */
const textWidth = (text: string, size: number, mono = false) =>
	(Array.from(text).reduce((sum, char) => sum + (char > "\u2E7F" ? 1 : mono ? 0.56 : 0.5), 0) * size) / 72
const lineCount = (text: string, size: number, width: number, mono = false) =>
	text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidth(line, size, mono) / width)), 0)

function runs(parts: TextPart[], style: PptxGenJS.TextPropsOptions = {}): Run[] {
	return parts.flatMap((part) =>
		part.text.split("\n").map((text, i) => ({
			text,
			options: {
				...style,
				...(part.bold && { bold: true }),
				...(part.italic && { italic: true }),
				...(part.strike && { strike: true }),
				...(part.code && { fontFace: CODE_FONT }),
				...(part.link && { hyperlink: { url: part.link } }),
				...(i > 0 && { softBreakBefore: true }),
			},
		})),
	)
}

/** Cuts text without spaces, such as a long link or Chinese text, into pieces that fit on one line. */
function cutWord(word: string, width: number, size: number): string[] {
	if (textWidth(word, size) <= width) return [word]
	const chars = Array.from(word)
	const count = Math.max(1, Math.floor((width * 72) / size))
	return Array.from({ length: Math.ceil(chars.length / count) }, (_, i) =>
		chars.slice(i * count, (i + 1) * count).join(""),
	)
}

/** Cuts text that is higher than the limit. */
function splitParts(parts: TextPart[], width: number, size = TEXT_SIZE, height = HEIGHT): TextPart[][] {
	if (lineCount(plainText(parts), size, width) * lineHeight(size) <= height) return [parts]
	const words = parts.flatMap((part) =>
		(part.text.match(/\n|\S+[^\S\n]*|[^\S\n]+/g) ?? []).flatMap((word) =>
			cutWord(word, width, size).map((text) => ({ ...part, text })),
		),
	)
	// A line breaks between words, so a part of each line stays empty.
	const length = ({ text }: TextPart) => (text === "\n" ? width : Math.min(width, textWidth(text, size) * 1.15))
	return chunk(words, length, width * Math.floor(height / lineHeight(size))).map(({ items }) => items)
}

/** Continues a table row that is higher than one slide in more rows. */
function splitRow(row: Row, width: number, height: number): Row[] {
	const cells = row.map(({ parts }) =>
		splitParts(parts, width - CELL_PADDING * 2, SMALL_SIZE, (height - CELL_PADDING) * 0.85),
	)
	return Array.from({ length: Math.max(...cells.map(({ length }) => length)) }, (_, i) =>
		row.map(({ align }, column) => ({ align, parts: cells[column][i] ?? [] })),
	)
}

function chunk<T>(items: T[], height: (item: T) => number, limit: number): { items: T[]; height: number }[] {
	const result: { items: T[]; height: number }[] = []
	for (const item of items) {
		const size = height(item)
		const last = result[result.length - 1]
		if (last && last.height + size <= limit) {
			last.items.push(item)
			last.height += size
		} else result.push({ items: [item], height: size })
	}
	return result
}

const rowHeight = (row: Row, width: number) =>
	Math.max(...row.map(({ parts }) => lineCount(plainText(parts), SMALL_SIZE, width - CELL_PADDING * 2))) *
		lineHeight(SMALL_SIZE) +
	CELL_PADDING

/** Turns a block into parts that each fit on one slide. `numbers` counts the items of each list. */
function toPieces(block: Block, numbers: Map<number, number>): Piece[] {
	switch (block.type) {
		case "heading":
			return [
				{
					type: "text",
					height: lineHeight(TEXT_SIZE) + 0.1,
					spaced: true,
					runs: paragraph(block.parts, { bold: true, color: ACCENT }),
				},
			]
		case "paragraph": {
			const level = Math.min(block.indent ?? 0, 6)
			const width = WIDTH - INDENT * level
			return splitParts(block.parts, width).map((parts) => ({
				type: "text",
				height: lineCount(plainText(parts), TEXT_SIZE, width) * lineHeight(TEXT_SIZE) + 0.12,
				runs: paragraph(parts, block.quote ? { italic: true, color: MUTED } : {}, {
					...(level && { indentLevel: level }),
				}),
			}))
		}
		case "item": {
			const level = Math.min(block.level, 5)
			const width = WIDTH - INDENT * (level + 1)
			const number = numbers.get(block.list) ?? block.start
			numbers.set(block.list, number + 1)
			return splitParts(block.parts, width).map((parts, i) => ({
				type: "text",
				height: lineCount(plainText(parts), TEXT_SIZE, width) * lineHeight(TEXT_SIZE) + 0.08,
				runs: paragraph(
					parts,
					{},
					{
						indentLevel: level,
						// The rest of a long item has no mark of its own.
						...(!i &&
							!block.task && {
								bullet: block.ordered
									? {
											type: "number",
											style: NUMBER_STYLES[level % NUMBER_STYLES.length],
											numberStartAt: Math.min(Math.max(number, 1), 32_767),
										}
									: { indent: 18 },
							}),
					},
				),
			}))
		}
		case "code": {
			if (isChart(block)) {
				const result = parseChart(block.text)
				if (result.ok) return [{ type: "chart", height: MIN_CHART_HEIGHT, chart: result.chart }]
			}
			const size = (line: string) => lineCount(line, SMALL_SIZE, WIDTH - 0.3, true) * lineHeight(SMALL_SIZE)
			const lines = block.text.replace(/\t/g, "    ").split("\n")
			return chunk(lines, size, HEIGHT - 0.3).map(({ items, height }) => ({
				type: "code",
				height: height + 0.3,
				text: items.join("\n"),
			}))
		}
		case "table": {
			const [header, ...rows] = block.rows
			const width = WIDTH / header.length
			const top = rowHeight(header, width)
			const parts = rows.flatMap((row) => splitRow(row, width, HEIGHT - top))
			const pages = chunk(parts, (row) => rowHeight(row, width), HEIGHT - top)
			if (!pages.length) return [{ type: "table", height: top, rows: [header] }]
			return pages.map(({ items, height }) => ({ type: "table", height: top + height, rows: [header, ...items] }))
		}
		case "rule":
			return []
	}
}

/** The library reads the paragraph options from the first run only, and `breakLine` from the last one. */
function paragraph(parts: TextPart[], style: PptxGenJS.TextPropsOptions, first: PptxGenJS.TextPropsOptions = {}) {
	const result = runs(parts.length ? parts : [{ text: "" }], style)
	Object.assign(result[0].options ?? {}, first)
	Object.assign(result[result.length - 1].options ?? {}, { breakLine: true })
	return result
}

function numberFormat({ unit }: Chart, values: (number | null)[]) {
	const whole = values.every((value) => value === null || Number.isInteger(value))
	// The axis can have steps below one. Then whole numbers would repeat on it.
	const number = whole && values.some((value) => Math.abs(value ?? 0) >= 10) ? "#,##0" : "General"
	const text = unit.replace(/["\\]/g, "")
	if (!text) return number
	if (/^\p{Sc}$/u.test(text)) return `"${text}"${number}`
	return `${number}"${text === "%" ? text : ` ${text}`}"`
}

function addChart(pptx: PptxGenJS, slide: Slide, chart: Chart, y: number, height: number) {
	const several = chart.series.length > 1
	const values =
		chart.type === "scatter"
			? chart.series.flatMap(({ points }) => points.map(([, value]) => value))
			: chart.series.flatMap((series) => series.values)
	const options: PptxGenJS.IChartOpts = {
		x: LEFT,
		y,
		w: WIDTH,
		h: height,
		chartColors: chart.type === "pie" ? COLORS : COLORS.slice(0, chart.series.length),
		showTitle: !!chart.title,
		title: chart.title,
		titleFontSize: 16,
		titleColor: INK,
		titleFontFace: FONT,
		showLegend: several || chart.type === "pie",
		legendPos: "b",
		legendFontSize: 12,
		legendColor: INK,
		legendFontFace: FONT,
		catAxisLabelFontSize: 12,
		valAxisLabelFontSize: 12,
		catAxisLabelColor: MUTED,
		valAxisLabelColor: MUTED,
		catAxisLabelFontFace: FONT,
		valAxisLabelFontFace: FONT,
		valAxisLabelFormatCode: numberFormat(chart, values),
		dataLabelFormatCode: numberFormat(chart, values),
		valGridLine: { color: LINE, size: 0.75 },
		catGridLine: { style: "none" },
		valAxisLineShow: false,
		...(chart.xLabel && { showCatAxisTitle: true, catAxisTitle: chart.xLabel, catAxisTitleFontSize: 12 }),
		...(chart.yLabel && { showValAxisTitle: true, valAxisTitle: chart.yLabel, valAxisTitleFontSize: 12 }),
	}
	if (chart.type === "scatter") {
		// All series share one list of x values. A series has no value for the x values of the others.
		const all = chart.series.flatMap(({ points }, series) => points.map(([x, value]) => ({ x, value, series })))
		const data = [
			{ name: chart.xLabel || "X", values: all.map(({ x }) => x) },
			...chart.series.map(({ name }, i) => ({
				name: name || chart.yLabel || "Y",
				values: all.map(({ value, series }) => (series === i ? value : null)) as number[],
			})),
		]
		slide.addChart(pptx.ChartType.scatter, data, { ...options, lineSize: 0, lineDataSymbolSize: 8 })
		return
	}
	const data = chart.series.map(({ name, values }) => ({
		name: name || chart.yLabel || chart.title || "Value",
		labels: chart.labels,
		values: values as number[],
	}))
	switch (chart.type) {
		case "bar":
		case "stacked-bar":
			slide.addChart(pptx.ChartType.bar, data, {
				...options,
				barGrouping: chart.type === "bar" ? "clustered" : "stacked",
				barGapWidthPct: 60,
			})
			break
		case "line":
			slide.addChart(pptx.ChartType.line, data, { ...options, lineSize: 2.25, lineDataSymbolSize: 6 })
			break
		case "area":
			slide.addChart(pptx.ChartType.area, data, { ...options, chartColorsOpacity: 60 })
			break
		case "pie":
			slide.addChart(pptx.ChartType.pie, data, {
				...options,
				showPercent: true,
				dataLabelFormatCode: "0%",
				showLeaderLines: true,
				dataLabelColor: INK,
				dataLabelPosition: "outEnd",
				dataLabelFontSize: 12,
			})
	}
}

function addPieces(pptx: PptxGenJS, slide: Slide, pieces: Piece[]) {
	const charts = pieces.filter(({ type }) => type === "chart").length
	const used = pieces.reduce((sum, { height }) => sum + height + GAP, -GAP)
	// Charts use the free space of the slide.
	const extra = charts ? Math.max(0, HEIGHT - used) / charts : 0
	let y = TOP
	for (let i = 0; i < pieces.length; i++) {
		const piece = pieces[i]
		let { height } = piece
		const box = { x: LEFT, y, w: WIDTH, fontFace: FONT, color: INK, valign: "top" as const }
		switch (piece.type) {
			case "text": {
				// One text box holds all text up to the next table, chart or code.
				const text = [...piece.runs]
				for (let next = pieces[i + 1]; next?.type === "text"; next = pieces[++i + 1]) {
					text.push(...next.runs)
					height += next.height
				}
				slide.addText(text, { ...box, h: height, margin: 0, fontSize: TEXT_SIZE, paraSpaceAfter: 6 })
				break
			}
			case "code":
				slide.addText(
					piece.text.split("\n").map((text) => ({ text, options: { breakLine: true } })),
					{
						...box,
						h: height,
						margin: 8,
						fontFace: CODE_FONT,
						fontSize: SMALL_SIZE,
						fill: { color: "F6F8FA" },
					},
				)
				break
			case "table":
				slide.addTable(
					piece.rows.map((row, index) =>
						row.map(({ parts, align }) => ({
							text: runs(parts.length ? parts : [{ text: "" }]),
							options: {
								align,
								bold: index === 0,
								...(index === 0 && { fill: { color: "E8EDF3" } }),
							},
						})),
					),
					{
						...box,
						colW: piece.rows[0].map(() => WIDTH / piece.rows[0].length),
						fontSize: SMALL_SIZE,
						valign: "top",
						border: { type: "solid", pt: 0.75, color: LINE },
					},
				)
				break
			case "chart":
				height += extra
				addChart(pptx, slide, piece.chart, y, height)
		}
		y += height + GAP
	}
}

interface Section {
	title?: Extract<Block, { type: "heading" }>
	blocks: Block[]
}

/** Headings of level 1 and 2, and horizontal lines, start a new slide. */
function toSections(blocks: Block[]) {
	const sections: Section[] = [{ blocks: [] }]
	for (const block of blocks) {
		const last = sections[sections.length - 1]
		if (block.type === "heading" && block.level <= 2) sections.push({ title: block, blocks: [] })
		else if (block.type === "rule") sections.push({ title: last.title, blocks: [] })
		else last.blocks.push(block)
	}
	return sections.filter(({ title, blocks }, i) => blocks.length || (title && title !== sections[i - 1]?.title))
}

/** A main heading with no more than a short text, such as the title and the author. */
const isCover = ({ title, blocks }: Section) =>
	title?.level === 1 &&
	blocks.length <= 2 &&
	blocks.every((block) => block.type === "paragraph" && plainText(block.parts).length <= 150)

/**
 * The library repeats the paragraph settings before each run, but the format permits them only at the start.
 * It also gives a table the ID of another shape, and lists slide masters that do not exist.
 * PowerPoint can report each of these as damage.
 */
async function repair(file: Buffer) {
	const zip = await JSZip.loadAsync(file)
	for (const slide of zip.file(/^ppt\/slides\/slide\d+\.xml$/)) {
		const xml = await slide.async("string")
		let id = 0
		const unique = xml.replace(/(<p:cNvPr\b[^>]*?\bid=")\d+"/g, (_, start: string) => `${start}${++id}"`)
		const fixed = unique.replace(/<a:p>.*?<\/a:p>/gs, (paragraph) => {
			let first = true
			return paragraph.replace(/<a:pPr\b[^>]*(?:\/>|>.*?<\/a:pPr>)/gs, (settings) => {
				const keep = first
				first = false
				return keep ? settings : ""
			})
		})
		zip.file(slide.name, fixed)
	}
	const list = zip.file("[Content_Types].xml")
	if (list) {
		const xml = await list.async("string")
		zip.file(
			list.name,
			xml.replace(/<Override PartName="\/([^"]+)"[^>]*\/>/g, (entry, part: string) =>
				zip.file(part) ? entry : "",
			),
		)
	}
	return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
}

/** Creates a PowerPoint file from Markdown. */
export async function createPptx(markdown: string): Promise<Buffer> {
	const pptx = new PptxGenJS()
	pptx.layout = "LAYOUT_WIDE"
	pptx.author = "Zoo Code"
	pptx.theme = { headFontFace: FONT, bodyFontFace: FONT }
	const sections = toSections(readMarkdown(markdown))
	const main = sections.find(({ title }) => title)?.title
	if (main) pptx.title = plainText(main.parts)
	if (!sections.length) pptx.addSlide()

	for (const section of sections) {
		const title = section.title ? plainText(section.title.parts) : ""
		if (isCover(section)) {
			const slide = pptx.addSlide()
			slide.background = { color: ACCENT }
			const size = lineCount(title, 40, WIDTH) > 3 ? 26 : 40
			const style = { x: LEFT, w: WIDTH, margin: 0, fontFace: FONT, color: "FFFFFF" }
			slide.addText(title, { ...style, y: 1.6, h: 2.3, fontSize: size, bold: true, valign: "bottom" })
			const text = section.blocks.flatMap((block) => ("parts" in block ? paragraph(block.parts, {}) : []))
			if (text.length) slide.addText(text, { ...style, y: 4.15, h: 1.8, fontSize: 20, valign: "top" })
			continue
		}
		const numbers = new Map<number, number>()
		const pieces = section.blocks.flatMap((block) => toPieces(block, numbers))
		const pages: Piece[][] = [[]]
		let used = 0
		for (const [i, piece] of pieces.entries()) {
			const page = pages[pages.length - 1]
			const gap = page.length && !(piece.type === "text" && page[page.length - 1].type === "text") ? GAP : 0
			// Keep a small heading together with the part after it.
			const after = piece.spaced ? Math.min(pieces[i + 1]?.height ?? 0, HEIGHT - piece.height) : 0
			if (page.length && used + gap + piece.height + after > HEIGHT + 0.01) {
				pages.push([piece])
				used = piece.height
			} else {
				page.push(piece)
				used += gap + piece.height
			}
		}
		for (const page of pages) {
			const slide = pptx.addSlide()
			slide.addText(title, {
				x: LEFT,
				y: 0.4,
				w: WIDTH,
				h: 0.9,
				margin: 0,
				fontFace: FONT,
				fontSize: lineCount(title, 28, WIDTH) > 2 ? 18 : 28,
				bold: true,
				color: ACCENT,
				valign: "middle",
			})
			slide.slideNumber = { x: 12.3, y: 7, w: 0.6, h: 0.3, fontSize: 10, color: MUTED, fontFace: FONT }
			addPieces(pptx, slide, page)
		}
	}
	const file = await pptx.write({ outputType: "nodebuffer" })
	if (!Buffer.isBuffer(file)) throw new Error("The PowerPoint file could not be created.")
	return repair(file)
}
