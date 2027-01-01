import {
	AlignmentType,
	BorderStyle,
	Document,
	ExternalHyperlink,
	HeadingLevel,
	LevelFormat,
	Packer,
	Paragraph,
	ShadingType,
	Table,
	TableCell,
	TableRow,
	TextRun,
	WidthType,
	type ParagraphChild,
} from "docx"
import { formatValue, parseChart, type Chart } from "../../shared/chartSpec"
import { plainText, readMarkdown, isChart, type Block, type Cell, type TextPart } from "./markdown"

const HEADINGS = [
	HeadingLevel.HEADING_1,
	HeadingLevel.HEADING_2,
	HeadingLevel.HEADING_3,
	HeadingLevel.HEADING_4,
	HeadingLevel.HEADING_5,
	HeadingLevel.HEADING_6,
]
const BULLETS = ["•", "◦", "▪"]
const NUMBERS = [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN]
/** Word has nine list levels. */
const LEVELS = Array.from({ length: 9 }, (_, level) => level)
const CODE_FONT = "Consolas"
/** In half points. The text of the document has 22. */
const CODE_SIZE = 20
const LINE = { style: BorderStyle.SINGLE, size: 4, color: "BFC5CD" }
/** The text width of an A4 page with the margins of Word, in twentieths of a point. */
const TEXT_WIDTH = 9026
const indent = (level: number) => ({ left: 720 * (level + 1), hanging: 360 })
const ALIGNMENT = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT }

function runs(parts: TextPart[], bold?: boolean): ParagraphChild[] {
	return parts
		.map((part) => {
			const children = part.text.split("\n").map(
				(text, i) =>
					new TextRun({
						text,
						break: i ? 1 : undefined,
						bold: part.bold || bold,
						italics: part.italic,
						strike: part.strike,
						font: part.code ? CODE_FONT : undefined,
						size: part.code ? CODE_SIZE : undefined,
						style: part.link ? "Hyperlink" : undefined,
					}),
			)
			return part.link ? new ExternalHyperlink({ link: part.link, children }) : children
		})
		.flat()
}

function table(rows: Extract<Block, { type: "table" }>["rows"]) {
	const columns = rows[0].length
	const width = Math.floor(TEXT_WIDTH / columns)
	return new Table({
		width: { size: width * columns, type: WidthType.DXA },
		borders: { top: LINE, bottom: LINE, left: LINE, right: LINE, insideHorizontal: LINE, insideVertical: LINE },
		columnWidths: Array.from({ length: columns }, () => width),
		rows: rows.map(
			(cells, row) =>
				new TableRow({
					tableHeader: row === 0,
					cantSplit: true,
					children: cells.map(
						({ parts, align }) =>
							new TableCell({
								width: { size: width, type: WidthType.DXA },
								margins: { top: 60, bottom: 60, left: 100, right: 100 },
								shading: row ? undefined : { type: ShadingType.CLEAR, fill: "E8EDF3" },
								children: [
									new Paragraph({
										alignment: ALIGNMENT[align],
										spacing: { after: 0 },
										children: runs(parts, row === 0),
									}),
								],
							}),
					),
				}),
		),
	})
}

/** The library cannot draw charts, so the document shows the values. */
function chartTable(chart: Chart): (Paragraph | Table)[] {
	const row = (values: string[]): Cell[] =>
		values.map((text, i) => ({ parts: [{ text }], align: i ? "right" : "left" }))
	const value = (number: number | null) => (number === null ? "" : formatValue(number, chart.unit))
	const names = chart.series.map(({ name }) => name || chart.yLabel || "Value")
	const rows =
		chart.type === "scatter"
			? [
					row(["Series", chart.xLabel || "X", chart.yLabel || "Y"]),
					...chart.series.flatMap(({ points }, i) =>
						points.map(([x, y]) => row([names[i], formatValue(x), value(y)])),
					),
				]
			: [
					row([chart.xLabel ?? "", ...names]),
					...chart.labels.map((label, i) =>
						row([label, ...chart.series.map(({ values }) => value(values[i]))]),
					),
				]
	const title = chart.title ? [new Paragraph({ keepNext: true, children: runs([{ text: chart.title }], true) })] : []
	return [...title, table(rows), new Paragraph({})]
}

