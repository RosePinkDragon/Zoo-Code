import { marked, type Token, type Tokens } from "marked"

export interface TextPart {
	text: string
	bold?: boolean
	italic?: boolean
	strike?: boolean
	code?: boolean
	link?: string
}
type TextStyle = Omit<TextPart, "text">
export type Cell = { parts: TextPart[]; align: "left" | "center" | "right" }
export type Block =
	| { type: "heading"; level: number; parts: TextPart[] }
	/** `indent` is the list level of the item that holds the paragraph, plus one. */
	| { type: "paragraph"; parts: TextPart[]; quote?: boolean; indent?: number }
	/** `list` is different for each list, so that each one starts its own numbers. */
	| { type: "item"; level: number; ordered: boolean; list: number; start: number; task?: boolean; parts: TextPart[] }
	| { type: "code"; language: string; text: string }
	| { type: "table"; rows: Cell[][] }
	| { type: "rule" }

/** The file formats do not permit most control characters, and one of them makes the file unreadable. */
const isAllowed = (code: number) =>
	code >= 0x20
		? !(code >= 0xd800 && code <= 0xdfff) && code !== 0xfffe && code !== 0xffff
		: code === 0x09 || code === 0x0a || code === 0x0d
const clean = (text: string) =>
	Array.from(text)
		.filter((char) => isAllowed(char.codePointAt(0) ?? 0))
		.join("")
const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00A0",
	mdash: "—",
	ndash: "–",
	hellip: "…",
	copy: "©",
	reg: "®",
	trade: "™",
	times: "×",
	divide: "÷",
	plusmn: "±",
	minus: "−",
	larr: "←",
	rarr: "→",
	uarr: "↑",
	darr: "↓",
	harr: "↔",
	rArr: "⇒",
	hArr: "⇔",
	bull: "•",
	middot: "·",
	deg: "°",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	sect: "§",
	para: "¶",
	laquo: "«",
	raquo: "»",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	le: "≤",
	ge: "≥",
	ne: "≠",
	asymp: "≈",
	infin: "∞",
	sum: "∑",
	radic: "√",
	micro: "µ",
	frac12: "½",
	frac14: "¼",
	frac34: "¾",
	sup2: "²",
	sup3: "³",
	check: "✓",
	cross: "✗",
	alpha: "α",
	beta: "β",
	gamma: "γ",
	delta: "δ",
	pi: "π",
	sigma: "σ",
	omega: "ω",
	Delta: "Δ",
	Omega: "Ω",
}
const decode = (text: string) =>
	text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,10}));/gi, (raw, decimal, hex, name) => {
		if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : raw
		const code = decimal ? Number(decimal) : parseInt(hex, 16)
		return code <= 0x10ffff ? String.fromCodePoint(code) : raw
	})
// Files have no footnotes here, so "[^1]" reads better as "[1]".
const readRaw = (text: string) => clean(decode(text)).replace(/\[\^(\d+)\]/g, "[$1]")
const SAFE_LINK = /^(https?:|mailto:)/i

