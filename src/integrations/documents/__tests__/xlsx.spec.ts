import ExcelJS from "exceljs"
import { createXlsx } from "../xlsx"

async function read(markdown: string) {
	const workbook = new ExcelJS.Workbook()
	const file = await createXlsx(markdown)
	await workbook.xlsx.load(new Uint8Array(file).buffer)
	return workbook
}
const table = (...cells: string[]) => `|H|\n|-|\n${cells.map((cell) => `|${cell}|`).join("\n")}`

describe("createXlsx", () => {
	it("gives each table its own sheet with a permitted and unique name", async () => {
		const long = "A very long heading that Excel cannot use"
		const workbook = await read(
			`## Q1/Q2: [cost]\n\n${table("1")}\n\n${table("2")}\n\n## ${long}\n\n${table("3")}\n\n## History\n\n${table("4")}`,
		)
		expect(workbook.worksheets.map(({ name }) => name)).toEqual([
			"Q1 Q2 cost",
			"Q1 Q2 cost 2",
			"A very long heading that Excel",
			"History 2",
		])
	})

	it("writes numbers as numbers, and keeps other text", async () => {
		const values = ["1,200", "12.5%", "-$5.50", "007", "1234567890123456", "1.2.3", "**7**", "2026-01-05", ""]
		const sheet = (await read(table(...values))).worksheets[0]
		const cells = values.map((_, i) => sheet.getCell(i + 2, 1))
		expect(cells.map(({ value }) => value)).toEqual([
			1200,
			0.125,
			-5.5,
			"007",
			"1234567890123456",
			"1.2.3",
			7,
			"2026-01-05",
			null,
		])
		expect(cells.slice(0, 3).map(({ numFmt }) => numFmt)).toEqual(["#,##0", "0.0%", '"$"#,##0.00'])
	})

	it("permits simple formulas only", async () => {
		const good = [
			"=SUM(A2:A5)",
			'=IF(A2>1,"a|b","no")',
			"=A2*1.2",
			"=-(A2+A$3)*10%",
			'=SUMIF(A2:A5,">1")',
			"=ROUND(SUM(A2,A3)/2,1)",
		]
		const bad = [
			"=cmd\\|'/c calc'!A0",
			'=HYPERLINK("http://a.example")',
			'=WEBSERVICE("http://a.example")',
			"='[other.xlsx]S'!A1",
			'=SUM("a")&CALL("x")',
			'="a"&"(" & EXEC ("x")',
			"=====",
			"=1+",
			"=SUM(A1:A2",
			"= 5 items",
			"=SUM()",
			"=ROUND(A1)",
			"=SUMIF(1,2)",
			"=A0",
			"=COUNTIFS(A1,1,B1)",
			"=SUMIFS(A1,B1,1,C1)",
			`=${"1+".repeat(5000)}1`,
			"=XFE1",
			"=(1))",
			"=" + "(".repeat(500),
		]
		const sheet = (await read(table(...good.map((text) => text.replace("|", "\\|")), ...bad))).worksheets[0]
		const values = [...good, ...bad].map((_, i) => sheet.getCell(i + 2, 1).value)
		expect(values.slice(0, good.length)).toEqual(good.map((text) => ({ formula: text.slice(1) })))
		expect(values.slice(good.length).every((value) => typeof value === "string")).toBe(true)
	})

	it("gives a total the currency of its amounts", async () => {
		const sheet = (
			await read(
				"|A|B|C|D|\n|-|-|-|-|\n|$5|$6|=A2+B2|=A2/B2|\n|=SUM(A2:A2)|=COUNT(B2:B2)|=1+1|3|\n|=A2*D3|=A2+D3|=SUM(C2:C2)||",
			)
		).worksheets[0]
		const amount = '"$"#,##0.00'
		expect(["C2", "A3", "A4", "C4"].map((name) => sheet.getCell(name).numFmt)).toEqual(Array(4).fill(amount))
		expect(["D2", "B3", "C3", "B4"].map((name) => sheet.getCell(name).numFmt)).toEqual(Array(4).fill(undefined))
	})

	it("gives no currency to a total of different currencies", async () => {
		const mixed = (await read(table("$1", "€5", "$3", "=SUM(A2:A4)"))).worksheets[0]
		expect(mixed.getCell("A5").numFmt).toBeUndefined()
		const gap = (await read(table("text", "$5", "7", "=SUM(A2:A4)"))).worksheets[0]
		expect(gap.getCell("A5").numFmt).toBe('"$"#,##0.00')
	})

	it("writes the values of a chart, and needs a table", async () => {
		const spec = {
			type: "bar",
			title: "Cost",
			unit: "%",
			labels: ["Q1"],
			series: [{ name: "Card", data: [100 / 3] }],
		}
		const sheet = (await read("```chart\n" + JSON.stringify(spec) + "\n```")).worksheets[0]
		expect(sheet.name).toBe("Cost")
		expect(sheet.getRow(2).values).toEqual([undefined, "Q1", 100 / 3])
		expect(sheet.getCell(1, 2).value).toBe("Card (%)")
		await expect(createXlsx("|A|\n|-|\n|1|\n\n```chart\n{}\n```")).rejects.toThrow("chart is not correct")
		await expect(createXlsx("Only text")).rejects.toThrow("at least one Markdown table")
	})
})
