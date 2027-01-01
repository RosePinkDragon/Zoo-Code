// npx vitest run integrations/terminal/__tests__/sameShell.spec.ts

import * as vscode from "vscode"

vi.mock("execa", () => ({
	execa: vi.fn(() => () => ({ iterable: () => (async function* () {})() })),
	ExecaError: class extends Error {},
}))

// Only the Git Bash on D: exists.
vi.mock("fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("fs")>()),
	existsSync: vi.fn((file: string) => file === "D:\\Git\\bin\\bash.exe"),
}))

import { execa } from "execa"

import { getSystemInfoSection } from "../../../core/prompts/sections/system-info"
import { getKnownShell } from "../../../utils/shell"
import { BaseTerminal } from "../BaseTerminal"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import { Terminal } from "../Terminal"
import type { RooTerminal } from "../types"

describe("A Git Bash outside the usual folders on Windows", () => {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!
	const gitBash = "D:\\Git\\bin\\bash.exe"

	const stubSettings = (scope: "globalValue" | "workspaceValue") => {
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section?: string) => {
			const config = {
				get: (_key: string, defaultValue?: unknown) => defaultValue,
				inspect: () => ({
					[scope]: section === "terminal.integrated" ? "Git Bash" : { "Git Bash": { path: gitBash } },
				}),
			}
			return config as unknown as vscode.WorkspaceConfiguration
		})
	}

	beforeEach(() => {
		Object.defineProperty(process, "platform", { value: "win32" })
		BaseTerminal.setShellIntegrationDisabled(false)
		BaseTerminal.setExecaShellPath("C:\\Windows\\System32\\cmd.exe")
	})

	afterEach(() => {
		Object.defineProperty(process, "platform", descriptor)
		BaseTerminal.setShellIntegrationDisabled(true)
		BaseTerminal.setExecaShellPath(undefined)
		vi.restoreAllMocks()
		vi.mocked(execa).mockClear()
	})

	const startedShells = async () => {
		const createTerminal = vi.spyOn(vscode.window, "createTerminal")
		new Terminal(1, undefined, "/workspace")
		// The retry without shell integration.
		const terminal = { getCurrentWorkingDirectory: () => "/workspace", setActiveStream: vi.fn() }
		const retry = new ExecaTerminalProcess(terminal as unknown as RooTerminal)
		await retry.run("echo test")

		return {
			terminal: (createTerminal.mock.calls[0][0] as vscode.TerminalOptions).shellPath,
			retry: (vi.mocked(execa).mock.calls[0][0] as unknown as { shell: string }).shell,
			prompt: getSystemInfoSection("/workspace", { tools: new Set(["execute_command"]) } as never),
		}
	}

	it("uses the user's profile in the terminal, the prompt and the retry", async () => {
		stubSettings("globalValue")
		const shells = await startedShells()

		expect(shells.terminal).toBe(gitBash)
		expect(shells.retry).toBe(gitBash)
		expect(shells.prompt).toContain(`Default Shell: ${gitBash}`)
		expect(getKnownShell()).toBe(gitBash)
	})

	it("does not let a workspace setting choose the program", async () => {
		BaseTerminal.setExecaShellPath(undefined)
		stubSettings("workspaceValue")
		const shells = await startedShells()

		const cmd = "C:\\Windows\\System32\\cmd.exe"
		expect(shells.terminal?.toLowerCase()).toBe(cmd.toLowerCase())
		expect(shells.retry).toBe(cmd)
		expect(shells.prompt).toContain(`Default Shell: ${cmd}`)
	})
})
