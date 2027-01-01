import ExcelJS from "exceljs"
import JSZip from "jszip"
import { createPptx } from "../pptx"

async function read(markdown: string) {
	const zip = await JSZip.loadAsync(await createPptx(markdown))
	const files = Object.keys(zip.files)
	const names = files.filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
	names.sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]))
	const slides = await Promise.all(names.map((name) => zip.file(name)!.async("string")))
	const text = slides.map((xml) =>
		[...xml.replace(/<a:fld.*?<\/a:fld>/gs, "").matchAll(/<a:p>.*?<\/a:p>/gs)]
			.map(([p]) => [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(([, value]) => value).join(""))
			.filter(Boolean),
	)
	return { zip, files, slides, text }
}
const chart = (spec: object) => "```chart\n" + JSON.stringify(spec) + "\n```"

describe("createPptx", () => {
	it("starts a slide for each main heading, and a cover for the first one", async () => {
		const { text, slides } = await read(
			"# Plan\n\nBy the team\n\n## Goals\n\n- **Fast** and `small`\n  1. inner\n- safe\n\n### Later\n\ntext\n\n---\n\n## Risks\n\nNone",
		)
		expect(text).toEqual([
			["Plan", "By the team"],
			["Goals", "Fast and small", "inner", "safe", "Later", "text"],
			["Risks", "None"],
		])
		expect(slides[1]).toContain('<a:buAutoNum type="alphaLcPeriod" startAt="1"/>')
		for (const xml of slides)
			for (const [p] of xml.matchAll(/<a:p>.*?<\/a:p>/gs)) expect(p.split("<a:pPr").length).toBeLessThanOrEqual(2)
	})

	it("continues long lists, tables, code and paragraphs on more slides without losing text", async () => {
		const items = Array.from({ length: 40 }, (_, i) => `item-${i}`)
		const words = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(" ")
		const { text } = await read(
			`## A\n\n${items.map((item) => `1. ${item}`).join("\n")}\n\n## B\n\n|H|V|\n|-|-|\n${items.map((item) => `|${item}|x|`).join("\n")}\n\n` +
				`## C\n\n\`\`\`\n${items.join("\n")}\n\`\`\`\n\n## D\n\n${words}`,
		)
		const of = (title: string) => text.filter(([first]) => first === title).map(([, ...rest]) => rest)
		for (const title of ["A", "C"]) {
			expect(of(title).length).toBeGreaterThan(1)
			expect(of(title).flat()).toEqual(items)
		}
		expect(of("B").every((rows) => rows[0] === "H" && rows[1] === "V")).toBe(true)
		expect(
			of("B")
				.flat()
				.filter((value) => value.startsWith("item")),
		).toEqual(items)
		expect(of("D").length).toBeGreaterThan(1)
		expect(of("D").flat().join("")).toBe(words)
	})

	it("writes charts that the user can edit", async () => {
		const { files, zip } = await read(
			"## Cost\n\n" +
				chart({
					type: "bar",
					title: "Cost",
					unit: "%",
					labels: ["Q1", "Q2"],
					series: [{ name: "A", data: [1, null] }],
				}) +
				"\n\n" +
				chart({
					type: "scatter",
					series: [
						{ name: "a", data: [[1, 2]] },
						{ name: "b", data: [[3, 4]] },
					],
				}),
		)
		const charts = files.filter((name) => /charts\/chart\d+\.xml$/.test(name))
		expect(charts).toHaveLength(2)
		const sheet = files.find((name) => name.endsWith(".xlsx"))!
		const workbook = new ExcelJS.Workbook()
		await workbook.xlsx.load(await zip.file(sheet)!.async("arraybuffer"))
		expect(JSON.stringify(workbook.worksheets[0].getSheetValues())).toContain("Q2")
	})

	it("shows a chart with an error as code, and accepts special text", async () => {
		const { text, slides } = await read(
			'## A & <b>\n\n```chart\n{"type":"bar"}\n```\n\na\u0000 & "c" [x](https://e.example/?a=1&b=2)',
		)
		expect(text[0]).toContain("{&quot;type&quot;:&quot;bar&quot;}")
		expect(slides[0]).not.toContain("\u0000")
		for (const xml of slides) expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;|#)/)
	})

	it("gives each shape its own ID, and lists only parts that exist", async () => {
		const { slides, zip, files } = await read("## A\n\ntext\n\n|H|\n|-|\n|x|\n\ntext\n\n|I|\n|-|\n|y|")
		const ids = [...slides[0].matchAll(/<p:cNvPr\b[^>]*?\bid="(\d+)"/g)].map(([, id]) => id)
		expect(ids.length).toBeGreaterThan(4)
		expect(new Set(ids).size).toBe(ids.length)
		const list = await zip.file("[Content_Types].xml")!.async("string")
		const parts = [...list.matchAll(/PartName="\/([^"]+)"/g)].map(([, part]) => part)
		expect(parts).toContain("ppt/slides/slide1.xml")
		expect(files).toEqual(expect.arrayContaining(parts))
	})

	it("continues a table row that is higher than a slide", async () => {
		const words = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ")
		const { text } = await read(`## A\n\n|H|V|\n|-|-|\n|name|${words}|`)
		expect(text.length).toBeGreaterThan(1)
		expect(text.flatMap((slide) => slide.filter((value) => value.startsWith("word"))).join("")).toBe(words)
	})

	it("divides long text without spaces between slides", async () => {
		const chinese = "\u6587".repeat(1500)
		const page = async (markdown: string) =>
			(await read(markdown)).text.map((slide) => slide.join("").split("\u6587").length - 1)
		const slides = await page(`## A\n\n${chinese}`)
		expect(slides.reduce((sum, count) => sum + count)).toBe(1500)
		// One slide has space for 18 lines of 48 characters.
		expect(Math.max(...slides)).toBeLessThanOrEqual(18 * 48)
		const cells = await page(`## A\n\n|a|b|c|d|e|f|\n|-|-|-|-|-|-|\n|${chinese}|b|c|d|e|f|`)
		expect(cells.reduce((sum, count) => sum + count)).toBe(1500)
		expect(Math.max(...cells)).toBeLessThan(250)
	})

	it("accepts an empty document", async () => {
		expect((await read("")).text).toEqual([[]])
	})
})
