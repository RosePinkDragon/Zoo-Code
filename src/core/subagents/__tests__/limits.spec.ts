import * as vscode from "vscode"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { ApiStreamChunk } from "../../../api/transform/stream"
import { SubagentManager } from "../manager"
import { runAgent, type Conversation } from "../runner"
import type { Operation } from "../workspace"

const read = (path: string): ApiStreamChunk[] => [
	{ type: "tool_call", id: "call", name: "read_file", arguments: JSON.stringify({ path }) },
]
const write: ApiStreamChunk[] = [
	{ type: "tool_call", id: "edit", name: "write_file", arguments: '{"path":"a","content":"b"}' },
]
const CONTINUE = "message_agent can continue this agent"
const NOTE = "Nothing new was learned"

/** `turn` gives the chunks of each request that has tools. A request without tools gets the answer. */
function setup(turn: (request: number) => ApiStreamChunk[] = (request) => read(`f${request}`)) {
	let requests = 0
	const createMessage = vi.fn((_prompt: string, _messages: unknown, metadata?: { tools?: unknown }) => {
		const request = ++requests
		return asyncStreamFrom<ApiStreamChunk>(metadata?.tools ? turn(request) : [{ type: "text", text: "summary" }])
	})
	const conversation: Conversation = { messages: [], tokens: 0 }
	return {
		id: "test",
		signal: new AbortController().signal,
		message: "task",
		rules: "",
		allowed: ["read_file", "write_file"] as Operation[],
		api: { createMessage },
		reserve: vi.fn(),
		charge: vi.fn(),
		report: vi.fn(),
		inspect: vi.fn(async () => "text"),
		conversation,
	}
}
const history = (options: ReturnType<typeof setup>) => JSON.stringify(options.conversation.messages)
const reasons = (options: ReturnType<typeof setup>) =>
	options.report.mock.calls.flatMap(([change]) => change.unfinished ?? [])

/** Runs the agent again after it ended. It must get its history and answer. */
async function expectContinues(options: ReturnType<typeof setup>) {
	const before = options.conversation.messages.length
	options.api.createMessage.mockImplementationOnce(() => asyncStreamFrom([{ type: "text", text: "went on" }]))
	expect(await runAgent({ ...options, takeMessages: () => ["go on"] })).toBe("went on")
	expect(options.conversation.messages.length).toBeGreaterThan(before)
	expect(history(options)).toContain("go on")
}

describe("subagent run without a request limit", () => {
	it("makes more than 50 requests and names no number", async () => {
		const options = setup((request) => (request > 60 ? [{ type: "text", text: "found" }] : read(`f${request}`)))
		expect(await runAgent(options)).toBe("found")
		expect(options.api.createMessage).toHaveBeenCalledTimes(61)
		const prompt = options.api.createMessage.mock.calls[0][0]
		expect(prompt).toContain("Work until the task is complete")
		expect(prompt).not.toMatch(/at most \d+ requests/)
		expect(reasons(options)).toEqual([])
	})

	it("stops at 500 requests with a request for the answer", async () => {
		const options = setup()
		expect(await runAgent(options)).toBe("summary")
		expect(options.api.createMessage).toHaveBeenCalledTimes(500)
		expect(reasons(options)).toEqual([expect.stringContaining("limit of 500")])
		await expectContinues(options)
	})

	it.each([
		["one call again and again", () => read("same"), 8],
		["two calls in turn", (request: number) => read(request % 2 ? "a" : "b"), 9],
	])("ends a stuck run with %s", async (_name, turn, total) => {
		const options = setup(turn)
		expect(await runAgent(options)).toBe("summary")
		const calls = options.api.createMessage.mock.calls
		expect(calls).toHaveLength(total)
		// The note comes after the third answer without news, and stays in the history.
		expect(history(options).split(NOTE)).toHaveLength(2)
		expect(calls.at(-1)![2]?.tools).toBeUndefined()
		expect(reasons(options)).toEqual([expect.stringContaining("stuck")])
		await expectContinues(options)
	})

	it("does not count a call that follows an edit", async () => {
		const options = setup((request) => (request > 30 ? read("done") : request % 3 ? read("a") : write))
		await runAgent(options)
		// Ten edits, and only the reads after the last one repeat.
		expect(options.api.createMessage.mock.calls.length).toBeGreaterThan(30)
		expect(history(options).indexOf(NOTE)).toBeGreaterThan(history(options).lastIndexOf('"write_file"'))
	})

	it("does not count the first calls whose old result was removed", async () => {
		const options = setup((request) =>
			request > 8 ? [{ type: "text", text: "found" }] : read(request % 2 ? "a" : "b"),
		)
		options.inspect.mockImplementation(async () => "x".repeat(9000))
		expect(await runAgent({ ...options, contextWindow: 8000 })).toBe("found")
		expect(history(options)).toContain("[Removed to save space")
		expect(history(options)).not.toContain(NOTE)
	})

	it("ends alternating reads whose old results are removed again and again", async () => {
		const options = setup((request) => read(request % 2 ? "a" : "b"))
		options.inspect.mockImplementation(async () => "x".repeat(9000))
		expect(await runAgent({ ...options, contextWindow: 8000 })).toBe("summary")
		expect(options.api.createMessage.mock.calls.length).toBeLessThanOrEqual(15)
		expect(history(options)).toContain("[Removed to save space")
		expect(reasons(options)).toEqual([expect.stringContaining("stuck")])
	})

	it.each([
		[128_000, 8000],
		[4000, 4000],
		[undefined, 8000],
	])("keeps a floor for the learned window, configured %s", async (contextWindow, floor) => {
		const options = setup(() => [{ type: "text", text: "found" }])
		options.conversation.messages.push(
			{ role: "user", content: "task" },
			{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "read_file", input: {} }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "x".repeat(900) }] },
		)
		options.api.createMessage.mockImplementationOnce(() => {
			throw Object.assign(new Error("maximum context length is 10 tokens"), { status: 400 })
		})
		await runAgent({ ...options, contextWindow, canRetry: () => true })
		expect(options.conversation.limit).toBe(floor)
	})

	it("raises the learned window when the server accepts a larger request", async () => {
		const options = setup((request) => (request > 1 ? [{ type: "text", text: "found" }] : read("a")))
		options.inspect.mockImplementation(async () => "x".repeat(60_000))
		options.conversation.limit = 8000
		await runAgent({ ...options, contextWindow: 128_000 })
		expect(options.conversation.limit).toBeGreaterThan(20_000)
	})

	it("continues after a request limit, an Auto-Approve limit and a history that is too long", async () => {
		const limited = setup()
		expect(await runAgent({ ...limited, requestLimit: 2 })).toBe("summary")
		expect(reasons(limited)).toEqual([expect.stringContaining("limit of 2")])
		await expectContinues(limited)

		const denied = setup()
		denied.reserve.mockImplementationOnce(() => {})
		denied.reserve.mockImplementationOnce(() => {
			throw new Error("Subagent approval limit reached.")
		})
		await expect(runAgent(denied)).rejects.toThrow("approval limit")
		expect(reasons(denied)).toEqual([expect.stringContaining("Auto-Approve")])
		await expectContinues(denied)

		const long = setup()
		long.api.createMessage.mockImplementationOnce(() => {
			throw Object.assign(new Error("maximum context length is 10 tokens"), { status: 400 })
		})
		await expect(runAgent(long)).rejects.toThrow("too long")
		expect(reasons(long)).toEqual([expect.stringContaining("too long")])
		await expectContinues(long)
	})
})

