import * as vscode from "vscode"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { RooProtectedController } from "../../protect/RooProtectedController"
import { randomUUID } from "node:crypto"
import { onTestFinished } from "vitest"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import type { ClineMessage } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import type { ApiHandler } from "../../../api"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { Task } from "../../task/Task"
import { changeMemory } from "../../memory/store"
import { dispatchSubagent, readChanges, readStart } from "../dispatch"
import { subagents } from "../manager"
import { removeTaskWorkspaces } from "../worktree"

const build = vi.hoisted(() => vi.fn())
vi.mock("../../../api", () => ({ buildApiHandler: build }))
vi.mock("../../../utils/pathUtils", () => ({ isPathOutsideWorkspace: () => false }))
vi.mock("../../prompts/sections/custom-instructions", () => ({ addCustomInstructions: async () => "Project rules" }))

function setup(apiProvider: string = providerIdentifiers.openai) {
	const settings = new Map<string, unknown>([
		["experiments", { subagents: true }],
		["autoApprovalEnabled", true],
		["alwaysAllowReadOnly", true],
		["subagentMaxConcurrency", 1],
	])
	const provider = {
		contextProxy: { getGlobalState: (key: string) => settings.get(key) },
		getState: async () => ({ requestDelaySeconds: 0 }),
	}
	const createMessage = vi.fn<ApiHandler["createMessage"]>()
	const dispose = vi.fn()
	build.mockReturnValue({ createMessage, dispose, getModel: () => ({ info: { inputPrice: 1, outputPrice: 2 } }) })
	const budget = { reserveAgentRequest: vi.fn(), addAgentCost: vi.fn() }
	// The double supplies the task identity, provider, read policy, message history and approval budget.
	const task: Task = {
		taskId: "parent",
		taskMode: "code",
		cwd: process.cwd(),
		apiConfiguration: { apiProvider },
		providerRef: { deref: () => provider },
		autoApprovalHandler: budget,
		clineMessages: [],
		combineMessages: () => [],
		messageQueueService: new MessageQueueService(),
		hasQueuedFeedback: () => task.messageQueueService.hasUnclaimed(),
		rooIgnoreController: { getInstructions: () => "", validateAccess: (path: string) => !path.endsWith("private") },
	} as unknown as Task
	onTestFinished(() => subagents.release(task))
	const policy = { experiments: { subagents: true } }
	const approval: ClineMessage = { type: "ask", ask: "tool", ts: 1 }
	const start = async (callId = "start") => {
		const result = await dispatchSubagent(
			task,
			"spawn_agent",
			{ message: "Inspect the file" },
			callId,
			policy,
			approval,
		)
		if (!("id" in result)) throw new Error("Missing run ID")
		return result.id
	}
	return { task, settings, policy, provider, createMessage, dispose, budget, start, approval }
}

afterEach(() => {
	vi.clearAllMocks()
})

