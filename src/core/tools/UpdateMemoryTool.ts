import { z } from "zod"
import type { ClineSayTool } from "@roo-code/types"
import type { ToolUse } from "../../shared/tools"
import { isMemoryEnabled } from "../memory/prompt"
import { changeMemory, memoryId, readMemories, undoMemory, type MemoryScope } from "../memory/store"
import { formatResponse } from "../prompts/responses"
import { optional, readInput } from "../subagents/input"
import type { Task } from "../task/Task"
import { BaseTool, type ToolCallbacks } from "./BaseTool"

const memoryInput = z.object({
	text: optional(z.string()),
	// Some models copy the brackets too.
	id: optional(z.string().transform((id) => id.replace(/[[\]\s]/g, ""))),
	scope: optional(z.enum(["project", "general"])),
})

export class UpdateMemoryTool extends BaseTool<"update_memory"> {
	readonly name = "update_memory" as const

	async execute(params: unknown, task: Task, { pushToolResult }: ToolCallbacks): Promise<void> {
		try {
			const state = await task.providerRef.deref()?.getState()
			if (!isMemoryEnabled(state?.experiments)) throw new Error("The user turned off memory in the settings.")
			const { text, id, scope } = readInput(memoryInput, params)
			if (!text && !id) throw new Error("Give text to save a memory, or the id of a memory to forget it.")
			const storage = task.globalStoragePath
			let target: MemoryScope = scope ?? "project"
			if (id) {
				// The ID is enough to find the memory, so a wrong scope does no harm.
				const other: MemoryScope = target === "project" ? "general" : "project"
				const has = async (place: MemoryScope) =>
					(await readMemories(storage, task.cwd, place)).some((memory) => memory.id === id)
				if (!(await has(target)) && (await has(other))) target = other
			}
			const change = await changeMemory(storage, task.cwd, target, {
				add: text ?? undefined,
				remove: id ?? undefined,
			})
			if (change) {
				try {
					await task.say(
						"tool",
						JSON.stringify({ tool: "updateMemory", memory: change } satisfies ClineSayTool),
						undefined,
						false,
						undefined,
						undefined,
						{ isNonInteractive: true },
					)
				} catch (error) {
					// The user must see each change. Without the line in the chat, there must be no change.
					await undoMemory(storage, task.cwd, change)
					throw error
				}
			}
			task.consecutiveMistakeCount = 0
			const place = target === "project" ? "for this project" : "for all projects"
			pushToolResult(
				formatResponse.toolResult(
					change?.added !== undefined
						? `Saved ${place} with the ID ${memoryId(change.added)}.`
						: change
							? `Deleted the memory ${place}.`
							: `This memory already exists ${place}. Nothing changed.`,
				),
			)
		} catch (error) {
			task.consecutiveMistakeCount++
			task.recordToolError("update_memory")
			task.didToolFailInCurrentTurn = true
			pushToolResult(
				formatResponse.toolError(error instanceof Error ? error.message : "The memory did not change."),
			)
		}
	}

	override async handlePartial(_task: Task, _block: ToolUse<"update_memory">): Promise<void> {
		return
	}
}

export const updateMemoryTool = new UpdateMemoryTool()