function readText(tokens: Token[] | undefined, style: TextStyle = {}): TextPart[] {
	return (tokens ?? []).flatMap((token): TextPart[] => {
		switch (token.type) {
			case "strong":
				return readText(token.tokens, { ...style, bold: true })
			case "em":
				return readText(token.tokens, { ...style, italic: true })
			case "del":
				return readText(token.tokens, { ...style, strike: true })
			case "codespan":
				return [{ ...style, text: clean(token.text), code: true }]
			case "link": {
				// A footnote reference looks like a link to its text.
				if (token.raw.startsWith("[^")) return [{ ...style, text: readRaw(token.raw) }]
				const link = clean(decode(token.href)).replace(/[\s<>"{}|\\^`]/g, encodeURIComponent)
				return readText(token.tokens, SAFE_LINK.test(link) ? { ...style, link } : style)
			}
			case "checkbox":
				return []
			case "br":
				return [{ ...style, text: "\n" }]
			case "html": {
				// Markdown puts the text after a comment in the same token.
				const text = token.raw.replace(/(`+)[\s\S]*?\1|<!--[\s\S]*?-->/g, (part, code) => (code ? part : ""))
				if (text !== token.raw) return text.trim() ? readText(marked.Lexer.lexInline(text.trim()), style) : []
				return [{ ...style, text: /^<br\s*\/?>$/i.test(text.trim()) ? "\n" : clean(text) }]
			}
			case "image":
				return [{ ...style, text: clean(token.text || token.href) }]
			default:
				if ("tokens" in token && token.tokens?.length) return readText(token.tokens, style)
				return [{ ...style, text: readRaw("text" in token ? String(token.text) : token.raw) }]
		}
	})
}

/** Reads Markdown into a flat list of blocks that each document format can write. */
export function readMarkdown(source: string): Block[] {
	const blocks: Block[] = []
	let lists = 0
	const addList = (token: Tokens.List, level: number) => {
		const list = lists++
		for (const item of token.items) {
			const isText = ({ type }: Token) => type === "text" || type === "paragraph"
			const children = item.tokens.filter(({ type }) => type !== "checkbox" && type !== "space")
			const end = children.findIndex((child) => !isText(child))
			const text = end < 0 ? children : children.slice(0, end)
			const mark = item.task ? [{ text: item.checked ? "☑\uFE0E " : "☐ " }] : []
			const parts = text.flatMap((part, i) => [...(i ? [{ text: "\n" }] : []), ...readText([part])])
			const start = typeof token.start === "number" ? token.start : 1
			blocks.push({
				type: "item",
				level,
				ordered: token.ordered,
				list,
				start,
				...(item.task && { task: true }),
				parts: [...mark, ...parts],
			})
			add(children.slice(text.length), level + 1)
		}
	}
	const add = (tokens: Token[], level = 0, quote = false) => {
		for (const token of tokens) {
			switch (token.type) {
				case "space":
					break
				case "def": {
					// "[Decision]: Approved" also has this form. Hide only a target that a link in the text uses.
					const { tag, href, raw } = token as Tokens.Def
					const used = source.toLowerCase().split(`[${tag}]`).length > 2
					if (tag.startsWith("^") || !SAFE_LINK.test(href) || !used)
						blocks.push({ type: "paragraph", parts: [{ text: readRaw(raw.trim()) }] })
					break
				}
				case "heading":
					blocks.push({ type: "heading", level: token.depth, parts: readText(token.tokens) })
					break
				case "list":
					addList(token as Tokens.List, level)
					break
				case "code":
					blocks.push({ type: "code", language: token.lang ?? "", text: clean(token.text) })
					break
				case "blockquote":
					add(token.tokens ?? [], level, true)
					break
				case "hr":
					blocks.push({ type: "rule" })
					break
				case "table": {
					const { header, rows } = token as Tokens.Table
					const read = (cells: Tokens.TableCell[]) =>
						cells.map(({ tokens, align }) => ({ parts: readText(tokens), align: align ?? "left" }))
					blocks.push({ type: "table", rows: [read(header), ...rows.map(read)] })
					break
				}
				default: {
					const parts = readText([token])
					if (parts.some(({ text }) => text.trim()))
						blocks.push({
							type: "paragraph",
							parts,
							...(quote && { quote }),
							...(level && { indent: level }),
						})
				}
			}
		}
	}
	try {
		add(marked.lexer(source, { gfm: true }))
		return blocks
	} catch (error) {
		// Thousands of nested marks are not real Markdown. Keep the text.
		if (!(error instanceof RangeError)) throw error
		return source.split(/\n\s*\n/).map((text) => ({ type: "paragraph", parts: [{ text: clean(text) }] }))
	}
}

export const isChart = (block: { language: string }) => block.language.trim().toLowerCase() === "chart"
export const plainText = (parts: TextPart[]) => parts.map(({ text }) => text).join("")
