import type { ApiHandler } from "../../api"

type Message = Parameters<ApiHandler["createMessage"]>[1][number]
/** Text that was added to a tool result, for example a message from the main agent. It must stay. */
export type Appended = WeakMap<object, string>

const REMOVED = "[Removed to save space:"
export const CHARS_PER_TOKEN = 3
export const historyChars = (messages: Message[]) => JSON.stringify(messages).length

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

/**
 * Replaces the oldest tool results with a short note, until about `excess` characters are free.
 * The results of the last answer stay. It changes no assistant message, so signed thinking stays.
 */
export function removeOldResults(messages: Message[], excess: number, appended: Appended) {
	const isResults = ({ content }: Message) => Array.isArray(content) && content.some((b) => b.type === "tool_result")
	const newest = messages.map(isResults).lastIndexOf(true)
	let freed = 0
	for (let i = 1; i < newest && freed < excess; i++) {
		const { content } = messages[i]
		const calls = messages[i - 1].content
		if (!Array.isArray(content) || !Array.isArray(calls)) continue
		for (const [j, block] of content.entries()) {
			if (freed >= excess) break
			if (block.type !== "tool_result" || typeof block.content !== "string") continue
			const call = calls.find((b) => b.type === "tool_use" && b.id === block.tool_use_id)
			if (call?.type !== "tool_use" || block.content.startsWith(REMOVED)) continue
			const kept = appended.get(block) ?? ""
			const original = block.content.slice(0, block.content.length - kept.length)
			const short = describe(call.name, call.input, original) + kept
			if (short.length >= block.content.length) continue
			freed += block.content.length - short.length
			content[j] = { ...block, content: short }
			appended.set(content[j], kept)
		}
	}
	return freed
}
