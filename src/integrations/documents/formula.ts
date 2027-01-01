/** The least and the most arguments of each permitted function. `refs` tells which arguments must be cells. */
interface Rule {
	min: number
	max: number
	refs?: (index: number) => boolean
	/** Ranges and conditions come in pairs, after this number of other arguments. */
	pairsAfter?: number
}
const many: Rule = { min: 1, max: 255 }
const one: Rule = { min: 1, max: 1 }
const two: Rule = { min: 2, max: 2 }
const firstAndThird: Rule = { min: 2, max: 3, refs: (i) => i !== 1 }
const FUNCTIONS = new Map<string, Rule>([
	...["SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "MEDIAN", "PRODUCT", "SUMPRODUCT", "AND", "OR"].map(
		(name): [string, Rule] => [name, many],
	),
	...["INT", "ABS", "SQRT", "NOT"].map((name): [string, Rule] => [name, one]),
	...["ROUND", "ROUNDUP", "ROUNDDOWN", "MOD", "POWER", "IFERROR"].map((name): [string, Rule] => [name, two]),
	["IF", { min: 2, max: 3 }],
	["COUNTIF", { ...two, refs: (i) => i === 0 }],
	["COUNTIFS", { min: 2, max: 254, refs: (i) => i % 2 === 0, pairsAfter: 0 }],
	["SUMIF", firstAndThird],
	["AVERAGEIF", firstAndThird],
	["SUMIFS", { min: 3, max: 255, refs: (i) => i === 0 || i % 2 === 1, pairsAfter: 1 }],
])
const CELL = String.raw`\$?[A-Z]{1,3}\$?[1-9]\d{0,6}`
const TOKEN = new RegExp(
	String.raw` *(?:(?<text>"(?:[^"]|""){0,255}")|(?<ref>${CELL}(?::${CELL})?)(?![A-Z0-9.(:$])|` +
		String.raw`(?<name>[A-Z]+)(?=\()|(?<value>(?:\d{1,15}(?:\.\d{1,15})?|TRUE|FALSE)(?![A-Z0-9.(]))|` +
		String.raw`(?<sign><=|>=|<>|[-+*/^&=<>%(),]))`,
	"iy",
)
const MAX_DEPTH = 50
const MAX_LENGTH = 8_000

/** Excel has columns A to XFD and 1,048,576 rows. */
const inSheet = (ref: string) =>
	ref.split(":").every((cell) => {
		const [, column, row] = cell.replace(/\$/g, "").match(/^([A-Z]+)(\d+)$/)!
		return (column.length < 3 || column <= "XFD") && Number(row) <= 1_048_576
	})

/**
 * Checks and tidies a formula without its "=".
 * One incorrect formula makes Excel repair the whole file, and some functions can open links, read other files or
 * start programs. So this permits only complete formulas with known functions, and returns undefined for the rest.
 */
export function readFormula(source: string): string | undefined {
	const tokens: { type: string; text: string }[] = []
	TOKEN.lastIndex = 0
	const text = source.trimEnd()
	if (text.length > MAX_LENGTH) return undefined
	while (TOKEN.lastIndex < text.length) {
		const groups = TOKEN.exec(text)?.groups
		const found = groups && Object.entries(groups).find(([, value]) => value !== undefined)
		if (!found) return undefined
		tokens.push({ type: found[0], text: found[0] === "text" ? found[1] : found[1].toUpperCase() })
	}
	let index = 0
	const take = (pattern: RegExp) => tokens[index]?.type === "sign" && pattern.test(tokens[index].text) && !!++index

	/** Returns the kind of the expression, or undefined if it is not correct. */
	const expression = (depth: number): "ref" | "value" | undefined => {
		if (depth > MAX_DEPTH) return undefined
		const start = index
		let kind: "ref" | "value" | undefined
		do {
			while (take(/^[-+]$/));
			kind = operand(depth)
			if (!kind) return undefined
			while (take(/^%$/));
		} while (take(/^([-+*/^&=<>]|<=|>=|<>)$/))
		return index === start + 1 ? kind : "value"
	}
	const operand = (depth: number): "ref" | "value" | undefined => {
		const token = tokens[index]
		if (!token) return undefined
		if (take(/^\($/)) return expression(depth + 1) && take(/^\)$/) ? "value" : undefined
		if (token.type === "sign") return undefined
		index++
		if (token.type === "ref") return inSheet(token.text) ? "ref" : undefined
		if (token.type !== "name") return "value"
		const rule = FUNCTIONS.get(token.text)
		if (!rule || !take(/^\($/)) return undefined
		let count = 0
		do {
			const kind = expression(depth + 1)
			if (!kind || (rule.refs?.(count) && kind !== "ref")) return undefined
			count++
		} while (take(/^,$/))
		if (rule.pairsAfter !== undefined && (count - rule.pairsAfter) % 2) return undefined
		return take(/^\)$/) && count >= rule.min && count <= rule.max ? "value" : undefined
	}
	return expression(0) && index === tokens.length ? tokens.map(({ text }) => text).join("") : undefined
}
