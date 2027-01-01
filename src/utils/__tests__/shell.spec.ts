import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import * as vscode from "vscode"
import { existsSync } from "fs"
import { userInfo } from "os"
import { getKnownShell, getShell } from "../shell"
import { BaseTerminal } from "../../integrations/terminal/BaseTerminal"
import { Terminal } from "../../integrations/terminal/Terminal"

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(),
	},
}))

vi.mock("os", () => ({
	userInfo: vi.fn(() => ({ shell: null })),
}))

vi.mock("fs", () => ({
	existsSync: vi.fn(() => false),
}))

vi.mock("path", async () => {
	const actual = await vi.importActual("path")
	return {
		...actual,
		normalize: vi.fn((p: string) => p),
	}
})

// Captured before any test spies patch it, so a suite can restore real profile resolution.
const getProfileShellOriginal = Terminal.getProfileShell.bind(Terminal)

describe("Shell Detection Tests", () => {
	let originalPlatform: string
	let originalEnv: NodeJS.ProcessEnv
	let originalGetConfig: typeof vscode.workspace.getConfiguration

	type TerminalProfileSpec = { path?: string | string[]; source?: string }

	function stubGetConfiguration(handler: (section?: string) => unknown): void {
		Object.assign(vscode.workspace, { getConfiguration: handler })
	}

	function userInfoStub(shell: string): ReturnType<typeof userInfo> {
		return { username: "tester", uid: 1000, gid: 1000, homedir: "/home/tester", shell }
	}

	/**
	 * Stubs VS Code config using inspect() on the correct section names, matching
	 * how Terminal.getConfiguredDefaultProfileName and Terminal.getConfiguredProfiles
	 * read config (globalValue only — workspace excluded per APPLICATION scope).
	 */
	function mockVsCodeConfig(
		platformKey: string,
		defaultProfileName: string | null,
		profiles: Record<string, TerminalProfileSpec>,
	) {
		stubGetConfiguration((section) => {
			if (section === "terminal.integrated") {
				return {
					inspect: (key: string) => {
						expect(key).toBe(`defaultProfile.${platformKey}`)
						return {
							defaultValue: undefined,
							globalValue: defaultProfileName ?? undefined,
						}
					},
					get: () => undefined,
				}
			}
			if (section === "terminal.integrated.profiles") {
				return {
					inspect: (key: string) => {
						expect(key).toBe(platformKey)
						return {
							defaultValue: undefined,
							globalValue: profiles,
						}
					},
					get: () => undefined,
				}
			}
			return { get: () => undefined, inspect: () => undefined }
		})
	}

	beforeEach(() => {
		originalPlatform = process.platform
		originalEnv = { ...process.env }
		originalGetConfig = vscode.workspace.getConfiguration

		delete process.env.SHELL
		delete process.env.COMSPEC

		vi.mocked(userInfo).mockReturnValue(userInfoStub(""))
		// Default: PowerShell 7 is not installed, so the probe falls back to legacy.
		vi.mocked(existsSync).mockReturnValue(false)
		// Clear Zoo profile override and execa shell path between tests.
		Terminal.setTerminalProfile(undefined)
		BaseTerminal.setExecaShellPath(undefined)
		BaseTerminal.setShellIntegrationDisabled(false)
	})

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: originalPlatform })
		process.env = originalEnv
		vscode.workspace.getConfiguration = originalGetConfig
		Terminal.setTerminalProfile(undefined)
		BaseTerminal.setExecaShellPath(undefined)
		BaseTerminal.setShellIntegrationDisabled(false)
		vi.clearAllMocks()
	})

	// --------------------------------------------------------------------------
	// Windows Shell Detection
	// --------------------------------------------------------------------------
	describe("Windows Shell Detection", () => {
		beforeEach(() => {
			Object.defineProperty(process, "platform", { value: "win32" })
		})

		it("uses cmd for an explicit PowerShell 7 profile path", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd for a PowerShell array path", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "pwsh.exe"] },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("falls through to COMSPEC when profile has an empty array path", () => {
			mockVsCodeConfig("windows", "Custom", {
				Custom: { path: [] },
			})
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd if source is 'PowerShell' without a path", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { source: "PowerShell" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd if source is 'PowerShell' and PowerShell 7 is absent", () => {
			vi.mocked(existsSync).mockReturnValue(false)
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { source: "PowerShell" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd for a WSL source profile without a path", () => {
			mockVsCodeConfig("windows", "WSL", {
				WSL: { source: "WSL" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("falls through to COMSPEC when profile has no path and no source", () => {
			// A profile entry with no path and no recognised source is unresolvable;
			// getShell falls through to env/fallback rather than guessing cmd.exe.
			mockVsCodeConfig("windows", "CommandPrompt", {
				CommandPrompt: {},
			})
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("falls through to COMSPEC when configured profile is missing from profiles map", () => {
			mockVsCodeConfig("windows", "NonexistentProfile", {})
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd when no profile is configured, also if PowerShell 7 is installed", () => {
			mockVsCodeConfig("windows", null, {})
			vi.mocked(existsSync).mockReturnValue(true)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd when no profile is configured and PowerShell 7 is absent", () => {
			mockVsCodeConfig("windows", null, {})
			vi.mocked(existsSync).mockReturnValue(false)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("falls back to safe shell when the configured profile path is non-allowlisted", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Custom\\evil.exe")
			mockVsCodeConfig("windows", "Custom", {
				Custom: { path: "C:\\Custom\\evil.exe" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("uses cmd.exe when a Command Prompt profile is explicitly configured", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Windows\\System32\\cmd.exe")
			mockVsCodeConfig("windows", "Command Prompt", {
				"Command Prompt": { path: "C:\\Windows\\System32\\cmd.exe" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})
	})

	// --------------------------------------------------------------------------
	// macOS Shell Detection
	// --------------------------------------------------------------------------
	describe("macOS Shell Detection", () => {
		beforeEach(() => {
			Object.defineProperty(process, "platform", { value: "darwin" })
		})

		it("uses VS Code profile path if available", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "/usr/local/bin/fish")
			mockVsCodeConfig("osx", "MyCustomShell", {
				MyCustomShell: { path: "/usr/local/bin/fish" },
			})
			expect(getShell()).toBe("/usr/local/bin/fish")
		})

		it("should handle array path from VSCode terminal profile", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "/opt/homebrew/bin/zsh")
			mockVsCodeConfig("osx", "zsh", {
				zsh: { path: ["/opt/homebrew/bin/zsh", "/bin/zsh"] },
			})
			expect(getShell()).toBe("/opt/homebrew/bin/zsh")
		})

		it("falls back to userInfo().shell if no VS Code config is available", () => {
			mockVsCodeConfig("osx", null, {})
			vi.mocked(userInfo).mockReturnValue(userInfoStub("/opt/homebrew/bin/zsh"))
			expect(getShell()).toBe("/opt/homebrew/bin/zsh")
		})

		it("falls back to SHELL env var if no userInfo shell is found", () => {
			mockVsCodeConfig("osx", null, {})
			process.env.SHELL = "/usr/local/bin/zsh"
			expect(getShell()).toBe("/usr/local/bin/zsh")
		})

		it("falls back to /bin/zsh if no config, userInfo, or env variable is set", () => {
			mockVsCodeConfig("osx", null, {})
			expect(getShell()).toBe("/bin/zsh")
		})
	})

	// --------------------------------------------------------------------------
	// Linux Shell Detection
	// --------------------------------------------------------------------------
	describe("Linux Shell Detection", () => {
		beforeEach(() => {
			Object.defineProperty(process, "platform", { value: "linux" })
		})

		it("uses VS Code profile path if available", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "/usr/bin/fish")
			mockVsCodeConfig("linux", "CustomProfile", {
				CustomProfile: { path: "/usr/bin/fish" },
			})
			expect(getShell()).toBe("/usr/bin/fish")
		})

		it("should handle array path from VSCode terminal profile", () => {
			vi.mocked(existsSync).mockImplementation((p) => p === "/usr/local/bin/bash")
			mockVsCodeConfig("linux", "bash", {
				bash: { path: ["/usr/local/bin/bash", "/bin/bash"] },
			})
			expect(getShell()).toBe("/usr/local/bin/bash")
		})

		it("falls back to userInfo().shell if no VS Code config is available", () => {
			mockVsCodeConfig("linux", null, {})
			vi.mocked(userInfo).mockReturnValue(userInfoStub("/usr/bin/zsh"))
			expect(getShell()).toBe("/usr/bin/zsh")
		})

		it("falls back to SHELL env var if no userInfo shell is found", () => {
			mockVsCodeConfig("linux", null, {})
			process.env.SHELL = "/usr/bin/fish"
			expect(getShell()).toBe("/usr/bin/fish")
		})

		it("falls back to /bin/bash if nothing is set", () => {
			mockVsCodeConfig("linux", null, {})
			expect(getShell()).toBe("/bin/bash")
		})
	})

	// --------------------------------------------------------------------------
	// Unknown Platform & Error Handling
	// --------------------------------------------------------------------------
	describe("Unknown Platform / Error Handling", () => {
		it("falls back to /bin/bash for unknown platforms", () => {
			Object.defineProperty(process, "platform", { value: "sunos" })
			mockVsCodeConfig("linux", null, {})
			expect(getShell()).toBe("/bin/bash")
		})

		it("handles VS Code config errors gracefully, falling back to userInfo shell if present", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			stubGetConfiguration(() => {
				throw new Error("Configuration error")
			})
			vi.mocked(userInfo).mockReturnValue(userInfoStub("/bin/bash"))
			expect(getShell()).toBe("/bin/bash")
		})

		it("handles userInfo errors gracefully, falling back to environment variable if present", () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			mockVsCodeConfig("osx", null, {})
			vi.mocked(userInfo).mockImplementation(() => {
				throw new Error("userInfo error")
			})
			process.env.SHELL = "/bin/zsh"
			expect(getShell()).toBe("/bin/zsh")
		})

		it("falls back fully to default shell paths if everything fails", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			stubGetConfiguration(() => {
				throw new Error("Configuration error")
			})
			vi.mocked(userInfo).mockImplementation(() => {
				throw new Error("userInfo error")
			})
			delete process.env.SHELL
			expect(getShell()).toBe("/bin/bash")
		})

		it("handles inspect() returning undefined gracefully", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			stubGetConfiguration(() => ({
				inspect: () => undefined,
				get: () => undefined,
			}))
			expect(getShell()).toBe("/bin/bash")
		})
	})

	// --------------------------------------------------------------------------
	// Scope isolation — workspace values must not influence getShell()
	// --------------------------------------------------------------------------
	describe("Scope isolation (workspace values ignored)", () => {
		it("Windows: ignores a workspace-scoped default profile", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockReturnValue(false)
			// globalValue is undefined; only workspaceValue is set
			stubGetConfiguration((section) => {
				if (section === "terminal.integrated") {
					return {
						inspect: (_key: string) => ({
							defaultValue: undefined,
							globalValue: undefined,
							workspaceValue: "PowerShell",
						}),
						get: () => undefined,
					}
				}
				if (section === "terminal.integrated.profiles") {
					return {
						inspect: (_key: string) => ({
							defaultValue: undefined,
							globalValue: undefined,
							workspaceValue: { PowerShell: { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" } },
						}),
						get: () => undefined,
					}
				}
				return { get: () => undefined, inspect: () => undefined }
			})
			// No global profile → falls back to cmd
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("Linux: ignores a workspace-scoped default profile", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			stubGetConfiguration((section) => {
				if (section === "terminal.integrated") {
					return {
						inspect: (_key: string) => ({
							defaultValue: undefined,
							globalValue: undefined,
							workspaceValue: "CustomShell",
						}),
						get: () => undefined,
					}
				}
				if (section === "terminal.integrated.profiles") {
					return {
						inspect: (_key: string) => ({
							defaultValue: undefined,
							globalValue: undefined,
							workspaceValue: { CustomShell: { path: "/usr/bin/fish" } },
						}),
						get: () => undefined,
					}
				}
				return { get: () => undefined, inspect: () => undefined }
			})
			// No global profile → falls through to /bin/bash
			expect(getShell()).toBe("/bin/bash")
		})
	})

	// --------------------------------------------------------------------------
	// Non-string defaultProfileName Handling
	// --------------------------------------------------------------------------
	describe("Non-string defaultProfileName handling", () => {
		// Terminal.getConfiguredDefaultProfileName returns inspect().globalValue as-is.
		// If VS Code somehow stores a non-string, it will be undefined (inspect returns
		// typed as string | undefined), so getShell falls through to userInfo/env/fallback.

		it("Windows: handles undefined defaultProfileName (no profile set)", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			mockVsCodeConfig("windows", null, {})
			vi.mocked(existsSync).mockReturnValue(false)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("macOS: returns fallback when no profile is configured", () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			mockVsCodeConfig("osx", null, {})
			expect(getShell()).toBe("/bin/zsh")
		})

		it("Linux: returns fallback when no profile is configured", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			expect(getShell()).toBe("/bin/bash")
		})
	})

	// --------------------------------------------------------------------------
	// Shell Validation Tests
	// --------------------------------------------------------------------------
	describe("Shell Validation", () => {
		it("should never report PowerShell", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("should allow common Unix shells", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			vi.mocked(existsSync).mockImplementation((p) => p === "/usr/bin/fish")
			mockVsCodeConfig("linux", "CustomProfile", {
				CustomProfile: { path: "/usr/bin/fish" },
			})
			expect(getShell()).toBe("/usr/bin/fish")
		})

		it("should handle case-insensitive matching on Windows", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation((p) => p === "c:\\program files\\git\\bin\\bash.exe")
			mockVsCodeConfig("windows", "Git Bash", {
				"Git Bash": { path: "c:\\program files\\git\\bin\\bash.exe" },
			})
			expect(getShell()).toBe("c:\\program files\\git\\bin\\bash.exe")
		})

		it("should reject unknown shells and use fallback", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			vi.mocked(existsSync).mockImplementation((p) => p === "/usr/bin/malicious-shell")
			mockVsCodeConfig("linux", "CustomProfile", {
				CustomProfile: { path: "/usr/bin/malicious-shell" },
			})
			expect(getShell()).toBe("/bin/bash")
		})

		it("should resolve array shell paths and use first path", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\Program Files\\Git\\bin\\bash.exe")
			mockVsCodeConfig("windows", "Git Bash", {
				"Git Bash": { path: ["C:\\Program Files\\Git\\bin\\bash.exe", "bash"] },
			})
			expect(getShell()).toBe("C:\\Program Files\\Git\\bin\\bash.exe")
		})

		it("should reject non-allowed shell paths and fall back to safe defaults", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation((p) => p === "C:\\malicious\\shell.exe")
			mockVsCodeConfig("windows", "Malicious", {
				Malicious: { path: "C:\\malicious\\shell.exe" },
			})
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("should validate shells from VS Code config", () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			vi.mocked(existsSync).mockImplementation((p) => p === "/usr/local/bin/custom-shell")
			mockVsCodeConfig("osx", "MyCustomShell", {
				MyCustomShell: { path: "/usr/local/bin/custom-shell" },
			})
			expect(getShell()).toBe("/bin/zsh") // not in allowlist → macOS fallback
		})

		it("should validate shells from userInfo", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			vi.mocked(userInfo).mockReturnValue(userInfoStub("/usr/bin/evil-shell"))
			expect(getShell()).toBe("/bin/bash")
		})

		it("should validate shells from environment variables", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			vi.mocked(userInfo).mockReturnValue(userInfoStub(""))
			process.env.SHELL = "/opt/custom/shell"
			expect(getShell()).toBe("/bin/bash")
		})

		it("should use cmd for a WSL profile without a path", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			mockVsCodeConfig("windows", "WSL", {
				WSL: { source: "WSL" },
			})
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("should handle empty or null shell paths", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			vi.mocked(userInfo).mockReturnValue(userInfoStub(""))
			delete process.env.SHELL
			expect(getShell()).toBe("/bin/bash")
		})
	})

	// --------------------------------------------------------------------------
	// Zoo profile override (Terminal.getProfileShell) takes precedence
	// --------------------------------------------------------------------------
	describe("Zoo profile override", () => {
		it("uses Zoo profile shell over VS Code default profile", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			// VS Code default profile is PowerShell
			vi.mocked(existsSync).mockReturnValue(true)
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
			})
			// Zoo profile override points to Git Bash
			Terminal.setTerminalProfile("Git Bash")
			vi.spyOn(Terminal, "getProfileShell").mockReturnValue({
				shellPath: "C:\\Program Files\\Git\\bin\\bash.exe",
			})
			expect(getShell()).toBe("C:\\Program Files\\Git\\bin\\bash.exe")
		})

		it("falls through to VS Code default when Zoo profile has no resolvable shell", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation((p) => String(p) === "C:\\Program Files\\Git\\bin\\bash.exe")
			mockVsCodeConfig("windows", "Git Bash", {
				"Git Bash": { path: "C:\\Program Files\\Git\\bin\\bash.exe" },
			})
			Terminal.setTerminalProfile("Unresolvable")
			// The fallback to the default profile is inside getProfileShell().
			vi.spyOn(Terminal, "getProfileShell").mockImplementation(getProfileShellOriginal)
			expect(getShell()).toBe("C:\\Program Files\\Git\\bin\\bash.exe")
		})
	})

	// --------------------------------------------------------------------------
	// Explicit execa shell path takes highest precedence
	// --------------------------------------------------------------------------
	describe("Execa shell path override", () => {
		it("uses explicit execa shell path over VS Code config", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockReturnValue(true)
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
			})
			BaseTerminal.setExecaShellPath("C:\\Program Files\\Git\\bin\\bash.exe")
			expect(getShell()).toBe("C:\\Program Files\\Git\\bin\\bash.exe")
		})

		it("uses explicit execa shell path over Zoo profile override", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			Terminal.setTerminalProfile("fish")
			vi.spyOn(Terminal, "getProfileShell").mockReturnValue({
				shellPath: "/usr/bin/fish",
			})
			BaseTerminal.setExecaShellPath("/bin/zsh")
			expect(getShell()).toBe("/bin/zsh")
		})

		it("falls through to VS Code config when execa shell path is not set", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			vi.mocked(existsSync).mockImplementation((p) => String(p) === "/usr/bin/fish")
			mockVsCodeConfig("linux", "fish", {
				fish: { path: "/usr/bin/fish" },
			})
			expect(getShell()).toBe("/usr/bin/fish")
		})

		it("rejects non-allowlisted execa shell path and uses fallback", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			BaseTerminal.setExecaShellPath("/opt/evil/shell")
			expect(getShell()).toBe("/bin/bash")
		})
	})

	describe("Inline Terminal (execa default shell) — issue #1568", () => {
		beforeEach(() => {
			// Earlier suites leak a getProfileShell spy (their afterEach does not
			// restore spies); force the unpatched implementation in this block.
			vi.spyOn(Terminal, "getProfileShell").mockImplementation(getProfileShellOriginal)
		})

		it("win32: reports COMSPEC cmd.exe, not the VS Code PowerShell profile", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation(
				(p) => String(p) === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
			)
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
			})
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("win32: without COMSPEC reports the safe cmd.exe default", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockReturnValue(false)
			mockVsCodeConfig("windows", null, {})
			// If the COMSPEC fallback ever resolved falsy, resolution would leak
			// into the userInfo step; the /bin/zsh stub makes that observable.
			vi.mocked(userInfo).mockReturnValue({
				uid: 1000,
				gid: 1000,
				username: "tester",
				homedir: "C:\\Users\\tester",
				shell: "/bin/zsh",
			})
			delete process.env.COMSPEC
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("win32: explicit execa shell path wins over the inline default", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			mockVsCodeConfig("windows", null, {})
			BaseTerminal.setExecaShellPath("C:\\Program Files\\Git\\bin\\bash.exe")
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("C:\\Program Files\\Git\\bin\\bash.exe")
		})

		it("win32: non-allowlisted COMSPEC is gated to the safe cmd.exe default", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockReturnValue(false)
			mockVsCodeConfig("windows", null, {})
			process.env.COMSPEC = "C:\\Custom\\cmd.exe"
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("win32: lowercase COMSPEC passes the case-insensitive allowlist verbatim", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockReturnValue(false)
			mockVsCodeConfig("windows", null, {})
			process.env.COMSPEC = "c:\\windows\\system32\\cmd.exe"
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("c:\\windows\\system32\\cmd.exe")
		})

		it("win32: Zoo profile override is ignored when inline is on", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation((p) => String(p) === "C:\\Program Files\\Git\\bin\\bash.exe")
			mockVsCodeConfig("windows", null, {
				"Git Bash": { path: "C:\\Program Files\\Git\\bin\\bash.exe" },
			})
			Terminal.setTerminalProfile("Git Bash")
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})

		it("darwin: reports /bin/sh even when userInfo().shell is /bin/zsh", () => {
			Object.defineProperty(process, "platform", { value: "darwin" })
			mockVsCodeConfig("osx", null, {})
			vi.mocked(userInfo).mockReturnValue({
				uid: 1000,
				gid: 1000,
				username: "tester",
				homedir: "/home/tester",
				shell: "/bin/zsh",
			})
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("/bin/sh")
		})

		it("linux: reports /bin/sh even when SHELL env is /usr/bin/fish", () => {
			Object.defineProperty(process, "platform", { value: "linux" })
			mockVsCodeConfig("linux", null, {})
			process.env.SHELL = "/usr/bin/fish"
			BaseTerminal.setShellIntegrationDisabled(true)
			expect(getShell()).toBe("/bin/sh")
		})

		it("win32: inline off reports cmd for a PowerShell profile", () => {
			Object.defineProperty(process, "platform", { value: "win32" })
			vi.mocked(existsSync).mockImplementation(
				(p) => String(p) === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
			)
			mockVsCodeConfig("windows", "PowerShell", {
				PowerShell: { path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
			})
			BaseTerminal.setShellIntegrationDisabled(false)
			expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})
	})

	// --------------------------------------------------------------------------
	// Unseeded static default
	// --------------------------------------------------------------------------
	describe("Unseeded inline-terminal default", () => {
		// A reset module registry reproduces the headless host state: no
		// resolveWebviewView or updateSettings ever seeds the static, so the
		// declaration defaults are exactly what a fresh process starts with.
		it("fresh module exposes inline-terminal default matching the execution default", async () => {
			vi.resetModules()
			const { BaseTerminal: FreshBaseTerminal } = await import("../../integrations/terminal/BaseTerminal")
			expect(FreshBaseTerminal.getShellIntegrationDisabled()).toBe(true)
		})

		it("unseeded static reports the execa shell, not the VS Code profile", async () => {
			vi.resetModules()
			Object.defineProperty(process, "platform", { value: "win32" })
			process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe"
			const psPath = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
			// A freshly imported shell.ts resolves its own imports from the reset
			// registry, so the stubs below must target that generation. The profile
			// must actually resolve (existsSync true): a non-inline regression would
			// then report the profile path instead of COMSPEC and fail this test,
			// whereas a failed profile resolution would mask it via the COMSPEC env.
			const freshFs = await import("fs")
			vi.mocked(freshFs.existsSync).mockImplementation((p) => String(p) === psPath)
			// Object.assign avoids a type assertion: the fresh mock's getConfiguration
			// carries the generic inspect<T> signature, which a plain literal stub
			// cannot satisfy without widening.
			const freshVscode = await import("vscode")
			Object.assign(freshVscode.workspace, {
				getConfiguration: (section?: string) => ({
					get: () => undefined,
					has: () => false,
					inspect: (key: string) => {
						if (section === "terminal.integrated" && key === "defaultProfile.windows") {
							return { key, globalValue: "PowerShell" }
						}
						if (section === "terminal.integrated.profiles" && key === "windows") {
							return { key, globalValue: { PowerShell: { path: psPath } } }
						}
						return undefined
					},
					update: async () => {},
				}),
			})
			const { getShell: freshGetShell } = await import("../shell")
			expect(freshGetShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		})
	})
})

