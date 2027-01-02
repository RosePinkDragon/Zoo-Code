import type { ApiHandler } from "../../api"

type Message = Parameters<ApiHandler["createMessage"]>[1][number]
/** Text that was added to a tool result, for example a message from the main agent. It must stay. */
export type Appended = WeakMap<object, string>

const REMOVED = "[Removed to save space:"
export const CHARS_PER_TOKEN = 3
export const historyChars = (messages: Message[]) => JSON.stringify(messages).length

function tooLarge(name: string, input: unknown) {
	const { path } = (input ?? {}) as { path?: unknown }
	return (
		`${REMOVED} the result of ${name} ${typeof path === "string" ? path.slice(0, 200) : ""} was too large. ` +
		"Read a smaller part (with offset and limit, the number of lines), or make fewer calls in one answer.]"
	)
}

function describe(name: string, input: unknown, content: string) {
	const { path, offset } = (input ?? {}) as { path?: unknown; offset?: unknown }
	let lines = ""
	if (name === "read_file") {
		const notice = /\[Lines (\d+-\d+)(?: of \d+)? shown\./.exec(content)
		const first = typeof offset === "number" ? offset : 1
		lines = " lines " + (notice?.[1] ?? `${first}-${first + content.replace(/\n$/, "").split("\n").length - 1}`)
	}
	return `${REMOVED} ${name} ${typeof path === "string" ? path.slice(0, 200) : ""}${lines}. Read it again if you need it.]`
}

/** True if a result after `from` shows that this call gave the same result before. A removed result differs. */
export function isRepeated(
	messages: Message[],
	from: number,
	call: { name: string; input: unknown; content: string },
	appended: Appended,
) {
	const input = JSON.stringify(call.input)
	return messages.slice(from).some(({ content }, index) => {
		const calls = messages[from + index - 1]?.content
		if (!Array.isArray(content) || !Array.isArray(calls)) return false
		return content.some((block) => {
			if (block.type !== "tool_result" || typeof block.content !== "string") return false
			const kept = appended.get(block)?.length ?? 0
			return (
				block.content.slice(0, block.content.length - kept) === call.content &&
				calls.some(
					(b) =>
						b.type === "tool_use" &&
						b.id === block.tool_use_id &&
						b.name === call.name &&
						JSON.stringify(b.input) === input,
				)
			)
		})
	})
}

/**
 * Replaces the oldest tool results with a short note, until about `excess` characters are free.
 * The results of the last answer stay, unless the server refused the request (`refused`). Then the
 * largest of them go too. It changes no assistant message, so signed thinking stays.
 */
export function removeOldResults(messages: Message[], excess: number, appended: Appended, refused = false) {
	const isResults = ({ content }: Message) => Array.isArray(content) && content.some((b) => b.type === "tool_result")
	const newest = messages.map(isResults).lastIndexOf(true)
	let freed = 0
	const replace = (i: number, j: number, note: typeof describe) => {
		const { content } = messages[i]
		const calls = messages[i - 1].content
		if (!Array.isArray(content) || !Array.isArray(calls)) return
		const block = content[j]
		if (block.type !== "tool_result" || typeof block.content !== "string") return
		const call = calls.find((b) => b.type === "tool_use" && b.id === block.tool_use_id)
		if (call?.type !== "tool_use" || block.content.startsWith(REMOVED)) return
		const kept = appended.get(block) ?? ""
		const original = block.content.slice(0, block.content.length - kept.length)
		const short = note(call.name, call.input, original) + kept
		if (short.length >= block.content.length) return
		freed += block.content.length - short.length
		content[j] = { ...block, content: short }
		appended.set(content[j], kept)
	}
	for (let i = 1; i < newest && freed < excess; i++) {
		const { content } = messages[i]
		if (!Array.isArray(content)) continue
		for (let j = 0; j < content.length && freed < excess; j++) replace(i, j, describe)
	}
	const last = messages[newest]?.content
	if (refused && Array.isArray(last)) {
		const length = (j: number) => JSON.stringify(last[j]).length
		for (const j of [...last.keys()].sort((a, b) => length(b) - length(a)))
			if (freed < excess) replace(newest, j, tooLarge)
	}
	return freed
}
