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
	| { type: "paragraph"; parts: TextPart[]; quote?: boolean }
	/** `list` is different for each list, so that each one starts its own numbers. */
	| { type: "item"; level: number; ordered: boolean; list: number; start: number; parts: TextPart[] }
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
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: "\u00A0" }
const decode = (text: string) => text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name])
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
			case "link":
				return readText(token.tokens, SAFE_LINK.test(token.href) ? { ...style, link: token.href } : style)
			case "br":
				return [{ ...style, text: "\n" }]
			case "html":
				return /^<br\s*\/?>$/i.test(token.raw.trim())
					? [{ ...style, text: "\n" }]
					: [{ ...style, text: clean(token.raw) }]
			case "image":
				return [{ ...style, text: clean(token.text || token.href) }]
			default:
				if ("tokens" in token && token.tokens?.length) return readText(token.tokens, style)
				return [{ ...style, text: clean(decode("text" in token ? String(token.text) : token.raw)) }]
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
			const text = item.tokens.filter(({ type }) => type === "text" || type === "paragraph")
			const mark = item.task ? [{ text: item.checked ? "☑\uFE0E " : "☐ " }] : []
			const parts = text.flatMap((part, i) => [...(i ? [{ text: "\n" }] : []), ...readText([part])])
			const start = typeof token.start === "number" ? token.start : 1
			blocks.push({ type: "item", level, ordered: token.ordered, list, start, parts: [...mark, ...parts] })
			add(
				item.tokens.filter((child) => !text.includes(child) && child.type !== "checkbox"),
				level + 1,
			)
		}
	}
	const add = (tokens: Token[], level = 0, quote = false) => {
		for (const token of tokens) {
			switch (token.type) {
				case "space":
				case "def":
					break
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
						blocks.push({ type: "paragraph", parts, ...(quote && { quote }) })
				}
			}
		}
	}
	add(marked.lexer(source, { gfm: true }))
	return blocks
}

export const plainText = (parts: TextPart[]) => parts.map(({ text }) => text).join("")
