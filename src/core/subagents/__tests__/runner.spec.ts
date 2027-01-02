import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { ApiStreamChunk } from "../../../api/transform/stream"
import { convertToOpenAiMessages } from "../../../api/transform/openai-format"
import { runAgent, type Conversation } from "../runner"
import { inspectWorkspace } from "../workspace"

function options(chunks: ApiStreamChunk[]) {
	const controller = new AbortController()
	return {
		id: "test",
		signal: controller.signal,
		message: "find",
		rules: "rules",
		allowed: ["read_file" as const],
		reserve: vi.fn(),
		charge: vi.fn(),
		report: vi.fn(),
		inspect: vi.fn(async () => "file text"),
		api: {
			createMessage: vi
				.fn()
				.mockReturnValueOnce(asyncStreamFrom(chunks))
				.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "found" }])),
		},
		controller,
	}
}

describe("subagent research", () => {
	it.each([
		["Connection error.", 3],
		["upstream failed", 1],
	])("explains a connection error and keeps the retry decision for '%s'", async (message, requests) => {
		const cause = Object.assign(new Error("private host"), { code: "ECONNRESET" })
		const explanation = "errors.api.connection.noAnswer (ECONNRESET)"
		const request = options([])
		request.api.createMessage.mockReset().mockImplementation(async function* () {
			yield { type: "text", text: "partial" }
			throw new Error(`${message} ${explanation}`, { cause })
		})

		await expect(runAgent({ ...request, canRetry: () => true, retryDelayMs: 1 })).rejects.toThrow(
			`The subagent model request failed. ${explanation}`,
		)
		expect(request.reserve).toHaveBeenCalledTimes(requests)
	})

	it.each([408, 429, 503, 401, 403])("handles HTTP %i without replaying a partial tool", async (status) => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockReturnValueOnce(
				(async function* () {
					yield { type: "tool_call", id: "unfinished", name: "read_file", arguments: '{"path":"x"}' }
					throw Object.assign(new Error("private response"), { status })
				})(),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "recovered" }]))
		const result = runAgent({ ...request, canRetry: () => true, retryDelayMs: 50 })
		if (status === 401 || status === 403) {
			await expect(result).rejects.toThrow("HTTP " + status)
			expect(request.reserve).toHaveBeenCalledOnce()
		} else {
			expect(await result).toBe("recovered")
			expect(request.reserve).toHaveBeenCalledTimes(2)
			expect(request.report).toHaveBeenCalledWith({
				phase: "retry",
				live: undefined,
				step: expect.objectContaining({ kind: "retry", text: expect.any(String) }),
			})
		}
		expect(request.inspect).not.toHaveBeenCalled()
	})

	it("reports when the model thinks and when it last sent data", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockReturnValueOnce(
			asyncStreamFrom([
				{ type: "reasoning", text: "a" },
				{ type: "reasoning", text: "b" },
				{ type: "text", text: "found" },
			]),
		)
		expect(await runAgent(request)).toBe("found")
		const live = request.report.mock.calls.flatMap(([change]) => ("live" in change ? [change.live] : []))
		expect(live).toEqual([
			{ since: expect.any(Number) },
			{ since: expect.any(Number), received: expect.any(Number), thinking: true },
			{ since: expect.any(Number), received: expect.any(Number), thinking: false },
			undefined,
		])
	})

	it("stops retries after two attempts", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockImplementation(() => asyncStreamFrom([]))
		await expect(runAgent({ ...request, canRetry: () => true, retryDelayMs: 1 })).rejects.toThrow("no answer")
		expect(request.reserve).toHaveBeenCalledTimes(3)
	})

	it("can be stopped while waiting for a retry", async () => {
		const request = options([])
		request.report.mockImplementation(({ phase }: { phase?: string }) => {
			if (phase === "retry") request.controller.abort()
		})
		await expect(runAgent({ ...request, canRetry: () => true })).rejects.toThrow()
		expect(request.reserve).toHaveBeenCalledOnce()
	})

	it("recovers from a missing file with a safe error result", async () => {
		const request = options([{ type: "tool_call", id: "missing", name: "read_file", arguments: '{"path":"file"}' }])
		request.inspect.mockRejectedValueOnce(new Error("private path"))
		expect(await runAgent(request)).toBe("found")
		const history = request.api.createMessage.mock.calls[1][1]
		expect(history[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "missing", is_error: true })
		expect(JSON.stringify(history)).not.toContain("private path")
	})

	it("reserves the last request for the answer and bounds long output", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			// A new path each time. The same call again and again ends a stuck run.
			.mockImplementation((_prompt: string, _messages: unknown, metadata: { tools?: unknown }) =>
				metadata.tools
					? asyncStreamFrom([
							{
								type: "tool_call",
								id: "call",
								name: "read_file",
								arguments: JSON.stringify({ path: `file${request.reserve.mock.calls.length}` }),
							},
						])
					: asyncStreamFrom([{ type: "text", text: "a".repeat(25000) }]),
			)
		const result = await runAgent({ ...request, requestLimit: 12 })
		expect(result).toContain("[Output truncated]")
		expect(result.length).toBeLessThanOrEqual(12000)
		expect(request.reserve).toHaveBeenCalledTimes(12)
		expect(request.inspect).toHaveBeenCalledTimes(11)
	})

	it("keeps the signed request prefix and disables tools on the final summary", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			// A new path each time. The same call again and again ends a stuck run.
			.mockImplementation((_prompt: string, _messages: unknown, metadata: { tool_choice?: string }) =>
				metadata.tool_choice === "none"
					? asyncStreamFrom([{ type: "text", text: "summary" }])
					: asyncStreamFrom([
							{ type: "thinking_complete", thinking: "original", signature: "signature" },
							{
								type: "tool_call",
								id: "call",
								name: "read_file",
								arguments: JSON.stringify({ path: `file${request.reserve.mock.calls.length}` }),
							},
						]),
			)
		await expect(runAgent({ ...request, requestLimit: 12 })).resolves.toBe("summary")
		const calls = request.api.createMessage.mock.calls
		expect(calls).toHaveLength(12)
		const [prompt, history, metadata] = calls[11]
		expect(prompt).toBe(calls[0][0])
		expect(calls[0][2].tools).toHaveLength(1)
		expect(metadata.tools).toEqual(calls[0][2].tools)
		expect(metadata.tool_choice).toBe("none")
		expect(history[1].content[0]).toEqual({ type: "thinking", thinking: "original", signature: "signature" })
		// The answer follows because a follow-up continues the same history.
		expect(history.at(-1)).toEqual({ role: "assistant", content: "summary" })
		expect(history.at(-2)).toEqual({ role: "user", content: expect.stringContaining("Summarize") })
		expect(request.inspect).toHaveBeenCalledTimes(11)
	})

	it("rejects oversized complete arguments before inspecting files", async () => {
		const request = options([
			{ type: "tool_call", id: "large", name: "read_file", arguments: '{"path":"file"}' + " ".repeat(4096) },
		])
		expect(await runAgent(request)).toBe("found")
		expect(request.inspect).not.toHaveBeenCalled()
	})

	it.each([
		[
			"incomplete arguments",
			{ type: "tool_call", id: "a", name: "read_file", arguments: '{"path":' },
			"complete JSON",
		],
		[
			"a tool call as text",
			{ type: "text", text: 'I will look.\n<tool_call>{"name":"read_file"}</tool_call>' },
			"as text",
		],
	] as [string, ApiStreamChunk, string][])("tells the model about %s", async (_name, chunk, hint) => {
		const request = options([chunk])
		expect(await runAgent(request)).toBe("found")
		expect(request.inspect).not.toHaveBeenCalled()
		const history = request.api.createMessage.mock.calls[1][1]
		expect(history.map(({ role }: { role: string }) => role)).toEqual(["user", "assistant", "user", "assistant"])
		expect(history[2].content).toContain(hint)
	})

	it("stops after two corrections in a row and names the likely cause", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockImplementation(() => asyncStreamFrom([{ type: "text", text: "<tool_call>{}</tool_call>" }]))
		await expect(runAgent(request)).rejects.toThrow("tool call parser")
		expect(request.reserve).toHaveBeenCalledTimes(3)
	})

	it.each([
		"The parser looks for <tool_call> in line 4.",
		"<tool_call> is matched in runner.ts:4.",
		"gpt-oss writes to=functions.NAME before a call.",
		'write_file {"path": "x"} is how a call starts.',
		"The block ends with </tool_call>",
		'Use read_file to open it. The JSON has a "name" field.',
	])("accepts the answer %s", async (text) => {
		const request = options([{ type: "text", text }])
		expect(await runAgent(request)).toBe(text)
	})

	it.each([
		'I will look.\n<tool_call>\n{"name": "read_file"',
		"<tool_call>\n<function=read_file>\n<parameter=path>",
		'Let me check. [TOOL_CALLS][{"name": "read_file", "arguments": {}}]',
		'[TOOL_CALLS]read_file[ARGS]{"path": "x"}',
		'<|start|>assistant<|channel|>commentary to=functions.read_file <|message|>{"path":"x"}',
		'analysis I should read.commentary to=functions.read_file json{"path":"x"}',
		'[{"name": "read_file", "arguments": {"path": "x"}}]',
		'```json\n{"name": "read_file", "parameters": {"path": "x"}}\n```',
		'read_file{"path": "x"}',
	])("does not accept the tool call text %s as an answer", async (text) => {
		const request = options([{ type: "text", text }])
		expect(await runAgent(request)).toBe("found")
		expect(request.reserve).toHaveBeenCalledTimes(2)
	})

	it("keeps only the findings when the last answer contains a tool call text", async () => {
		const read = { type: "tool_call" as const, id: "a", name: "read_file", arguments: '{"path":"x"}' }
		const last = (text: string) => {
			const request = options([read])
			request.api.createMessage
				.mockReset()
				.mockReturnValueOnce(asyncStreamFrom([read]))
				.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text }]))
			return runAgent({ ...request, requestLimit: 2 })
		}
		expect(await last('Found in a.ts:3.\n<tool_call>{"name":"read_file"}')).toBe("Found in a.ts:3.")
		for (const bare of [
			'<tool_call>{"name":"read_file"}',
			"<|start|>assistant<|channel|>commentary to=functions.read_file",
			"assistantcommentary to=functions.read_file",
			'```\nread_file{"path": "x"}\n```',
		])
			await expect(last(bare)).rejects.toThrow("tool call parser")
	})

	it("keeps the whole text when the last request also sends a broken call", async () => {
		const request = options([])
		const read = { type: "tool_call" as const, id: "a", name: "read_file", arguments: '{"path":"x"}' }
		request.api.createMessage
			.mockReset()
			.mockReturnValueOnce(asyncStreamFrom([read]))
			.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "text", text: "Found in a.ts:3." },
					{ ...read, arguments: "{" },
				]),
			)
		expect(await runAgent({ ...request, requestLimit: 2 })).toBe("Found in a.ts:3.")
		expect(request.api.createMessage.mock.calls[0][0]).toContain("at most 2 requests")
	})

	it("continues the conversation with alternating roles after a follow-up", async () => {
		const request = options([])
		const conversation: Conversation = { messages: [], tokens: 0 }
		const inbox: string[] = []
		const roles: string[][] = []
		const reply = (chunk: ApiStreamChunk) => (_prompt: string, messages: { role: string }[]) => {
			roles.push(messages.map(({ role }) => role))
			return asyncStreamFrom<ApiStreamChunk>([{ type: "usage", inputTokens: 5, outputTokens: 5 }, chunk])
		}
		const read: ApiStreamChunk = { type: "tool_call", id: "a", name: "read_file", arguments: '{"path":"x"}' }
		request.api.createMessage
			.mockReset()
			.mockImplementationOnce((...args: Parameters<ReturnType<typeof reply>>) => {
				inbox.push("look in b.ts too")
				return reply(read)(...args)
			})
			.mockImplementationOnce(reply({ type: "text", text: "first" }))
			.mockImplementationOnce(reply({ type: "text", text: "second" }))
		const run = { ...request, requestLimit: 12, conversation, takeMessages: () => inbox.splice(0) }
		expect(await runAgent(run)).toBe("first")
		// Strict templates reject a user message directly after a tool message.
		const sent = convertToOpenAiMessages(conversation.messages.slice(0, 3))
		expect(sent.map(({ role }) => role)).toEqual(["user", "assistant", "tool"])
		expect(sent[2].content).toContain("look in b.ts too")
		inbox.push("fix it")
		expect(await runAgent(run)).toBe("second")
		expect(roles.at(-1)).toEqual(["user", "assistant", "user", "assistant", "user"])
		expect(conversation.messages[4].content).toContain("fix it")
		expect(conversation.messages[4].content).toContain("at most 12 more requests")
		expect(conversation.tokens).toBe(30)
	})

	it("reports each step in order", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: 'read_file{"path": "x"}' }]))
			.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "text", text: "I will look." },
					{ type: "tool_call", id: "a", name: "read_file", arguments: '{"path":"src/a.ts"}' },
					{ type: "tool_call", id: "b", name: "write_file", arguments: '{"path":"src/b.ts"}' },
					{ type: "tool_call", id: "c", name: "search_files", arguments: '{"path":"src","query":"login"}' },
				]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "found" }]))
		const report = vi.fn()
		await runAgent({ ...request, report })
		expect(report.mock.calls.flatMap(([change]) => change.step ?? [])).toEqual([
			{ kind: "task", text: request.message },
			{ kind: "correction", text: expect.stringContaining("written as text") },
			{ kind: "note", text: "I will look." },
			{ kind: "tool", text: "read_file src/a.ts" },
			{ kind: "tool", text: "write_file src/b.ts", failed: true },
			{ kind: "tool", text: "search_files src login", failed: true },
		])
	})

	it("corrects a mistake after a tool result with alternating roles", async () => {
		const request = options([{ type: "tool_call", id: "a", name: "read_file", arguments: '{"path":"x"}' }])
		request.api.createMessage
			.mockReset()
			.mockReturnValueOnce(
				asyncStreamFrom([{ type: "tool_call", id: "a", name: "read_file", arguments: '{"path":"x"}' }]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: 'read_file{"path": "y"}' }]))
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "found" }]))
		expect(await runAgent(request)).toBe("found")
		const roles = request.api.createMessage.mock.calls[2][1].map(({ role }: { role: string }) => role)
		expect(roles).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"])
	})

	it("uses the configured request limit", async () => {
		const request = options([])
		request.api.createMessage
			.mockReset()
			.mockReturnValueOnce(
				asyncStreamFrom([{ type: "tool_call", id: "a", name: "read_file", arguments: '{"path":"x"}' }]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "summary" }]))
		expect(await runAgent({ ...request, requestLimit: 2 })).toBe("summary")
		expect(request.report).toHaveBeenCalledWith({ request: 2, phase: "summary" })
	})

	it.each(["read_file", "search_files"] as const)(
		"rejects a swapped file descriptor during %s",
		async (operation) => {
			const base = await fs.mkdtemp(path.join(os.tmpdir(), "agent-"))
			const root = path.join(base, "root")
			try {
				await fs.mkdir(root)
				await fs.writeFile(path.join(root, "file"), "safe")
				const outside = path.join(base, "outside")
				await fs.writeFile(outside, "secret")
				const open = fs.open
				// Simulate a parent link swapped only during open. Path checks still see the approved file.
				const spy = vi.spyOn(fs, "open").mockImplementationOnce(() => open(outside, "r"))
				try {
					const input = operation === "read_file" ? { path: "file" } : { path: ".", query: "secret" }
					await expect(
						inspectWorkspace(root, operation, input, () => true, new AbortController().signal),
					).rejects.toThrow("Access denied")
					expect(spy).toHaveBeenCalledOnce()
				} finally {
					spy.mockRestore()
				}
			} finally {
				await fs.rm(base, { recursive: true, force: true })
			}
		},
	)

	it("reports the output limit within the final matching file", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-"))
		try {
			await fs.writeFile(path.join(root, "matches"), ("needle" + "x".repeat(290) + "\n").repeat(200))
			expect(
				await inspectWorkspace(
					root,
					"search_files",
					{ path: ".", query: "needle" },
					() => true,
					new AbortController().signal,
				),
			).toContain("[Limit reached.")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("retains other results when an entry disappears during inspection", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			const gone = path.join(root, "gone")
			await fs.writeFile(gone, "gone")
			await fs.writeFile(path.join(root, "keep"), "keep")
			const realpath = fs.realpath
			const spy = vi.spyOn(fs, "realpath").mockImplementation(async (file) => {
				if (file === gone) await fs.unlink(gone)
				return realpath(file)
			})
			try {
				await expect(
					inspectWorkspace(root, "list_files", { path: "." }, () => true, new AbortController().signal),
				).resolves.toBe("keep\n")
				await expect(
					inspectWorkspace(root, "list_files", { path: "missing" }, () => true, new AbortController().signal),
				).rejects.toThrow()
			} finally {
				spy.mockRestore()
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("reads a large file by offset and reports searches beyond the scan limit", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			await fs.writeFile(path.join(root, "large"), "line\n".repeat(60000) + "needle")
			const signal = new AbortController().signal
			expect(
				await inspectWorkspace(root, "read_file", { path: "large", offset: 60001 }, () => true, signal),
			).toBe("needle")
			expect(
				await inspectWorkspace(root, "search_files", { path: ".", query: "needle" }, () => true, signal),
			).toContain("Scan incomplete")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})

	it("streams a split read call and does not publish reasoning", async () => {
		const request = options([
			{ type: "reasoning", text: "private" },
			{ type: "tool_call_partial", index: 0, arguments: '{"path":' },
			{ type: "tool_call_partial", index: 0, name: "read_file", id: "call", arguments: '"file"}' },
			{ type: "usage", inputTokens: 20, outputTokens: 10 },
		])
		expect(await runAgent(request)).toBe("found")
		expect(request.inspect).toHaveBeenCalledWith("read_file", { path: "file" }, undefined)
		expect(request.reserve).toHaveBeenCalledTimes(2)
		expect(request.charge).toHaveBeenCalledOnce()
		expect(JSON.stringify(request.report.mock.calls)).not.toContain("private")
	})
	it.each(["spawn_agent", "execute_command", "write_to_file", "search_files", "grep_codebase"])(
		"never runs %s and tells the model which tools it can use",
		async (name) => {
			const request = options([{ type: "tool_call", name, id: "a", arguments: "{}" }])
			expect(await runAgent(request)).toBe("found")
			expect(request.inspect).not.toHaveBeenCalled()
			const history = JSON.stringify(request.api.createMessage.mock.calls[1][1])
			expect(history).toContain("This tool is not available. Use only these tools: read_file.")
			expect(history).toContain('"is_error":true')
		},
	)
	it("finds a match beyond the first 500 files", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "subagent-")))
		try {
			await Promise.all(Array.from({ length: 700 }, (_, i) => fs.writeFile(path.join(root, `f${i}`), "")))
			await fs.mkdir(path.join(root, "zz"))
			await fs.writeFile(path.join(root, "zz", "last"), "needle")
			const signal = new AbortController().signal
			expect(
				await inspectWorkspace(root, "search_files", { path: ".", query: "needle" }, () => true, signal),
			).toBe(path.join("zz", "last") + ":1:needle\n")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
	it("does not expose provider exceptions in the monitor", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockReturnValue(
			(async function* () {
				yield { type: "text", text: "starting" }
				throw new Error("private response")
			})(),
		)
		await expect(runAgent(request)).rejects.toThrow("The subagent model request failed.")
		expect(JSON.stringify(request.report.mock.calls)).not.toContain("private response")
	})

	it("keeps synchronous provider errors out of the saved result", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockImplementation(() => {
			throw new Error("private request headers")
		})
		await expect(runAgent(request)).rejects.toThrow(/^The subagent model request failed\.$/)
	})

	it("settles cancellation when the provider ignores its signal", async () => {
		const request = options([])
		request.api.createMessage.mockReset().mockReturnValue(
			(async function* () {
				await new Promise<void>(() => {})
				yield { type: "text", text: "late" }
			})(),
		)
		const pending = runAgent(request)
		request.controller.abort()
		await expect(pending).rejects.toThrow()
		expect(request.inspect).not.toHaveBeenCalled()
	})

	it("aborts before sending another request", async () => {
		const request = options([{ type: "tool_call", name: "read_file", id: "a", arguments: '{"path":"file"}' }])
		request.inspect.mockImplementation(async () => {
			request.controller.abort()
			return ""
		})
		await expect(runAgent(request)).rejects.toThrow()
		expect(request.reserve).toHaveBeenCalledOnce()
	})
	it.each(["list_files", "search_files", "read_file"] as const)(
		"excludes Git metadata from %s",
		async (operation) => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
			try {
				await fs.mkdir(path.join(root, ".git"))
				await fs.writeFile(path.join(root, ".git", "config"), "private")
				await fs.writeFile(path.join(root, ".gitignore"), "public")
				const inspect = (requested: string) =>
					inspectWorkspace(
						root,
						operation,
						{ path: requested, query: "private" },
						() => true,
						new AbortController().signal,
					)
				await expect(inspect(operation === "read_file" ? ".git/config" : ".git")).rejects.toThrow(
					"Access denied",
				)
				const visible = await inspect(operation === "read_file" ? ".gitignore" : ".")
				expect(visible).toBe({ list_files: ".gitignore\n", search_files: "", read_file: "public" }[operation])
			} finally {
				await fs.rm(root, { recursive: true, force: true })
			}
		},
	)

	it("limits file operations to permitted paths and excludes symlinks", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
		try {
			await fs.writeFile(path.join(root, "permitted"), "finding")
			await fs.writeFile(path.join(root, "hidden"), "secret finding")
			await fs.symlink(path.join(root, "hidden"), path.join(root, "link"))
			const allowed = (file: string) => !file.endsWith("hidden")
			const signal = new AbortController().signal
			for (const file of ["../", "hidden", "link"])
				await expect(inspectWorkspace(root, "read_file", { path: file }, allowed, signal)).rejects.toThrow()
			expect(await inspectWorkspace(root, "list_files", { path: "." }, allowed, signal)).toBe("permitted\n")
			expect(await inspectWorkspace(root, "search_files", { path: ".", query: "finding" }, allowed, signal)).toBe(
				"permitted:1:finding\n",
			)
			expect(await inspectWorkspace(root, "read_file", { path: "permitted" }, allowed, signal)).toBe("finding")
		} finally {
			await fs.rm(root, { recursive: true, force: true })
		}
	})
})