describe("subagent tool dispatch", () => {
	it.each([providerIdentifiers.openai, providerIdentifiers.anthropic])(
		"collects the %s result and accounts for each request",
		async (provider) => {
			const { task, policy, createMessage, dispose, budget, start, approval } = setup(provider)
			createMessage.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
					{ type: "text", text: "result" },
				]),
			)
			const id = await start()
			const result = await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
			expect(result).toMatchObject({
				timedOut: false,
				agents: [{ id, state: "succeeded", output: "result", tokens: 15 }],
			})
			expect(approval.subagentResult).toMatchObject({ id, output: "result" })
			expect(budget.reserveAgentRequest).toHaveBeenCalledOnce()
			expect(budget.addAgentCost).toHaveBeenCalledWith(expect.closeTo(0.00002, 10))
			expect(dispose).toHaveBeenCalledOnce()
			expect(await dispatchSubagent(task, "get_agent_status", { ids: [] }, "list", policy)).toEqual([
				approval.subagentResult,
			])
		},
	)

	it.each([12, 50])("ignores the old stored request limit of %i", async (old) => {
		const { task, settings, policy, start } = setup()
		settings.set("subagentRequestLimit", old)
		const id = await start()
		expect(await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)).toMatchObject({
			agents: [{ requestLimit: 0 }],
		})
	})

	describe("editing agents", () => {
		let directory: string
		let repo: string
		beforeEach(async () => {
			directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-edit-")))
			repo = path.join(directory, "repo")
			await fs.mkdir(repo)
			await fs.writeFile(path.join(repo, "a.ts"), "const a = 1\n")
			const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
			execFileSync("git", ["init", "-q"], { cwd: repo, env })
		})
		afterEach(() => fs.rm(directory, { recursive: true, force: true }))

		const run = async (calls: [string, object][], mode = "code", agentMode?: string) => {
			const { task, createMessage, policy, settings, provider } = setup()
			settings.set("subagentMaxRequests", 20)
			Object.assign(provider.contextProxy, { globalStorageUri: { fsPath: path.join(directory, "storage") } })
			Object.assign(task, {
				cwd: repo,
				taskMode: mode,
				rooIgnoreController: {
					getInstructions: () => "",
					validateAccess: (file: string) => file !== path.join(repo, "private.ts"),
				},
				rooProtectedController: new RooProtectedController(repo),
			})
			for (const [name, args] of calls)
				createMessage.mockReturnValueOnce(
					asyncStreamFrom([{ type: "tool_call", id: name, name, arguments: JSON.stringify(args) }]),
				)
			createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
			const input = { message: "Change it", edit: true, mode: agentMode }
			const started = await dispatchSubagent(task, "spawn_agent", input, "edit", policy)
			if (!("id" in started)) throw new Error("Missing run ID")
			const waited = await dispatchSubagent(task, "wait_agent", { ids: [started.id] }, "wait", policy)
			if (!("agents" in waited)) throw new Error("Missing result")
			const messages = createMessage.mock.lastCall?.[1] ?? []
			const results = messages.flatMap(({ content }) =>
				Array.isArray(content)
					? content.flatMap((block) =>
							block.type === "tool_result" && typeof block.content === "string" ? [block.content] : [],
						)
					: [],
			)
			return { agent: waited.agents[0], started, id: started.id, results, createMessage, task, policy, provider }
		}
		const write = (content: string, file = "a.ts"): [string, object] => ["write_file", { path: file, content }]
		const reply = (createMessage: Awaited<ReturnType<typeof run>>["createMessage"], call?: [string, object]) => {
			if (call)
				createMessage.mockReturnValueOnce(
					asyncStreamFrom([
						{ type: "tool_call", id: "x", name: call[0], arguments: JSON.stringify(call[1]) },
					]),
				)
			createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		}
		const copies = async () =>
			(await fs.readdir(path.join(directory, "storage", "wt"))).filter((n) => !n.endsWith(".json"))

		it("applies the changes, and later only the new changes of a follow-up", async () => {
			const { task, policy, id, createMessage } = await run([write("agent\n"), write("b\n", "lib/b.ts")])
			const trackFileContext = vi.fn(async () => {})
			Object.assign(task, { fileContextTracker: { trackFileContext } })
			const call = (name: "apply_agent_changes" | "message_agent" | "wait_agent", input: object) =>
				dispatchSubagent(task, name, input, name, policy)
			expect(await call("apply_agent_changes", { id })).toMatchObject({
				applied: [{ path: "a.ts" }, { path: "lib/b.ts" }],
			})
			expect(await fs.readFile(path.join(repo, "a.ts"), "utf8")).toBe("agent\n")
			expect(await fs.readFile(path.join(repo, "lib/b.ts"), "utf8")).toBe("b\n")
			expect(trackFileContext).toHaveBeenCalledWith("lib/b.ts", "roo_edited")
			await expect(call("apply_agent_changes", { id })).rejects.toThrow("no changes")
			expect(subagents.takeUnapplied(task)).toEqual([])

			await fs.writeFile(path.join(repo, "lib/b.ts"), "user\n")
			reply(createMessage, write("fixed\n"))
			await call("message_agent", { id, message: "Fix it" })
			expect(await call("wait_agent", { ids: [id] })).toMatchObject({
				agents: [{ changes: [{ path: "a.ts", status: "modified" }] }],
			})
			expect(await call("apply_agent_changes", { id })).toMatchObject({ applied: [{ path: "a.ts" }] })
			expect(await fs.readFile(path.join(repo, "a.ts"), "utf8")).toBe("fixed\n")
			expect(await fs.readFile(path.join(repo, "lib/b.ts"), "utf8")).toBe("user\n")
		})

		it("changes nothing after a conflict, and can discard the changes", async () => {
			const { task, policy, id } = await run([write("agent\n"), write("b\n", "b.ts")])
			const say = vi.fn(async () => {})
			Object.assign(task, { say })
			await fs.writeFile(path.join(repo, "a.ts"), "user\n")
			const result = await dispatchSubagent(task, "apply_agent_changes", { id }, "apply", policy)
			expect(result).toMatchObject({ conflicts: ["a.ts"], diff: expect.stringContaining("+agent") })
			expect(say).toHaveBeenCalledWith("error", expect.any(String))
			expect(await fs.readFile(path.join(repo, "a.ts"), "utf8")).toBe("user\n")
			expect(await fs.readdir(repo)).toEqual([".git", "a.ts"])
			expect(subagents.takeUnapplied(task)).toMatchObject([{ id }])
			expect(subagents.takeUnapplied(task)).toEqual([])
			await dispatchSubagent(task, "apply_agent_changes", { id, discard: true }, "discard", policy)
			expect(await copies()).toEqual([])
			await expect(readChanges(task, id, policy)).rejects.toThrow("no changes")
		})

		it("names the mode of the agent after a conflict, when the task cannot make the changes", async () => {
			const { task, policy, id } = await run([write("agent\n")], "architect", "code")
			Object.assign(task, { say: vi.fn(async () => {}) })
			await fs.writeFile(path.join(repo, "a.ts"), "user\n")
			const result = await dispatchSubagent(task, "apply_agent_changes", { id }, "apply", policy)
			expect(result).toMatchObject({ note: expect.stringContaining("new agent with edit and the mode code") })
			expect(subagents.messageDetails(task, id)).toMatchObject({ mode: "code" })
		})

		it("shows hidden and long changes in full before approval", async () => {
			await fs.writeFile(path.join(repo, ".gitattributes"), "* -diff\n")
			const long = Array.from({ length: 5000 }, (_, line) => `line ${line}`).join("\n")
			const { task, policy, id } = await run([
				write("secret\n"),
				write(long, "x.ts"),
				write(long, "y.ts"),
				write(long, "z.ts"),
			])
			const { diff, diffFile } = await readChanges(task, id, policy)
			expect(diff).toContain("+secret")
			expect(diff).toContain("The rest of the diff is not shown")
			expect(await fs.readFile(diffFile ?? "", "utf8")).toContain("+line 4999")
			await dispatchSubagent(task, "apply_agent_changes", { id, discard: true }, "discard", policy)
			expect(await fs.readdir(path.join(directory, "storage", "wt"))).toEqual([])
		})

		it("refuses to apply over unsaved editor changes or against the current mode", async () => {
			const { task, policy, id } = await run([write("agent\n")])
			const documents = vi.spyOn(vscode.workspace, "textDocuments", "get")
			const uri = vscode.Uri.file(path.join(repo, "a.ts"))
			documents.mockReturnValue([{ isDirty: true, uri } as vscode.TextDocument])
			await expect(readChanges(task, id, policy)).rejects.toThrow("unsaved changes in the editor")
			documents.mockRestore()
			Object.assign(task, { taskMode: "architect" })
			await expect(readChanges(task, id, policy)).rejects.toThrow("a.ts")
			expect(await readChanges(task, id, policy, true)).toMatchObject({ changes: [{ path: "a.ts" }] })
		})

		it("edits in the selected mode, and applies with the rules of that mode", async () => {
			const { task, policy, id, agent } = await run([write("const a = 2\n")], "architect", "Code")
			expect(agent).toMatchObject({ state: "succeeded", mode: "code", changes: [{ path: "a.ts" }] })
			expect(await readChanges(task, id, policy)).toMatchObject({ mode: "code", changes: [{ path: "a.ts" }] })
			Object.assign(task, { fileContextTracker: { trackFileContext: vi.fn() } })
			const applied = await dispatchSubagent(task, "apply_agent_changes", { id }, "apply", policy)
			expect(applied).toMatchObject({ applied: [{ path: "a.ts" }] })
			expect(await fs.readFile(path.join(repo, "a.ts"), "utf8")).toBe("const a = 2\n")
			const start = (mode: string, edit = true) => readStart(task, { message: "x", edit, mode }, policy)
			expect(start("null").mode).toBeUndefined()
			expect(start("code", false).mode).toBeUndefined()
			expect(() => start("ask")).toThrow(/cannot edit files in the mode "ask".*code/)
			expect(() => start("missing")).toThrow("Use one of")
			// The selected mode also limits the agent when the task has more rights.
			const limited = await run([write("x", "b.ts")], "code", "architect")
			expect(limited.agent).toMatchObject({ state: "failed", error: expect.stringContaining("can only edit") })
		})

		it("lets another agent review the copy, also after a fix", async () => {
			const { task, policy, id, createMessage } = await run([write("first\n")])
			const spawn = (input: object) =>
				dispatchSubagent(task, "spawn_agent", { message: "Review it", ...input }, JSON.stringify(input), policy)
			await expect(spawn({ edit: true, review_id: id })).rejects.toThrow("A reviewer cannot edit files")
			reply(createMessage, ["read_file", { path: "a.ts" }])
			const reviewer = await spawn({ review_id: id })
			if (!("id" in reviewer)) throw new Error("Missing run ID")
			await dispatchSubagent(task, "wait_agent", { ids: [reviewer.id] }, "wait", policy)
			const sent = JSON.stringify(createMessage.mock.lastCall)
			expect(sent).toContain("- modified: a.ts")
			expect(sent).toContain("+first")
			expect(sent).toContain('"content":"first\\n"')
			expect(sent).not.toContain("your own copy")

			reply(createMessage, write("second\n"))
			await dispatchSubagent(task, "message_agent", { id, message: "Fix it" }, "fix", policy)
			await expect(spawn({ review_id: id, title: "early" })).rejects.toThrow("still active")
			await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
			reply(createMessage)
			await dispatchSubagent(task, "message_agent", { id: reviewer.id, message: "Check again" }, "again", policy)
			await dispatchSubagent(task, "wait_agent", { ids: [reviewer.id] }, "wait", policy)
			const last = createMessage.mock.lastCall?.[1].filter(({ role }) => role === "user").at(-1)?.content
			expect(JSON.stringify(last)).toContain("+second")
			// The diff must not look like an instruction of the main agent.
			expect(JSON.stringify(last)).toMatch(/Check again.*You review the changes of another agent.*\+second/)
		})

		it("ends a wait when the user sends a message, and keeps the agent running", async () => {
			const { task, policy, createMessage } = await run([])
			createMessage.mockImplementationOnce(async function* () {
				await new Promise(() => {})
				yield { type: "text", text: "never" }
			})
			const started = await dispatchSubagent(task, "spawn_agent", { message: "slow" }, "slow", policy)
			if (!("id" in started)) throw new Error("Missing run ID")
			const input = { ids: [started.id], timeout_ms: 120_000 }
			const wait = () => dispatchSubagent(task, "wait_agent", input, "wait", policy)
			const waiting = wait()
			task.messageQueueService.addMessage("status?")
			const expected = { timedOut: true, agents: [{ state: "running" }] }
			expect(await waiting).toMatchObject(expected)
			expect(task.messageQueueService.listenerCount("stateChanged")).toBe(0)
			// A message that is already in the queue also ends the wait.
			const again = await wait()
			expect(again).toMatchObject(expected)
			expect(JSON.stringify(again)).not.toContain('"live"')
		})

		it("starts a normal agent when a model makes up a review_id", async () => {
			const { task, policy, id, createMessage } = await run([])
			const review_id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301"
			expect(readStart(task, { message: "Fix it", edit: true, review_id }, policy).review_id).toBeUndefined()
			expect(() => readStart(task, { message: "Look", review_id }, policy)).toThrow("Use null for review_id")
			expect(() => readStart(task, { message: "Look", review_id: id }, policy)).toThrow("no changes")
			reply(createMessage)
			const started = await dispatchSubagent(
				task,
				"spawn_agent",
				{ message: "x", edit: true, review_id },
				"b",
				policy,
			)
			expect(started).toMatchObject({ state: "running", note: expect.stringContaining("reviews nothing") })
			// The test must not delete the folders while the agent still works in them.
			if ("id" in started) await dispatchSubagent(task, "wait_agent", { ids: [started.id] }, "w", policy)
		})

		it("keeps open changes after the task closes, and deletes a copy without changes", async () => {
			const changed = await run([write("agent\n")])
			const unchanged = await run([])
			expect(await copies()).toHaveLength(2)
			subagents.release(unchanged.task)
			await vi.waitFor(async () => expect(await copies()).toEqual([changed.id.slice(0, 8)]))

			const { task, policy, id, agent } = changed
			subagents.release(task)
			const message: ClineMessage = {
				type: "ask",
				ask: "tool",
				ts: 1,
				subagentResult: { ...agent, state: "succeeded", ended: 2 },
			}
			const persistSubagentResult = vi.fn(async () => {})
			Object.assign(task, {
				clineMessages: [message],
				persistSubagentResult,
				fileContextTracker: { trackFileContext: async () => {} },
			})
			subagents.restore(task, [message], [])
			await dispatchSubagent(task, "apply_agent_changes", { id }, "apply", policy)
			expect(await fs.readFile(path.join(repo, "a.ts"), "utf8")).toBe("agent\n")
			expect(message.subagentResult?.changes).toEqual([])
			expect(persistSubagentResult).toHaveBeenCalledWith(message)
		})

		it("changes files only in the copy and lists them", async () => {
			const { agent, results, createMessage } = await run([
				["edit_file", { path: "a.ts", old_string: "1", new_string: "2" }],
				["write_file", { path: "lib/b.ts", content: "b\n" }],
				["read_file", { path: "a.ts" }],
			])
			expect(results).toEqual(["Changed a.ts.", "Created lib/b.ts.", "const a = 2\n"])
			expect(agent).toMatchObject({
				state: "succeeded",
				changes: [
					{ path: "a.ts", status: "modified" },
					{ path: "lib/b.ts", status: "added" },
				],
			})
			expect(await fs.readFile(path.join(repo, "a.ts"), "utf8")).toBe("const a = 1\n")
			expect(await fs.readdir(repo)).toEqual([".git", "a.ts"])
			expect(createMessage.mock.calls[0][0]).toContain("your own copy of the project")
			// The copy belongs to the chat, so it is deleted with the chat.
			await removeTaskWorkspaces(path.join(directory, "storage", "wt"), ["parent"])
			expect(
				(await fs.readdir(path.join(directory, "storage", "wt"))).filter((n) => n.endsWith(".json")),
			).toEqual([])
		})

		it("lists the changes of a stopped agent", async () => {
			const { task, createMessage, policy, provider } = setup()
			Object.assign(provider.contextProxy, { globalStorageUri: { fsPath: path.join(directory, "storage") } })
			Object.assign(task, { cwd: repo })
			const args = '{"path":"b.ts","content":"b"}'
			createMessage
				.mockReturnValueOnce(
					asyncStreamFrom([{ type: "tool_call", id: "a", name: "write_file", arguments: args }]),
				)
				.mockImplementationOnce(async function* () {
					await new Promise(() => {})
					yield { type: "text", text: "never" }
				})
			const started = await dispatchSubagent(task, "spawn_agent", { message: "x", edit: true }, "stop", policy)
			if (!("id" in started)) throw new Error("Missing run ID")
			await vi.waitFor(() => expect(createMessage).toHaveBeenCalledTimes(2))
			const stopped = await dispatchSubagent(task, "stop_agent", { id: started.id }, "stop it", policy)
			expect(stopped).toMatchObject({ changes: [{ path: "b.ts", status: "added" }] })
		})

		it("follows the ignore, protection and mode rules of the workspace", async () => {
			const code = await run([
				["write_file", { path: "private.ts", content: "x" }],
				["write_file", { path: "AGENTS.md", content: "x" }],
			])
			expect(code.results).toEqual([expect.stringContaining(".rooignore"), expect.stringContaining("protected")])
			expect(code.agent.changes).toEqual([])
			const architect = await run([["write_file", { path: "b.ts", content: "x" }]], "architect")
			expect(architect.results).toEqual([expect.stringContaining("b.ts")])
			expect(architect.agent.changes).toEqual([])
			expect(architect.agent).toMatchObject({ state: "failed", output: "done" })
			expect(architect.agent.error).toMatch(/changed no files.*can only edit files matching/)
			expect(JSON.stringify(architect.createMessage.mock.calls[0])).toContain("can change only files that match")
			expect(architect.started).toMatchObject({
				note: expect.stringContaining("start an agent with a mode"),
			})
			// A message that arrives during the last request still gets an answer.
			const { task, policy, id, createMessage } = architect
			const send = (message: string) => dispatchSubagent(task, "message_agent", { id, message }, message, policy)
			createMessage.mockReset()
			createMessage
				.mockReturnValueOnce(
					asyncStreamFrom([
						{ type: "tool_call", id: "w", name: "write_file", arguments: '{"path":"b.ts","content":"x"}' },
					]),
				)
				.mockImplementationOnce(() => {
					void send("Write plan.md instead")
					return asyncStreamFrom([{ type: "text", text: "cannot" }])
				})
			reply(createMessage, write("# Plan\n", "plan.md"))
			await send("Try again")
			const again = await dispatchSubagent(task, "wait_agent", { ids: [id] }, "again", policy)
			expect(again).toMatchObject({ agents: [{ state: "succeeded", changes: [{ path: "plan.md" }] }] })
			expect(JSON.stringify(again)).toMatch(/cannot.*changed no files.*done/)
			// One refused file does not hide the other changes.
			const mixed = await run([write("x", "b.ts"), write("# Plan\n", "plan.md")], "architect")
			expect(mixed.agent).toMatchObject({ state: "succeeded", changes: [{ path: "plan.md", status: "added" }] })
			const failed = await run([["write_file", { path: "../x.ts", content: "x" }]])
			expect(JSON.stringify(failed.results)).not.toContain(directory)
			await expect(run([], "ask")).rejects.toThrow("do not allow an agent to edit")
		})
	})

	it("gives the memories to an agent, without the instruction to save", async () => {
		const storage = await realpath(await mkdtemp(join(tmpdir(), "agent-memory-")))
		try {
			const { task, createMessage, start, policy } = setup()
			await changeMemory(storage, task.cwd, "project", { add: "Run the tests with mvn -q test" })
			// Memories are cached by task ID, and other tests use "parent".
			Object.assign(task, { globalStoragePath: storage, taskId: "with-memory" })
			Object.assign(policy.experiments, { memory: true })
			createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
			await dispatchSubagent(task, "wait_agent", { ids: [await start()] }, "wait", policy)
			const sent = JSON.stringify(createMessage.mock.lastCall)
			expect(sent).toContain("Run the tests with mvn -q test")
			expect(sent).not.toContain("update_memory")
		} finally {
			await rm(storage, { recursive: true, force: true })
		}
	})

	it("sends a follow-up to the same conversation", async () => {
		const { task, createMessage, start, policy, settings } = setup()
		createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "first" }]))
		createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "second" }]))
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		await dispatchSubagent(task, "message_agent", { id, message: "Fix it" }, "message", policy)
		const result = await dispatchSubagent(task, "wait_agent", { ids: [id] }, "again", policy)
		expect(result).toMatchObject({ agents: [{ id, output: "second" }] })
		expect(createMessage.mock.calls[1][0]).toBe(createMessage.mock.calls[0][0])
		expect(JSON.stringify(createMessage.mock.calls[1][1])).toMatch(/Inspect the file.*first.*Fix it/)
		settings.set("experiments", {})
		await expect(dispatchSubagent(task, "message_agent", { id, message: "Fix it" }, "off", policy)).rejects.toThrow(
			"unavailable",
		)
	})

	it("uses the final Anthropic cost and cumulative output once", async () => {
		const { task, createMessage, budget, start, policy } = setup(providerIdentifiers.anthropic)
		createMessage.mockReturnValueOnce(
			asyncStreamFrom([
				{ type: "usage", inputTokens: 10, outputTokens: 1 },
				{ type: "usage", inputTokens: 0, outputTokens: 6 },
				{ type: "usage", inputTokens: 0, outputTokens: 0, totalCost: 0.25 },
				{ type: "text", text: "done" },
			]),
		)
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		expect(budget.addAgentCost).toHaveBeenCalledExactlyOnceWith(0.25)
		expect(subagents.status(task)[0].tokens).toBe(16)
	})

	it("keeps signed Anthropic thinking only in the worker tool continuation", async () => {
		const { task, createMessage, start, policy, approval } = setup(providerIdentifiers.anthropic)
		createMessage
			.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "reasoning", text: "display only" },
					{ type: "thinking_complete", thinking: "exact text", signature: "signed" },
					{ type: "tool_call", id: "read", name: "read_file", arguments: '{"path":"private"}' },
				]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		expect(createMessage.mock.calls[1][1][1].content).toEqual([
			{ type: "thinking", thinking: "exact text", signature: "signed" },
			expect.objectContaining({ type: "tool_use", id: "read" }),
		])
		expect(JSON.stringify(approval)).not.toMatch(/signed|exact text|display only/)
	})

	it("passes the Gemini signature to the next request only", async () => {
		const { task, createMessage, start, policy, approval } = setup(providerIdentifiers.gemini)
		build.mockReturnValueOnce({
			createMessage,
			getModel: () => ({ info: {} }),
			getThoughtSignature: () => "signature",
		})
		createMessage
			.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "tool_call", id: "read", name: "read_file", arguments: '{"path":"private"}' },
				]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		expect(createMessage.mock.calls[1][1][1].content).toContainEqual({
			type: "thoughtSignature",
			thoughtSignature: "signature",
		})
		expect(JSON.stringify(approval)).not.toContain("signature")
	})

	it("releases capacity when preparation never resolves", async () => {
		const { task, provider, start, createMessage, policy } = setup()
		vi.spyOn(provider, "getState").mockImplementationOnce(() => new Promise(() => {}))
		createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const first = await start()
		const second = await start("second")
		await dispatchSubagent(task, "stop_agent", { id: first }, "stop", policy)
		expect(
			await dispatchSubagent(task, "wait_agent", { ids: [first, second], timeout_ms: 500 }, "wait", policy),
		).toMatchObject({ agents: [{ state: "cancelled" }, { state: "succeeded" }] })
	})

	it.each(["public", "private", "revoked"])(
		"checks the ignore policy before returning %s file content",
		async (name) => {
			const { task, policy, createMessage, start, provider } = setup()
			if (name === "revoked")
				vi.spyOn(provider, "getState")
					.mockResolvedValueOnce({ requestDelaySeconds: 0 })
					.mockImplementation(async () => {
						Object.assign(task, { taskMode: "orchestrator" })
						return { requestDelaySeconds: 0 }
					})
			const directory = await realpath(await mkdtemp(join(tmpdir(), "agent-dispatch-")))
			try {
				Object.assign(task, { cwd: directory })
				await writeFile(join(directory, name), "sample content")
				createMessage
					.mockReturnValueOnce(
						asyncStreamFrom([
							{
								type: "tool_call",
								id: "read",
								name: "read_file",
								arguments: JSON.stringify({ path: name }),
							},
						]),
					)
					.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
				const id = await start()
				await dispatchSubagent(task, "wait_agent", { ids: [id], mode: "all" }, "wait", policy)
				const history = createMessage.mock.calls[1][1]
				expect(history[2].content).toMatchObject([{ type: "tool_result", is_error: name !== "public" }])
				expect(JSON.stringify(history).includes("sample content")).toBe(name === "public")
			} finally {
				await rm(directory, { recursive: true, force: true })
			}
		},
	)

	it("withholds file tools without read approval and lets the parent stop the run", async () => {
		const { task, settings, createMessage, policy, start } = setup()
		settings.set("alwaysAllowReadOnly", false)
		createMessage.mockReturnValueOnce(
			(async function* () {
				await new Promise<void>(() => {})
				yield { type: "text", text: "late" }
			})(),
		)
		const id = await start()
		await vi.waitFor(() => expect(createMessage).toHaveBeenCalledOnce())
		expect(createMessage.mock.calls[0][2]?.tools).toBeUndefined()
		await dispatchSubagent(task, "stop_agent", { id }, "stop", policy)
		expect(
			await dispatchSubagent(task, "wait_agent", { ids: [id], mode: "any", timeout_ms: 1000 }, "wait", policy),
		).toMatchObject({ timedOut: false, agents: [{ id, state: "cancelled" }] })
	})

	it("names the read setting when an editing agent cannot start", async () => {
		const { task, policy, settings } = setup()
		settings.set("alwaysAllowReadOnly", false)
		const input = { message: "Change it", edit: true }
		await expect(dispatchSubagent(task, "spawn_agent", input, "edit", policy)).rejects.toThrow(
			"Settings > Auto-Approve > Read",
		)
	})

	it.each(["abort", "abandoned"] as const)("blocks a start after the task sets %s", async (flag) => {
		const { task, start, budget } = setup()
		Object.assign(task, { [flag]: true })
		await expect(start()).rejects.toThrow("Subagents are unavailable.")
		expect(subagents.status(task)).toEqual([])
		expect(build).not.toHaveBeenCalled()
		expect(budget.reserveAgentRequest).not.toHaveBeenCalled()
	})

	it.each([
		{ field: "message", input: { message: "a".repeat(16001) } },
		{ field: "title", input: { message: "Review", title: "b".repeat(121) } },
	])("rejects an oversized $field before starting a worker", async ({ input }) => {
		const { task, policy } = setup()
		await expect(dispatchSubagent(task, "spawn_agent", input, "call", policy)).rejects.toThrow(
			"The arguments are not valid.",
		)
		expect(build).not.toHaveBeenCalled()
		expect(subagents.status(task)).toEqual([])
	})

	it("accepts the maximum message and title lengths", async () => {
		const { task, policy, createMessage, approval } = setup()
		createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const input = { message: "a".repeat(16000), title: "b".repeat(120) }
		const run = await dispatchSubagent(task, "spawn_agent", input, "call", policy, approval)
		if (!("id" in run)) throw new Error("Missing run ID")
		expect(run).toMatchObject({ title: input.title })
		await expect(dispatchSubagent(task, "wait_agent", { ids: [run.id] }, "wait", policy)).resolves.toMatchObject({
			agents: [{ state: "succeeded" }],
		})
	})

	it.each(["get_agent_status", "wait_agent"] as const)("limits %s to eight run IDs", async (name) => {
		const { task, policy } = setup()
		subagents.configure(true, 2)
		const ids = Array.from({ length: 9 }, (_, i) => subagents.spawn(task, String(i), "review", async () => "done"))
		const accepted = await dispatchSubagent(task, name, { ids: ids.slice(0, 8) }, "ok", policy)
		expect("agents" in accepted ? accepted.agents : accepted).toHaveLength(8)
		await expect(dispatchSubagent(task, name, { ids }, "too-many", policy)).rejects.toThrow(
			"The arguments are not valid.",
		)
	})

	it.each([0, 120001])("rejects a wait timeout of %i ms before ID lookup", async (timeout_ms) => {
		const { task, policy } = setup()
		await expect(
			dispatchSubagent(task, "wait_agent", { ids: [randomUUID()], timeout_ms }, "wait", policy),
		).rejects.toThrow("The arguments are not valid.")
	})

	it.each([1, 120000])("accepts the wait boundary of %i ms", async (timeout_ms) => {
		const { task, policy } = setup()
		subagents.configure(true, 1)
		const id = subagents.spawn(task, "call", "review", async () => "done")
		await expect(
			dispatchSubagent(task, "wait_agent", { ids: [id], timeout_ms }, "wait", policy),
		).resolves.toMatchObject({ timedOut: false, agents: [{ state: "succeeded" }] })
	})

	it("rejects disabled and malformed requests before constructing a provider", async () => {
		const { task, settings, policy, start } = setup()
		await expect(dispatchSubagent(task, "wait_agent", { ids: [] }, "wait", policy)).rejects.toThrow()
		await expect(dispatchSubagent(task, "spawn_agent", { message: " " }, "invalid", policy)).rejects.toThrow()
		settings.set("experiments", { subagents: false })
		await expect(start()).rejects.toThrow("unavailable")
		expect(build).not.toHaveBeenCalled()
	})
})
