import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { ApiStreamChunk } from "../../../api/transform/stream"
import { runAgent, type Conversation } from "../runner"
import { inspectWorkspace } from "../workspace"

type Block = { type: string; id?: string; tool_use_id?: string; content?: string; [key: string]: unknown }
type Sent = { role: string; content: string | Block[] }[]

const reads = (turn: number, count: number): ApiStreamChunk[] =>
	Array.from({ length: count }, (_, i) => ({
		type: "tool_call",
		id: `${turn}-${i}`,
		name: "read_file",
		arguments: JSON.stringify({ path: `F${turn}-${i}.java` }),
	}))
const answer: ApiStreamChunk = { type: "text", text: "found" }
const tooLong = () => Object.assign(new Error("This model's maximum context length is 32768 tokens."), { status: 400 })
const blocks = (history: Sent, type: string) =>
	history.flatMap(({ content }) => (Array.isArray(content) ? content.filter((block) => block.type === type) : []))

/** Each turn is the chunks of one answer, or an error of the server. */
function setup(turns: (ApiStreamChunk[] | Error)[], resultSize = 6000) {
	const histories: Sent[] = []
	const createMessage = vi.fn((_prompt: string, messages: unknown) => {
		histories.push(structuredClone(messages) as Sent)
		const turn = turns.shift() ?? [answer]
		return (async function* () {
			if (turn instanceof Error) throw turn
			yield* asyncStreamFrom(turn)
		})()
	})
	return {
		histories,
		options: {
			id: "test",
			signal: new AbortController().signal,
			message: "the task",
			rules: "",
			allowed: ["read_file" as const],
			api: { createMessage },
			reserve: vi.fn(),
			charge: vi.fn(),
			report: vi.fn(),
			inspect: vi.fn(async () => "x".repeat(resultSize)),
			canRetry: () => true,
			contextWindow: 32_000 as number | undefined,
		},
	}
}

function expectPairs(history: Sent) {
	expect(blocks(history, "tool_result").map((b) => b.tool_use_id)).toEqual(
		blocks(history, "tool_use").map((b) => b.id),
	)
}

