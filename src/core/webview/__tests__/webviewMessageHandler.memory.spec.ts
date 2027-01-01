import * as vscode from "vscode"
import { ensureMemoryFile } from "../../memory/store"
import type { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

vi.mock("../../../api/providers/fetchers/modelCache")

vi.mock("vscode", () => ({
	window: { showErrorMessage: vi.fn(), showTextDocument: vi.fn() },
	workspace: { workspaceFolders: [] },
	Uri: { file: (fsPath: string) => ({ fsPath }) },
}))

vi.mock("../../../i18n", () => ({ t: (key: string) => key }))

vi.mock("../../memory/store", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../memory/store")>()),
	ensureMemoryFile: vi.fn(async (_storage: string, _cwd: string, scope: string) => `/memory/${scope}.md`),
}))

describe("webviewMessageHandler - memory", () => {
	const undoMemoryChange = vi.fn()
	const provider = {
		cwd: "/workspace",
		context: { globalStorageUri: { fsPath: "/storage" } },
		getCurrentTask: () => ({ cwd: "/project", undoMemoryChange }),
	} as unknown as ClineProvider

	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "error").mockImplementation(() => {})
	})

	it("reverses the change of a message", async () => {
		await webviewMessageHandler(provider, { type: "undoMemory", messageTs: 42 })
		expect(undoMemoryChange).toHaveBeenCalledExactlyOnceWith(42)
		expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
	})

	it("shows an error when the undo fails", async () => {
		undoMemoryChange.mockRejectedValueOnce(new Error("no memory"))
		await webviewMessageHandler(provider, { type: "undoMemory", messageTs: 42 })
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("common:errors.memory_undo")
	})

	it.each(["project", "general"])("opens the %s memory file", async (scope) => {
		await webviewMessageHandler(provider, { type: "openMemoryFile", text: scope })
		expect(ensureMemoryFile).toHaveBeenCalledWith("/storage", "/project", scope)
		expect(vscode.window.showTextDocument).toHaveBeenCalledWith({ fsPath: `/memory/${scope}.md` })
	})
})
