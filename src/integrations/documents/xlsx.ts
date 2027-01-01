import ExcelJS from "exceljs"
import { parseChart, type Chart } from "../../shared/chartSpec"
import { isChart, plainText, readMarkdown, type Cell } from "./markdown"

interface Sheet {
	name: string
	rows: Cell[][]
}

const FUNCTIONS = new Set(
	(
		"SUM AVERAGE MIN MAX COUNT COUNTA COUNTIF COUNTIFS SUMIF SUMIFS AVERAGEIF SUMPRODUCT MEDIAN PRODUCT " +
		"ROUND ROUNDUP ROUNDDOWN INT ABS MOD POWER SQRT IF IFERROR AND OR NOT"
	).split(" "),
)
/** Excel keeps 15 digits. A longer number, such as a card or order number, must stay text. */
const MAX_DIGITS = 15
const MAX_CELL_TEXT = 32_767

/** Other formulas can open links, read other files or start programs, so they stay text. */
function readFormula(text: string) {
	const formula = text.slice(1)
	// Text in quotes cannot run, but it can hide the other parts from this check.
	const code = formula.replace(/"[^"]*"/g, '""')
	if (!/^[A-Za-z0-9$:,+\-*/^()<>=.%&" ]+$/.test(code)) return undefined
	const names = [...code.matchAll(/([A-Za-z][A-Za-z0-9.]*)\s*\(/g)].map(([, name]) => name.toUpperCase())
	return names.every((name) => FUNCTIONS.has(name)) ? formula : undefined
}

function readValue(text: string): { value: ExcelJS.CellValue; format?: string } {
	if (text.length > 1 && text.startsWith("=")) {
		const formula = readFormula(text)
		if (formula) return { value: { formula } }
	}
	const match = text.match(/^(-?)([$€£¥₹]?)((?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?)(%?)$/)
	if (!match || (match[2] && match[4]) || match[3].replace(/\D/g, "").length > MAX_DIGITS) return { value: text }
	const [, sign, currency, digits, percent] = match
	const decimals = digits.split(".")[1]?.length ?? 0
	const number = Number(sign + digits.replace(/,/g, ""))
	const places = decimals ? "." + "0".repeat(decimals) : ""
	if (percent) return { value: Number((number / 100).toPrecision(MAX_DIGITS)), format: `0${places}%` }
	if (currency) return { value: number, format: `"${currency}"#,##0${places}` }
	return { value: number, format: (digits.includes(",") ? "#,##0" : "0") + places }
}

function chartRows(chart: Chart): Cell[][] {
	const row = (values: (string | number | null)[]): Cell[] =>
		values.map((value, i) => ({ parts: [{ text: String(value ?? "") }], align: i ? "right" : "left" }))
	const unit = chart.unit ? ` (${chart.unit})` : ""
	const names = chart.series.map(({ name }) => name || chart.yLabel || "Value")
	if (chart.type === "scatter")
		return [
			row(["Series", chart.xLabel || "X", (chart.yLabel || "Y") + unit]),
			...chart.series.flatMap(({ points }, i) => points.map(([x, y]) => row([names[i], x, y]))),
		]
	return [
		row([chart.xLabel ?? "", ...names.map((name) => name + unit)]),
		...chart.labels.map((label, i) => row([label, ...chart.series.map(({ values }) => values[i])])),
	]
}

/** Each table and chart becomes a sheet with the name of the heading before it. */
function toSheets(markdown: string) {
	const sheets: Sheet[] = []
	const used = new Set<string>()
	let heading = ""
	const add = (title: string, rows: Cell[][]) => {
		// Excel does not permit these characters, a quote at the ends, more than 31 characters, or "History".
		const base =
			title
				.replace(/[\\/?*[\]:]/g, " ")
				.replace(/\s+/g, " ")
				.replace(/^[' ]+|[' ]+$/g, "") || "Sheet"
		let name = ""
		for (let count = 1; !name || used.has(name.toLowerCase()) || name.toLowerCase() === "history"; count++) {
			const suffix = count > 1 ? ` ${count}` : ""
			name = base.slice(0, 31 - suffix.length).replace(/[' ]+$/, "") + suffix
		}
		used.add(name.toLowerCase())
		sheets.push({ name, rows })
	}
	for (const block of readMarkdown(markdown)) {
		if (block.type === "heading") heading = plainText(block.parts)
		if (block.type === "table") add(heading, block.rows)
		if (block.type === "code" && isChart(block)) {
			const result = parseChart(block.text)
			if (result.ok) add(result.chart.title || heading, chartRows(result.chart))
		}
	}
	return sheets
}

/** Creates an Excel file from the tables in Markdown. */
export async function createXlsx(markdown: string): Promise<Buffer> {
	const sheets = toSheets(markdown)
	if (!sheets.length) throw new Error("An Excel file needs at least one Markdown table.")
	const workbook = new ExcelJS.Workbook()
	workbook.creator = "Zoo Code"
	// The file has no results of the formulas. Excel calculates them when it opens the file.
	workbook.calcProperties.fullCalcOnLoad = true
	for (const { name, rows } of sheets) {
		const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] })
		const widths: number[] = []
		const currencies: string[] = []
		rows.forEach((row, rowIndex) => {
			let rowCurrency: string | undefined
			row.forEach(({ parts, align }, column) => {
				const text = plainText(parts).trim().slice(0, MAX_CELL_TEXT)
				const cell = sheet.getCell(rowIndex + 1, column + 1)
				const { value, format } = rowIndex ? readValue(text) : { value: text, format: undefined }
				if (text) cell.value = value
				if (format) cell.numFmt = format
				const currency = format?.match(/^"."/)?.[0]
				if (currency) currencies[column] = rowCurrency = currency
				// A total of amounts is an amount, but a count or a ratio is not.
				const sum = text.startsWith("=") && typeof value !== "string" && !/\/|COUNT/i.test(text)
				const inherited = currencies[column] ?? rowCurrency
				if (sum && inherited) cell.numFmt = `${inherited}#,##0.00`
				if (rowIndex === 0) {
					cell.font = { bold: true }
					cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EDF3" } }
				} else if (parts.length && parts.every(({ bold }) => bold)) cell.font = { bold: true }
				const isNumber = rowIndex > 0 && typeof value !== "string"
				cell.alignment = {
					vertical: "top",
					wrapText: true,
					...((align !== "left" || !isNumber) && { horizontal: align }),
				}
				const longest = Math.max(...text.split("\n").map((line) => line.length))
				widths[column] = Math.max(widths[column] ?? 8, Math.min(60, longest + 3))
			})
		})
		widths.forEach((width, i) => (sheet.getColumn(i + 1).width = width))
		sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length, column: rows[0].length } }
	}
	return Buffer.from(await workbook.xlsx.writeBuffer())
}
