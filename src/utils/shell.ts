import { userInfo } from "os"
import * as path from "path"

import { BaseTerminal } from "../integrations/terminal/BaseTerminal"
import { Terminal } from "../integrations/terminal/Terminal"

// Security: Allowlist of approved shell executables to prevent arbitrary command execution
const SHELL_ALLOWLIST = new Set<string>([
	// PowerShell is not in this list on purpose. This fork never starts it.

	// Windows Command Prompt
	"C:\\Windows\\System32\\cmd.exe",

	// Windows WSL
	"C:\\Windows\\System32\\wsl.exe",

	// Git Bash on Windows
	"C:\\Program Files\\Git\\bin\\bash.exe",
	"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
	"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
	"C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe",

	// MSYS2/MinGW/Cygwin on Windows
	"C:\\msys64\\usr\\bin\\bash.exe",
	"C:\\msys32\\usr\\bin\\bash.exe",
	"C:\\MinGW\\msys\\1.0\\bin\\bash.exe",
	"C:\\cygwin64\\bin\\bash.exe",
	"C:\\cygwin\\bin\\bash.exe",

	// Unix/Linux/macOS - Bourne-compatible shells
	"/bin/sh",
	"/usr/bin/sh",
	"/bin/bash",
	"/usr/bin/bash",
	"/usr/local/bin/bash",
	"/opt/homebrew/bin/bash",
	"/opt/local/bin/bash",

	// Z Shell
	"/bin/zsh",
	"/usr/bin/zsh",
	"/usr/local/bin/zsh",
	"/opt/homebrew/bin/zsh",
	"/opt/local/bin/zsh",

	// Dash
	"/bin/dash",
	"/usr/bin/dash",

	// Ash
	"/bin/ash",
	"/usr/bin/ash",

	// C Shells
	"/bin/csh",
	"/usr/bin/csh",
	"/bin/tcsh",
	"/usr/bin/tcsh",
	"/usr/local/bin/tcsh",

	// Korn Shells
	"/bin/ksh",
	"/usr/bin/ksh",
	"/bin/ksh93",
	"/usr/bin/ksh93",
	"/bin/mksh",
	"/usr/bin/mksh",
	"/bin/pdksh",
	"/usr/bin/pdksh",

	// Fish Shell
	"/usr/bin/fish",
	"/usr/local/bin/fish",
	"/opt/homebrew/bin/fish",
	"/opt/local/bin/fish",

	// Modern shells
	"/usr/bin/elvish",
	"/usr/local/bin/elvish",
	"/usr/bin/xonsh",
	"/usr/local/bin/xonsh",
	"/usr/bin/nu",
	"/usr/local/bin/nu",
	"/usr/bin/nushell",
	"/usr/local/bin/nushell",
	"/usr/bin/ion",
	"/usr/local/bin/ion",

	// BusyBox
	"/bin/busybox",
	"/usr/bin/busybox",
])

const SHELL_PATHS = {
	// Windows paths
	CMD: "C:\\Windows\\System32\\cmd.exe",
	// Unix paths
	MAC_DEFAULT: "/bin/zsh",
	LINUX_DEFAULT: "/bin/bash",
	CSH: "/bin/csh",
	BASH: "/bin/bash",
	KSH: "/bin/ksh",
	SH: "/bin/sh",
	ZSH: "/bin/zsh",
	DASH: "/bin/dash",
	TCSH: "/bin/tcsh",
	FALLBACK: "/bin/sh",
} as const

// -----------------------------------------------------
// 1) VS Code Terminal Configuration Helper
// -----------------------------------------------------

/**
 * Resolves the shell that VS Code's integrated terminal will use, matching the
 * priority order from Terminal constructor: Zoo profile override first, then
 * VS Code's configured default profile (trusted scopes only — workspace scope
 * excluded per APPLICATION scope restriction).
 *
 * Returns null when no profile is configured or the profile has no resolvable path.
 */
function getShellFromVSCode(): string | null {
	try {
		// Zoo profile override takes precedence — this is the same path
		// Terminal constructor uses to set shellPath on createTerminal().
		const profileShell = Terminal.getProfileShell()
		if (profileShell?.shellPath) {
			return profileShell.shellPath
		}

		const profileName = Terminal.getConfiguredDefaultProfileName()

		if (!profileName) {
			return null
		}

		const profiles = Terminal.getConfiguredProfiles()
		const profile = profiles[profileName] as { path?: unknown; source?: unknown } | null | undefined

		if (!profile) {
			return null
		}

		const resolved = Terminal.resolveProfilePath(profile.path)
		if (resolved) {
			return resolved
		}

		return null
	} catch {
		return null
	}
}

// -----------------------------------------------------
// 3) General Fallback Helpers
// -----------------------------------------------------

/**
 * Tries to get a user’s shell from os.userInfo() (works on Unix if the
 * underlying system call is supported). Returns null on error or if not found.
 */
function getShellFromUserInfo(): string | null {
	try {
		const { shell } = userInfo()
		return shell || null
	} catch {
		return null
	}
}