function write(block: Block): (Paragraph | Table)[] {
	switch (block.type) {
		case "heading":
			return [new Paragraph({ heading: HEADINGS[block.level - 1], children: runs(block.parts) })]
		case "item":
			return [
				new Paragraph({
					// The box of a task takes the place of the mark.
					...(block.task
						? { indent: indent(Math.min(block.level, LEVELS.length - 1)) }
						: {
								numbering: {
									reference: block.ordered ? `numbers-${block.start}` : "bullets",
									level: Math.min(block.level, LEVELS.length - 1),
									instance: block.list,
								},
							}),
					spacing: { after: 60 },
					children: runs(block.parts),
				}),
			]
		case "code": {
			if (isChart(block)) {
				const result = parseChart(block.text)
				if (result.ok) return chartTable(result.chart)
			}
			return [
				new Paragraph({
					shading: { type: ShadingType.CLEAR, fill: "F3F4F6" },
					alignment: AlignmentType.LEFT,
					children: runs([{ text: block.text, code: true }]),
				}),
			]
		}
		case "table":
			// Word joins two tables without a paragraph between them.
			return [table(block.rows), new Paragraph({})]
		case "rule":
			return [
				new Paragraph({
					border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "BFC5CD", space: 1 } },
				}),
			]
		case "paragraph":
			return [
				new Paragraph({
					children: runs(block.parts),
					...(block.indent && { indent: { left: 720 * block.indent } }),
					...(block.quote && {
						indent: { left: 720 * (block.indent ?? 0) + 360 },
						border: { left: { style: BorderStyle.SINGLE, size: 18, color: "BFC5CD", space: 12 } },
					}),
				}),
			]
	}
}

/** Creates a Word file from Markdown. */
export async function createDocx(markdown: string): Promise<Buffer> {
	const blocks = readMarkdown(markdown)
	const starts = new Set(blocks.flatMap((block) => (block.type === "item" && block.ordered ? [block.start] : [])))
	const heading = blocks.find((block) => block.type === "heading")
	const document = new Document({
		title: heading ? plainText(heading.parts) : undefined,
		creator: "Zoo Code",
		styles: {
			default: {
				document: {
					run: { font: "Calibri", size: 22 },
					paragraph: { spacing: { after: 140, line: 276 } },
				},
				heading1: {
					run: { size: 36, bold: true, color: "1F3A5F" },
					paragraph: { spacing: { before: 320, after: 140 } },
				},
				heading2: {
					run: { size: 28, bold: true, color: "1F3A5F" },
					paragraph: { spacing: { before: 280, after: 120 } },
				},
				heading3: {
					run: { size: 24, bold: true, color: "1F3A5F" },
					paragraph: { spacing: { before: 220, after: 100 } },
				},
			},
		},
		numbering: {
			config: [
				{
					reference: "bullets",
					levels: LEVELS.map((level) => ({
						level,
						format: LevelFormat.BULLET,
						text: BULLETS[level % BULLETS.length],
						style: { paragraph: { indent: indent(level) } },
					})),
				},
				...[...starts].map((start) => ({
					reference: `numbers-${start}`,
					levels: LEVELS.map((level) => ({
						level,
						start,
						format: NUMBERS[level % NUMBERS.length],
						text: `%${level + 1}.`,
						style: { paragraph: { indent: indent(level) } },
					})),
				})),
			],
		},
		sections: [
			{ properties: { page: { size: { width: 11906, height: 16838 } } }, children: blocks.flatMap(write) },
		],
	})
	return Packer.toBuffer(document)
}