describe("subagent context limits", () => {
	it.each([32_000, 128_000])("divides a window of %i between 8 large reads", async (contextWindow) => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			const line = "y".repeat(99) + "\n"
			for (let i = 0; i < 8; i++) await fs.writeFile(path.join(root, `F0-${i}.java`), line.repeat(1000))
			const { options, histories } = setup([reads(0, 8)])
			const { signal } = options
			await runAgent({
				...options,
				contextWindow,
				inspect: ((_operation: unknown, input: object, share?: number) =>
					inspectWorkspace(
						root,
						"read_file",
						input,
						() => true,
						signal,
						contextWindow,
						share,
					)) as typeof options.inspect,
			})
			const results = blocks(histories[1], "tool_result").map((block) => block.content!)
			const total = results.join("").length
			// The notices add a little.
			expect(total).toBeLessThanOrEqual(contextWindow * 0.75 + 8 * 100)
			expect(total).toBeGreaterThan(contextWindow * 0.6)
			for (const result of results) expect(result).toMatch(/Continue with offset \d+\.\]$/)
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("leaves what small results do not use to the later ones", async () => {
		const { options } = setup([reads(0, 3)], 10)
		await runAgent(options)
		const shares = options.inspect.mock.calls.map((call: unknown[]) => call[2])
		expect(shares).toEqual([8000, 11_995, 23_980])
	})

	it("shortens old results in a long run and keeps the task and the newest ones", async () => {
		const notes = Array.from({ length: 10 }, (_, turn) => `note ${turn}`)
		const turns = notes.map((text, turn) => [{ type: "text" as const, text }, ...reads(turn, 2)])
		const { options, histories } = setup(turns, 9000)
		await runAgent(options)
		for (const history of histories) {
			expectPairs(history)
			expect(JSON.stringify(history).length / 3).toBeLessThan(32_000 * 0.75)
		}
		const last = histories.at(-1)!
		expect(last[0].content).toBe("the task")
		expect(blocks(last, "text").map((b) => b.text)).toEqual(notes)
		const results = blocks(last, "tool_result")
		expect(results[0].content).toBe(
			"[Removed to save space: read_file F0-0.java lines 1-1. Read it again if you need it.]",
		)
		expect(results.slice(-2).map((b) => b.content!.length)).toEqual([9000, 9000])
		expect(options.report).toHaveBeenCalledWith({
			step: { kind: "note", text: "Older file contents were removed to save space." },
		})
	})

	it("uses the input tokens that the server reported", async () => {
		const used: ApiStreamChunk = { type: "usage", inputTokens: 30_000, outputTokens: 1 }
		const { options, histories } = setup([reads(0, 1), [used, ...reads(1, 1)]])
		await runAgent({ ...options, contextWindow: 40_000 })
		expect(blocks(histories[2], "tool_result")[0].content).toContain("[Removed to save space")
	})

	it("sends a refused request again with half of the history, without signed thinking changes", async () => {
		const thinking = { type: "thinking_complete" as const, thinking: "plan", signature: "signed" }
		const turns = [[thinking, ...reads(0, 2)], reads(1, 2), tooLong()]
		const { options, histories } = setup(turns)
		expect(await runAgent({ ...options, contextWindow: undefined })).toBe("found")
		expect(options.reserve.mock.calls.map(([resend]) => resend)).toEqual([false, false, false, true])
		const sent = histories.at(-1)!
		expectPairs(sent)
		expect(JSON.stringify(sent).length).toBeLessThan(JSON.stringify(histories[2]).length * 0.6)
		expect(blocks(sent, "thinking")).toEqual(blocks(histories[2], "thinking"))
	})

	it("ends after the third refusal with the text and the reason", async () => {
		const turns = [
			...Array.from({ length: 4 }, (_, turn) => reads(turn, 2)),
			[{ type: "text" as const, text: "so far" }, ...reads(4, 1)],
			tooLong(),
			tooLong(),
			tooLong(),
		]
		const { options } = setup(turns)
		await expect(runAgent({ ...options, contextWindow: undefined })).rejects.toThrow(
			"too long for the context window of the model. The run ended",
		)
		expect(options.reserve).toHaveBeenCalledTimes(8)
		expect(options.report).toHaveBeenLastCalledWith({ output: "so far", unfinished: expect.any(String) })
	})

	it("keeps a message of the main agent, also after a follow-up", async () => {
		const conversation: Conversation = { messages: [], tokens: 0 }
		const inbox: string[] = []
		const { options, histories } = setup([reads(0, 1), reads(1, 1)])
		const run = { ...options, conversation, takeMessages: () => inbox.splice(0) }
		options.inspect.mockImplementationOnce(async () => {
			inbox.push("look in B.java")
			return "x".repeat(6000)
		})
		await runAgent(run)
		inbox.push("and now fix it")
		options.api.createMessage.mockImplementationOnce(() => {
			throw tooLong()
		})
		expect(await runAgent(run)).toBe("found")
		const sent = histories.at(-1)!
		expectPairs(sent)
		expect(blocks(sent, "tool_result")[0].content).toMatch(/^\[Removed to save space.*\n\n.*\nlook in B.java$/)
		expect(JSON.stringify(sent)).toContain("and now fix it")
	})

	it("recovers when the real window is a quarter of the configured one", async () => {
		const conversation: Conversation = { messages: [], tokens: 0 }
		const inbox: string[] = []
		const { options, histories } = setup([])
		const create = options.api.createMessage.getMockImplementation()!
		let turn = 0
		options.api.createMessage.mockImplementation((prompt, messages) => {
			if (JSON.stringify(messages).length / 3 > 8000) {
				histories.push(structuredClone(messages) as Sent)
				throw tooLong()
			}
			if (turn++ === 0) return asyncStreamFrom(reads(0, 2))
			if (turn === 3) return asyncStreamFrom(reads(1, 1))
			return create(prompt, messages)
		})
		options.inspect.mockImplementation((async (_operation: unknown, _input: unknown, share?: number) =>
			"x".repeat(Math.min(share ?? 40_000, 40_000))) as typeof options.inspect)
		// The main agent sends a message while the first large file is read.
		options.inspect.mockImplementationOnce(async () => {
			inbox.push("look in B.java")
			return "x".repeat(40_000)
		})
		const run = { ...options, conversation, takeMessages: () => inbox.splice(0) }
		expect(await runAgent(run)).toBe("found")
		const results = blocks(histories.at(-1)!, "tool_result")
		expect(results[0].content).toContain("was too large. Read a smaller part")
		expect(JSON.stringify(histories.at(-1))).toContain("look in B.java")
		expect(conversation.limit).toBeLessThan(32_000)
		expectPairs(histories.at(-1)!)

		// A follow-up keeps the smaller window, also for the share of one result.
		turn = 2
		inbox.push("continue")
		await runAgent(run)
		const share = (options.inspect.mock.calls.at(-1) as unknown[])[2] as number
		expect(share).toBeLessThanOrEqual(conversation.limit! * 0.75)
	})
})
