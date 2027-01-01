import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ClineMessage } from "@roo-code/types"
import { changeMemory, readMemories } from "../../memory/store"
import { Task } from "../Task"

describe("Task.undoMemoryChange", () => {
	let storage: string
	beforeEach(async () => {
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-memory-"))
	})
	afterEach(() => fs.rm(storage, { recursive: true, force: true }))

	const setup = async () => {
		const memory = await changeMemory(storage, storage, "project", { add: "one" })
		const message: ClineMessage = {
			ts: 1,
			type: "say",
			say: "tool",
			text: JSON.stringify({ tool: "updateMemory", memory }),
		}
		const task = {
			cwd: storage,
			globalStoragePath: storage,
			clineMessages: [message],
			saveClineMessages: vi.fn(),
			updateClineMessage: vi.fn(),
		}
		const undo = () => Task.prototype.undoMemoryChange.call(task as unknown as Task, 1)
		const texts = async () => (await readMemories(storage, storage, "project")).map(({ text }) => text)
		return { task, message, undo, texts }
	}

	it("restores the file and marks the message, one time only", async () => {
		const { task, message, undo, texts } = await setup()
		const replace = vi.spyOn(fs, "rename")
		await Promise.all([undo(), undo()])
		expect(replace).toHaveBeenCalledOnce()
		expect(await texts()).toEqual([])
		expect(JSON.parse(message.text!).memory.undone).toBe(true)
		expect(task.saveClineMessages).toHaveBeenCalledOnce()
		expect(task.updateClineMessage).toHaveBeenCalledExactlyOnceWith(message)
	})

	it("keeps the message when the undo fails", async () => {
		const { task, message, undo } = await setup()
		const before = message.text
		await changeMemory(storage, storage, "project", { remove: "one" })
		await expect(undo()).rejects.toThrow("There is no memory")
		expect(message.text).toBe(before)
		expect(task.saveClineMessages).not.toHaveBeenCalled()
	})
})