/** Returns the environment-based shell variable, or null if not set. */
function getShellFromEnv(): string | null {
	const { env } = process

	if (process.platform === "win32") {
		// On Windows, COMSPEC typically holds cmd.exe
		return env.COMSPEC || "C:\\Windows\\System32\\cmd.exe"
	}

	if (process.platform === "darwin") {
		// On macOS/Linux, SHELL is commonly the environment variable
		return env.SHELL || "/bin/zsh"
	}

	if (process.platform === "linux") {
		// On Linux, SHELL is commonly the environment variable
		return env.SHELL || "/bin/bash"
	}
	return null
}

/**
 * Returns the shell execa actually runs commands in under the Inline Terminal:
 * Node's spawn-shell default (COMSPEC/cmd.exe on Windows, /bin/sh on POSIX),
 * independent of the VS Code terminal profile (issue #1568).
 * Note: a COMSPEC outside the SHELL_ALLOWLIST is reported as the platform-safe
 * fallback by getShell()'s step-7 gate, so on such machines the reported string
 * and the spawned executable can differ (allowlist security tradeoff).
 */
function execaDefaultShellForPlatform(): string {
	if (process.platform === "win32") {
		return process.env.COMSPEC || SHELL_PATHS.CMD
	}
	return SHELL_PATHS.SH
}

// -----------------------------------------------------
// 4) Shell Validation Functions
// -----------------------------------------------------

/**
 * Validates if a shell path is in the allowlist to prevent arbitrary command execution
 */
function isShellAllowed(shellPath: string): boolean {
	if (!shellPath) return false

	// On Windows, one file has many spellings: both separators and any case.
	const toComparablePath = (file: string) =>
		process.platform === "win32" ? path.win32.normalize(file).toLowerCase() : path.normalize(file)
	const comparablePath = toComparablePath(shellPath)

	// Direct lookup first
	if (SHELL_ALLOWLIST.has(comparablePath)) {
		return true
	}

	if (process.platform === "win32") {
		// The user's own shells run commands, so they must also be reported. Both come from
		// user settings only. A workspace cannot choose them.
		const userShells = [BaseTerminal.getExecaShellPath(), Terminal.getProfileShell()?.shellPath].filter(
			(userShell): userShell is string => !!userShell && !Terminal.isPowerShell(userShell),
		)

		return [...SHELL_ALLOWLIST, ...Terminal.getGitBashPaths(), ...userShells].some(
			(allowedPath) => toComparablePath(allowedPath) === comparablePath,
		)
	}

	return false
}

/**
 * Returns a safe fallback shell based on the platform
 */
function getSafeFallbackShell(): string {
	if (process.platform === "win32") {
		return SHELL_PATHS.CMD
	} else if (process.platform === "darwin") {
		return SHELL_PATHS.MAC_DEFAULT
	} else {
		return SHELL_PATHS.LINUX_DEFAULT
	}
}

// -----------------------------------------------------
// 5) Publicly Exposed Shell Getter
// -----------------------------------------------------

/** True on Windows when VS Code's integrated terminal runs the commands, and not execa. */
function usesWindowsTerminal(): boolean {
	return (
		process.platform === "win32" && !BaseTerminal.getShellIntegrationDisabled() && !Terminal.isActiveShellCmdExe()
	)
}

function getConfiguredShell(): string | null {
	// 1. On Windows, the integrated terminal uses the profile, also when an execa shell path is set.
	if (usesWindowsTerminal()) {
		return getShellFromVSCode()
	}

	// 2. Explicit execa shell path — when set, execa uses this exact executable
	//    regardless of VS Code profile settings.
	// 3. Inline Terminal active: execa spawns commands in its own default
	//    shell, so the VS Code terminal profile does not run them (issue #1568).
	const execaShellPath = BaseTerminal.getExecaShellPath()

	if (execaShellPath) {
		return execaShellPath
	}

	if (BaseTerminal.getShellIntegrationDisabled()) {
		return execaDefaultShellForPlatform()
	}

	// On Windows, only cmd is left here. It runs through execa.
	return process.platform === "win32" ? SHELL_PATHS.CMD : getShellFromVSCode()
}

/** Like getShell(), but undefined when getShell() has to guess or to replace the shell. */
export function getKnownShell(): string | undefined {
	const shell = getConfiguredShell()
	return shell && isShellAllowed(shell) ? shell : undefined
}

export function getShell(): string {
	let shell = getConfiguredShell()

	// 4. If no shell from VS Code, try userInfo()
	if (!shell) {
		shell = getShellFromUserInfo()
	}

	// 5. If still nothing, try environment variable
	if (!shell) {
		shell = getShellFromEnv()
	}

	// 6. Finally, fall back to a default
	if (!shell) {
		shell = getSafeFallbackShell()
	}

	// 7. Validate the shell against allowlist
	if (!isShellAllowed(shell)) {
		shell = getSafeFallbackShell()
	}

	return shell
}
