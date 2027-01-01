import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolUse } from "../../../shared/tools"
import { readMemories, type MemoryScope } from "../../memory/store"
import type { Task } from "../../task/Task"
import { updateMemoryTool } from "../UpdateMemoryTool"

describe("updateMemoryTool", () => {
	let storage: string
	beforeEach(async () => {
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-memory-"))
	})
	afterEach(() => fs.rm(storage, { recursive: true, force: true }))

	const call = async (args: ToolUse<"update_memory">["nativeArgs"], memory = true, say = vi.fn()) => {
		const task = {
			say,
			cwd: storage,
			globalStoragePath: storage,
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			providerRef: { deref: () => ({ getState: async () => ({ experiments: { memory } }) }) },
		}
		const pushToolResult = vi.fn()
		const askApproval = vi.fn()
		const block: ToolUse<"update_memory"> = {
			type: "tool_use",
			name: "update_memory",
			params: {},
			nativeArgs: args,
			partial: false,
		}
		const handleError = vi.fn()
		const callbacks = { askApproval, pushToolResult, handleError, toolCallId: "call" }
		await updateMemoryTool.handle(task as unknown as Task, block, callbacks)
		expect(askApproval).not.toHaveBeenCalled()
		expect(pushToolResult).toHaveBeenCalledOnce()
		return { result: String(pushToolResult.mock.calls[0][0]), mistakes: task.consecutiveMistakeCount, handleError }
	}
	const texts = async (scope: MemoryScope) => (await readMemories(storage, storage, scope)).map(({ text }) => text)

	it("saves, changes and forgets without asking", async () => {
		const saved = await call({ text: "one", id: "null", scope: null })
		const id = saved.result.match(/ID (\w{6})/)![1]
		expect(await texts("project")).toEqual(["one"])
		expect((await call({ text: "one", id: null, scope: "project" })).result).toContain("already exists")
		await call({ text: "two", id: `[${id}]`, scope: null })
		expect(await texts("project")).toEqual(["two"])
		expect((await call({ text: null, id: "two", scope: null })).result).toContain("Deleted")
		expect(await texts("project")).toEqual([])
	})

	it("shows each change in the chat, but not an unchanged memory", async () => {
		const say = vi.fn()
		await call({ text: "one", id: null, scope: null }, true, say)
		await call({ text: "one", id: null, scope: null }, true, say)
		await call({ text: "two", id: "one", scope: null }, true, say)
		await call({ text: null, id: "two", scope: null }, true, say)
		expect(say.mock.calls.map(([type, text]) => [type, JSON.parse(text).memory])).toEqual([
			["tool", { scope: "project", added: "one" }],
			["tool", expect.objectContaining({ scope: "project", added: "two", removed: "one" })],
			["tool", expect.objectContaining({ scope: "project", removed: "two" })],
		])
	})

	it("reverses the change when the chat cannot show it", async () => {
		await call({ text: "one", id: null, scope: null })
		const say = vi.fn().mockRejectedValue(new Error("aborted"))
		await call({ text: "two", id: "one", scope: null }, true, say)
		expect(say).toHaveBeenCalledOnce()
		expect(await texts("project")).toEqual(["one"])
	})

	it("finds a memory by its ID when the scope is wrong", async () => {
		const id = (await call({ text: "one", id: null, scope: "general" })).result.match(/ID (\w{6})/)![1]
		await call({ text: null, id, scope: "project" })
		expect(await texts("general")).toEqual([])
	})

	it.each([
		[{ text: null, id: null, scope: null }, true, "Give text"],
		[{ text: null, id: "ffffff", scope: null }, true, "There is no memory"],
		[{ text: "The password is " + "hunter2!", id: null, scope: null }, true, "Do not save secrets"],
		[{ text: "x", id: null, scope: "other" }, true, "scope"],
		[{ text: "x", id: null, scope: null }, false, "turned off"],
	])("explains why it cannot save %j (memory on: %s)", async (args, memory, message) => {
		const { result, mistakes } = await call(args, memory)
		expect(result).toContain(message)
		expect(mistakes).toBe(1)
		expect(await texts("project")).toEqual([])
	})
})
