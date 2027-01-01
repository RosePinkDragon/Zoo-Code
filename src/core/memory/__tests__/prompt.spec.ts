import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resolveEffectiveToolPolicy } from "../../prompts/tools/effective-tool-policy"
import { memoriesForTask, memorySection } from "../prompt"
import { changeMemory, ensureMemoryFile, MAX_MEMORY_TOTAL } from "../store"

describe("memory in the prompt", () => {
	let storage: string
	const cwd = process.cwd()
	beforeEach(async () => {
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-memory-"))
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(storage, { recursive: true, force: true })
	})

	it("keeps the memories of an open task, and loads new ones for a new task", async () => {
		const task = { taskId: "first", cwd }
		await changeMemory(storage, cwd, "project", { add: "one" })
		await changeMemory(storage, cwd, "general", { add: "Use short answers" })
		const before = memorySection(await memoriesForTask(task, storage), true)
		expect(before).toMatch(
			/About this project:\n- \[[0-9a-f]{6}\] one\n\nFor all projects:\n- \[[0-9a-f]{6}\] Use short/,
		)
		await changeMemory(storage, cwd, "project", { add: "two" })
		expect(memorySection(await memoriesForTask(task, storage), true)).toBe(before)
		// A stop or a return from a subtask makes a new object for the same chat.
		expect(memorySection(await memoriesForTask({ ...task }, storage), true)).toBe(before)
		expect(memorySection(await memoriesForTask({ taskId: "second", cwd }, storage), true)).toContain("two")
	})

	it("limits text that the user wrote, and says so", () => {
		const long = { id: "a", text: "x".repeat(MAX_MEMORY_TOTAL - 10) }
		const text = memorySection({ project: [long, { id: "b", text: "y".repeat(20) }], general: [] }, false)
		expect(text).not.toContain("yyy")
		expect(text).toContain("do not fit")
	})

	it("says nothing to a reader without memories, but tells the main model how to save", () => {
		expect(memorySection({ project: [], general: [] }, false)).toBe("")
		expect(memorySection({ project: [], general: [] }, true)).toContain("Use update_memory")
	})

	it("does not stop the chat when a file is damaged", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		await fs.writeFile(await ensureMemoryFile(storage, cwd, "general"), Buffer.from([0xff, 0xfe, 0x2d]))
		expect(await memoriesForTask({ taskId: "damaged", cwd }, storage)).toEqual({ project: [], general: [] })
	})

	it("offers the tool only when memory is on", () => {
		const has = (memory: boolean, mode = "ask") =>
			resolveEffectiveToolPolicy({ mode, experiments: { memory } }).tools.has("update_memory")
		expect([has(true), has(true, "orchestrator"), has(false)]).toEqual([true, true, false])
	})
})
