import ExcelJS from "exceljs"
import { parseChart, type Chart } from "../../shared/chartSpec"
import { readFormula } from "./formula"
import { isChart, plainText, readMarkdown, type Cell } from "./markdown"

/** `value` is a number from a chart. */
type SheetCell = Cell & { value?: number }
interface Sheet {
	name: string
	rows: SheetCell[][]
}

/** Excel keeps 15 digits. A longer number, such as a card or order number, must stay text. */
const MAX_DIGITS = 15
const MAX_CELL_TEXT = 32_767

interface Amount {
	column: number
	row: number
	currency: string
}

/** Returns the currency of a total. A count, a ratio or a comparison of amounts is not an amount. */
function totalCurrency(formula: string, amounts: Amount[]) {
	const names = [...formula.matchAll(/[A-Z]+(?=\()/g)].map(([name]) => name)
	if (/[/^&<>="]/.test(formula) || !names.every((name) => /^(SUM|AVERAGE|MIN|MAX|MEDIAN|ABS|ROUND.*)$/.test(name)))
		return undefined
	const refs = [...formula.matchAll(/\$?([A-Z]+)\$?(\d+)(?::\$?([A-Z]+)\$?(\d+))?/g)]
	const currencies = refs.flatMap(([, column, row, endColumn = column, endRow = row]) => {
		const [left, right] = [column, endColumn]
			.map((name) => [...name].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0))
			.sort((a, b) => a - b)
		const [top, bottom] = [Number(row), Number(endRow)].sort((a, b) => a - b)
		const found = amounts.filter(
			(amount) => amount.column >= left && amount.column <= right && amount.row >= top && amount.row <= bottom,
		)
		return found.length ? found.map(({ currency }) => currency) : [undefined]
	})
	// An amount times a quantity is an amount. All parts of a sum must be amounts.
	const found = new Set(formula.includes("*") ? currencies.filter(Boolean) : currencies)
	return found.size === 1 ? [...found][0] : undefined
}

function readValue(text: string): { value: ExcelJS.CellValue; format?: string } {
	if (text.length > 1 && text.startsWith("=")) {
		const formula = readFormula(text.slice(1))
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

function chartRows(chart: Chart): SheetCell[][] {
	const row = (values: (string | number | null)[]): SheetCell[] =>
		values.map((value, i) => ({
			parts: [{ text: String(value ?? "") }],
			align: i ? "right" : "left",
			...(typeof value === "number" && { value }),
		}))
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
	const add = (title: string, rows: SheetCell[][]) => {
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
			if (!result.ok) throw new Error(`A chart is not correct. ${result.error}`)
			add(result.chart.title || heading, chartRows(result.chart))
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
		const amounts: Amount[] = []
		rows.forEach((row, rowIndex) => {
			row.forEach(({ parts, align, value: number }, column) => {
				const text = plainText(parts).trim().slice(0, MAX_CELL_TEXT)
				const cell = sheet.getCell(rowIndex + 1, column + 1)
				const { value, format }: ReturnType<typeof readValue> =
					number !== undefined ? { value: number } : rowIndex ? readValue(text) : { value: text }
				if (text) cell.value = value
				if (format) cell.numFmt = format
				const total =
					value && typeof value === "object" && "formula" in value && value.formula
						? totalCurrency(value.formula, amounts)
						: undefined
				if (total) cell.numFmt = `${total}#,##0.00`
				const currency = total ?? format?.match(/^"."/)?.[0]
				if (currency) amounts.push({ column: column + 1, row: rowIndex + 1, currency })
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