describe("subagent silence", () => {
	const owner = { taskId: "parent" }
	const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000)
	beforeEach(() => void vi.useFakeTimers())
	afterEach(() => void vi.useRealTimers())

	function start(options: ReturnType<typeof setup>, retryDelayMs?: number) {
		const manager = new SubagentManager()
		manager.configure(true)
		const id = manager.spawn(owner, "a", "agent", (signal, report, id, takeMessages) =>
			runAgent({
				...options,
				signal,
				report,
				id,
				takeMessages,
				retryDelayMs,
				canRetry: () => true,
				rateLimitKey: "silence",
			}),
		)
		return { manager, id, state: () => manager.status(owner, [id])[0] }
	}

	it("ends a silent run, and a follow-up continues it", async () => {
		const options = setup()
		options.api.createMessage.mockImplementationOnce(async function* () {
			yield { type: "text", text: "so far" }
			await new Promise(() => {})
		})
		const { manager, id, state } = start(options)
		await minutes(9)
		expect(state().state).toBe("running")
		await minutes(2)
		expect(state()).toMatchObject({ state: "cancelled", stopReason: "timeout", output: "so far" })
		expect(state().unfinished).toMatch(/silent for 10 minutes\. message_agent can continue/)
		options.api.createMessage.mockImplementationOnce(() => asyncStreamFrom([{ type: "text", text: "went on" }]))
		manager.message(owner, id, "go on")
		await minutes(0)
		expect(state()).toMatchObject({ state: "succeeded", output: "went on" })
		expect(state()).not.toHaveProperty("unfinished")
		expect(history(options)).toContain("go on")
		manager.dispose()
	})

	it.each([
		[1800, 30],
		[300, 10],
		[0, 60],
	])("uses a request timeout of %i seconds for a silence of %i minutes", async (timeout, silence) => {
		const configuration = vi.spyOn(vscode.workspace, "getConfiguration")
		configuration.mockReturnValue({ get: () => timeout } as unknown as vscode.WorkspaceConfiguration)
		const options = setup()
		options.api.createMessage.mockImplementationOnce(async function* () {
			yield { type: "text", text: "so far" }
			await new Promise(() => {})
		})
		const { manager, state } = start(options)
		await minutes(silence - 1)
		expect(state().state).toBe("running")
		await minutes(2)
		expect(state()).toMatchObject({ state: "cancelled", silenceMinutes: silence })
		expect(state().unfinished).toContain(`silent for ${silence} minutes`)
		manager.dispose()
		configuration.mockRestore()
	})

	it("does not stop a rate limit wait or a long stream", async () => {
		const options = setup()
		const busy = () => {
			throw Object.assign(new Error("busy"), { status: 429 })
		}
		for (let i = 0; i < 5; i++) options.api.createMessage.mockImplementationOnce(busy)
		options.api.createMessage.mockImplementationOnce(async function* () {
			for (let i = 0; i < 4; i++) {
				await new Promise((resolve) => setTimeout(resolve, 9 * 60_000))
				yield { type: "text", text: "." }
			}
		})
		const { manager, state } = start(options, 120_000)
		await minutes(30)
		expect(state().state).toBe("running")
		await minutes(30)
		expect(state()).toMatchObject({ state: "succeeded", output: "...." })
		manager.dispose()
	})

	it("tells the parent why a finished run is not complete", async () => {
		const manager = new SubagentManager()
		manager.configure(true)
		const id = manager.spawn(owner, "a", "agent", async (_signal, report) => {
			report({ unfinished: "The agent was stuck." })
			return "answer"
		})
		await minutes(0)
		expect(manager.status(owner, [id])[0].unfinished).toContain(`stuck. ${CONTINUE}`)
		manager.dispose()
	})
})
