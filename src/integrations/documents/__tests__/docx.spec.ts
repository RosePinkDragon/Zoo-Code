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
