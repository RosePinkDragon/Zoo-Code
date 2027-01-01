import mammoth from "mammoth"
import { createDocx } from "../docx"
import { readMarkdown } from "../markdown"

const html = async (markdown: string) => (await mammoth.convertToHtml({ buffer: await createDocx(markdown) })).value

describe("createDocx", () => {
	it("keeps the structure and the text styles", async () => {
		const result = await html(
			"# Plan\n\nSome **bold**, *italic*, ~~old~~ and `code` with a [link](https://example.com).\n\n> Quote",
		)
		expect(result).toContain("Plan</h1>")
		expect(result).toContain("<strong>bold</strong>")
		expect(result).toContain("<em>italic</em>")
		expect(result).toContain("<s>old</s>")
		expect(result).toContain('<a href="https://example.com">link</a>')
		expect(result).toContain("Quote")
	})

	it("writes nested lists, tables and code", async () => {
		const result = await html(
			"1. one\n   - inner\n2. two\n\n| Name | Cost |\n|---|--:|\n| A & B | 5 |\n\n```ts\nconst a = 1\n  b()\n```",
		)
		expect(result).toContain("<ol><li>one<ul><li>inner</li></ul></li><li>two</li></ol>")
		expect(result).toContain("A &amp; B")
		expect(result).toContain("const a = 1<br />  b()")
	})

	it("writes text that is not safe in XML or as a link", async () => {
		const result = await html("a\u0000b\u000b & <tag> \ud800 [x](javascript:alert(1)) AT&amp;T 😀")
		expect(result).toContain("ab &amp; &lt;tag&gt;")
		expect(result).not.toContain("javascript:")
		expect(result).toContain("AT&amp;T 😀")
	})

	it("keeps text that looks like a link target, a footnote or a comment", async () => {
		const result = await html(
			"[Decision]: Approved\n\n[Source]: https://a.example\n\nClaim.[^1] See [docs].\n\n" +
				"[^1]: Smith2020\n[docs]: https://b.example/?a=1&amp;b=2\n\n<!-- secret -->\n\n&mdash; &#8594; &foo;",
		)
		expect(result).toContain("[Decision]: Approved")
		expect(result).toContain("[Source]: https://a.example")
		expect(result).toContain("Claim.[1]")
		expect(result).toContain("[1]: Smith2020")
		expect(result).toContain('<a href="https://b.example/?a=1&amp;b=2">docs</a>')
		expect(result).not.toContain("[docs]")
		expect(result).not.toContain("secret")
		expect(result).toContain("\u2014 \u2192 &amp;foo;")
	})

	it("keeps the text after a comment, and encodes links", async () => {
		const result = await html(
			"<!-- a --> Revenue *rose* `<!-- x -->`.\n\n<!-- b -->**Keep** this\n\n[x](<https://a.example/b c{}>)",
		)
		expect(result).toContain("Revenue <em>rose</em> &lt;!-- x --&gt;.")
		expect(result).toContain("<strong>Keep</strong> this")
		expect(result).toContain('href="https://a.example/b%20c%7B%7D"')
	})

	it("keeps the order inside a list item, and shows one box for each task", async () => {
		const result = await html("1. Run:\n\n   ```\n   npm i\n   ```\n\n   Then restart.\n\n- [ ] a\n\n- [x] b")
		expect(result).toMatch(/Run:.*npm i.*Then restart/)
		expect(result).toContain("<p>\u2610 a</p><p>\u2611\uFE0E b</p>")
	})

	it("keeps the text of Markdown with too many levels", async () => {
		for (const mark of [">", "- ", "**"]) expect(await html(mark.repeat(5000) + "end")).toContain("end")
	})

	it("writes the values of a chart as a table", async () => {
		const spec = { type: "bar", title: "Cost", unit: "%", labels: ["Q1"], series: [{ name: "Card", data: [1.5] }] }
		const result = await html("```chart\n" + JSON.stringify(spec) + "\n```")
		expect(result).toMatch(/Cost.*<table>.*Card.*Q1.*1\.5%/)
		expect(result).not.toContain("series")
	})

	it("accepts an empty document", async () => {
		expect(await html("")).toBe("")
	})
})

describe("readMarkdown", () => {
	it("gives each list its own numbers, and keeps the first number", () => {
		const items = readMarkdown("3. a\n4. b\n\ntext\n\n1. c\n\n- [x] done")
		expect(items.filter((block) => block.type === "item")).toMatchObject([
			{ list: 0, start: 3, ordered: true },
			{ list: 0, start: 3 },
			{ list: 1, start: 1 },
			{ list: 2, ordered: false, parts: [{ text: "☑\uFE0E " }, { text: "done" }] },
		])
	})
})
