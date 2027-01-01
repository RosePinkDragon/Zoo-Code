import fs from "fs/promises"
import path from "path"
import type { ClineSayTool, CreateDocumentParams } from "@roo-code/types"
import type { ToolUse } from "../../shared/tools"
import { fileExistsAtPath } from "../../utils/fs"
import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace, isRealPathOutsideWorkspace } from "../../utils/pathUtils"
import { formatResponse } from "../prompts/responses"
import type { Task } from "../task/Task"
import { BaseTool, type ToolCallbacks } from "./BaseTool"

/** The libraries are large, so load them only when a document needs them. */
const WRITERS: Record<string, (content: string) => Promise<Buffer>> = {
	".docx": async (content) => (await import("../../integrations/documents/docx")).createDocx(content),
	".pptx": async (content) => (await import("../../integrations/documents/pptx")).createPptx(content),
	".xlsx": async (content) => (await import("../../integrations/documents/xlsx")).createXlsx(content),
}

/** Follows the links in the part of the path that exists, and keeps the rest. */
async function realPath(name: string): Promise<string> {
	try {
		return await fs.realpath(name)
	} catch {
		const parent = path.dirname(name)
		return parent === name ? name : path.join(await realPath(parent), path.basename(name))
	}
}

/** A link can lead to a protected folder, so this also checks the real path. */
async function isWriteProtected(task: Task, fullPath: string) {
	const linked = path.relative(await realPath(task.cwd), await realPath(fullPath))
	return [path.relative(task.cwd, fullPath), linked].some(
		(name) => name && task.rooProtectedController?.isWriteProtected(name),
	)
}

export class CreateDocumentTool extends BaseTool<"create_document"> {
	readonly name = "create_document" as const

	async execute(params: CreateDocumentParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { path: relPath, content } = params
		const { handleError, pushToolResult, askApproval } = callbacks
		const fail = (message: string) => {
			task.consecutiveMistakeCount++
			task.recordToolError("create_document")
			task.didToolFailInCurrentTurn = true
			pushToolResult(formatResponse.toolError(message))
		}

		for (const name of ["path", "content"] as const) {
			if (params[name]) continue
			task.consecutiveMistakeCount++
			task.recordToolError("create_document")
			pushToolResult(await task.sayAndCreateMissingParamError("create_document", name))
			return
		}
		const write = WRITERS[path.extname(relPath).toLowerCase()]
		if (!write) return fail("The path must end in .docx, .pptx or .xlsx.")
		if (!task.rooIgnoreController?.validateAccess(relPath)) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))
			return
		}

		try {
			let file: Buffer
			try {
				// Create the file before the approval, so that the user does not approve a file that cannot exist.
				file = await write(content)
			} catch (error) {
				return fail(error instanceof Error ? error.message : "The document could not be created.")
			}
			task.consecutiveMistakeCount = 0

			const fullPath = path.resolve(task.cwd, relPath)
			const isProtected = await isWriteProtected(task, fullPath)
			const readablePath = getReadablePath(task.cwd, relPath)
			const message = JSON.stringify({
				tool: "createDocument",
				path: readablePath,
				content,
				isOutsideWorkspace: isPathOutsideWorkspace(fullPath) || (await isRealPathOutsideWorkspace(fullPath)),
				isProtected,
				replacesFile: await fileExistsAtPath(fullPath),
			} satisfies ClineSayTool)
			if (!(await askApproval("tool", message, undefined, isProtected))) return

			await fs.mkdir(path.dirname(fullPath), { recursive: true })
			try {
				await fs.writeFile(fullPath, file)
			} catch (error) {
				// Office locks an open file on Windows.
				const code = error instanceof Error && "code" in error ? error.code : undefined
				if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") throw error
				return fail(
					`${readablePath} cannot be changed. It can be open in another program. ` +
						"Ask the user to close it, or use another file name.",
				)
			}
			await task.fileContextTracker.trackFileContext(relPath, "roo_edited")
			task.didEditFile = true
			pushToolResult(
				formatResponse.toolResult(
					`Created ${readablePath}. To change it, call create_document again with the full new content.`,
				),
			)
		} catch (error) {
			await handleError("creating document", error instanceof Error ? error : new Error(String(error)))
		}
	}

	override async handlePartial(_task: Task, _block: ToolUse<"create_document">): Promise<void> {
		return
	}
}

export const createDocumentTool = new CreateDocumentTool()
