// npx vitest run integrations/terminal/__tests__/sameShell.spec.ts

import * as vscode from "vscode"

vi.mock("execa", () => ({
	execa: vi.fn(() => () => ({ iterable: () => (async function* () {})() })),
	ExecaError: class extends Error {},
}))

// Only the Git Bash on D: exists, in any spelling.
vi.mock("fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("fs")>()),
	existsSync: vi.fn((file: string) => file.replace(/[\\/]+/g, "/") === "D:/Git/bin/bash.exe"),
}))

// These tests also run on Linux. path.normalize must follow the Windows rules there.
vi.mock("path", async (importOriginal) => {
	const actual = await importOriginal<typeof import("path")>()
	const windowsPath = { ...actual, normalize: actual.win32.normalize }
	return { ...windowsPath, default: windowsPath }
})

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

	const stubSettings = (scope: "globalValue" | "workspaceValue", profilePath = gitBash) => {
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((section?: string) => {
			const config = {
				get: (_key: string, defaultValue?: unknown) => defaultValue,
				inspect: () => ({
					[scope]: section === "terminal.integrated" ? "Git Bash" : { "Git Bash": { path: profilePath } },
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

	it("accepts a profile path with forward slashes", async () => {
		const forward = "D:/Git/bin/bash.exe"
		stubSettings("globalValue", forward)
		const shells = await startedShells()

		expect(shells.terminal).toBe(forward)
		expect(shells.retry).toBe(forward)
		expect(shells.prompt).toContain(`Default Shell: ${forward}`)
	})

	it("accepts an execa path with forward slashes", async () => {
		const forward = "D:/Git/bin/bash.exe"
		// Without the integrated terminal, execa is the terminal that runs the commands.
		BaseTerminal.setShellIntegrationDisabled(true)
		BaseTerminal.setExecaShellPath(forward)
		stubSettings("workspaceValue")
		const terminal = { getCurrentWorkingDirectory: () => "/workspace", setActiveStream: vi.fn() }
		await new ExecaTerminalProcess(terminal as unknown as RooTerminal).run("echo test")

		expect((vi.mocked(execa).mock.calls[0][0] as unknown as { shell: string }).shell).toBe(forward)
		const prompt = getSystemInfoSection("/workspace", { tools: new Set(["execute_command"]) } as never)
		expect(prompt).toContain(`Default Shell: ${forward}`)
		expect(getKnownShell()).toBe(forward)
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
