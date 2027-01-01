import fs from "fs/promises"
import os from "os"
import path from "path"
import * as vscode from "vscode"
import type { ToolUse } from "../../../shared/tools"
import { RooProtectedController } from "../../protect/RooProtectedController"
import type { Task } from "../../task/Task"
import { createDocumentTool } from "../CreateDocumentTool"

describe("createDocumentTool", () => {
	let directory: string
	let cwd: string
	beforeEach(async () => {
		directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-document-")))
		cwd = path.join(directory, "project")
		await fs.mkdir(cwd)
		vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([
			{ uri: { fsPath: cwd } as vscode.Uri, name: "project", index: 0 },
		])
	})
	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(directory, { recursive: true, force: true })
	})

	const run = async (file: string, content = "# Plan\n\n|A|\n|-|\n|1|", approved = true) => {
		const task = {
			cwd,
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing"),
			say: vi.fn(),
			rooIgnoreController: { validateAccess: (name: string) => !name.startsWith("secret") },
			rooProtectedController: new RooProtectedController(cwd),
			fileContextTracker: { trackFileContext: vi.fn() },
			didEditFile: false,
		}
		const askApproval = vi.fn().mockResolvedValue(approved)
		const pushToolResult = vi.fn()
		const handleError = vi.fn()
		const args = { path: file, content }
		const block: ToolUse<"create_document"> = {
			type: "tool_use",
			name: "create_document",
			params: args,
			nativeArgs: args,
			partial: false,
		}
		await createDocumentTool.handle(task as unknown as Task, block, {
			askApproval,
			pushToolResult,
			handleError,
			toolCallId: "call",
		})
		expect(handleError).not.toHaveBeenCalled()
		return {
			task,
			result: String(pushToolResult.mock.calls[0]?.[0] ?? ""),
			card: askApproval.mock.calls[0] && JSON.parse(askApproval.mock.calls[0][1]),
			forced: askApproval.mock.calls[0]?.[3],
			exists: await fs.readFile(path.resolve(cwd, file)).catch(() => undefined),
		}
	}

	it.each(["docs/a.docx", "a.pptx", "A.XLSX"])("creates %s after the approval", async (file) => {
		const { task, result, card, exists } = await run(file)
		expect(card).toMatchObject({ tool: "createDocument", replacesFile: false, isOutsideWorkspace: false })
		expect(exists?.subarray(0, 2).toString()).toBe("PK")
		expect(result).toContain(`Created ${file}`)
		expect(task.didEditFile).toBe(true)
		expect(task.fileContextTracker.trackFileContext).toHaveBeenCalledWith(file, "roo_edited")
	})

	it("writes nothing when the user rejects the document", async () => {
		await fs.writeFile(path.join(cwd, "a.docx"), "old")
		const { card, exists, task } = await run("a.docx", undefined, false)
		expect(card.replacesFile).toBe(true)
		expect(exists?.toString()).toBe("old")
		expect(task.didEditFile).toBe(false)
	})

	it("marks files outside the workspace and protected files", async () => {
		expect((await run("../a.docx", undefined, false)).card.isOutsideWorkspace).toBe(true)
		const guarded = await run(".roo/a.docx", undefined, false)
		expect(guarded.card.isProtected).toBe(true)
		expect(guarded.forced).toBe(true)
		await fs.symlink(cwd, path.join(cwd, "root"), "junction")
		expect((await run("root/.roo/a.docx", undefined, false)).card.isProtected).toBe(true)
		// A junction is a link that Windows permits without special rights.
		await fs.mkdir(path.join(cwd, ".roo"))
		await fs.mkdir(path.join(directory, "other"))
		await fs.symlink(path.join(cwd, ".roo"), path.join(cwd, "inner"), "junction")
		await fs.symlink(path.join(directory, "other"), path.join(cwd, "outer"), "junction")
		expect((await run("inner/a.docx", undefined, false)).card.isProtected).toBe(true)
		expect((await run("outer/a.docx", undefined, false)).card.isOutsideWorkspace).toBe(true)
	})

	it.each([
		["a.txt", "text", "must end in"],
		["a.xlsx", "only text", "at least one Markdown table"],
		["secret.docx", "text", "secret.docx"],
		["a.docx", "", "missing"],
	])("does not ask for approval of %s with %j", async (file, content, message) => {
		const { result, card, exists } = await run(file, content)
		expect(result).toContain(message)
		expect(card).toBeUndefined()
		expect(exists).toBeUndefined()
	})

	it("explains that the file is open in another program", async () => {
		vi.spyOn(fs, "writeFile").mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }))
		const { result, task } = await run("a.docx")
		expect(result).toContain("open in another program")
		expect(task.didEditFile).toBe(false)
	})
})