describe("getKnownShell", () => {
	const originalPlatform = process.platform
	const configure = (profile: unknown) => {
		Object.defineProperty(process, "platform", { value: "win32", configurable: true })
		vi.spyOn(BaseTerminal, "getExecaShellPath").mockReturnValue(undefined)
		vi.spyOn(BaseTerminal, "getShellIntegrationDisabled").mockReturnValue(false)
		vi.spyOn(Terminal, "getProfileShell").mockReturnValue(undefined)
		vi.spyOn(Terminal, "getConfiguredDefaultProfileName").mockReturnValue("Git Bash")
		vi.spyOn(Terminal, "getConfiguredProfiles").mockReturnValue({ "Git Bash": profile } as never)
	}
	afterEach(() => {
		vi.restoreAllMocks()
		Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true })
	})

	it("reports cmd for a Git Bash profile that it cannot resolve, because cmd runs the commands", () => {
		vi.mocked(existsSync).mockReturnValue(false)
		configure({ source: "Git Bash" })
		expect(getShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		expect(getKnownShell()).toBe("C:\\Windows\\System32\\cmd.exe")
	})

	it("does not report the replacement for a shell that is not allowed", () => {
		vi.mocked(existsSync).mockReturnValue(true)
		configure({ path: "D:\\Tools\\Git\\bin\\bash.exe" })
		vi.mocked(Terminal.getProfileShell).mockImplementation(getProfileShellOriginal)
		expect(getKnownShell()).toBeUndefined()
	})

	const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe"
	const otherBash = "C:\\msys64\\usr\\bin\\bash.exe"

	it("reports the path that execa uses for the inline terminal", () => {
		configure({ path: "C:\\Windows\\System32\\cmd.exe" })
		vi.spyOn(BaseTerminal, "getShellIntegrationDisabled").mockReturnValue(true)
		vi.spyOn(BaseTerminal, "getExecaShellPath").mockReturnValue(gitBash)
		expect(getKnownShell()).toBe(gitBash)
	})

	it.each([
		["the same shell", gitBash, gitBash],
		["another shell", otherBash, undefined],
	])("checks the retry shell of execa: %s", (_name, execaShellPath, expected) => {
		vi.mocked(existsSync).mockReturnValue(true)
		configure({ path: gitBash })
		vi.mocked(Terminal.getProfileShell).mockReturnValue({ shellPath: gitBash })
		vi.spyOn(BaseTerminal, "getExecaShellPath").mockReturnValue(execaShellPath)
		expect(getShell()).toBe(gitBash)
		expect(getKnownShell()).toBe(expected)
	})

	it("reports cmd for the inline terminal", () => {
		configure({ source: "Git Bash" })
		vi.spyOn(BaseTerminal, "getShellIntegrationDisabled").mockReturnValue(true)
		vi.stubEnv("COMSPEC", "C:\\Windows\\System32\\cmd.exe")
		expect(getKnownShell()).toBe("C:\\Windows\\System32\\cmd.exe")
		vi.unstubAllEnvs()
	})
})
