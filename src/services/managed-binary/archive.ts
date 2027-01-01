import { spawn } from "child_process"
import * as path from "path"

export interface ProcessResult {
	stdout: string
	stderr: string
}

/** Windows 10 and later include bsdtar as tar.exe, which also reads ZIP files. */
function windowsTar(): string {
	// Require a drive-qualified SystemRoot so executable lookup never depends on the workspace.
	const systemRoot = process.env.SystemRoot
	if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
		throw new Error("Windows ZIP extraction requires an absolute SystemRoot")
	}
	return path.win32.join(systemRoot, "System32", "tar.exe")
}

export function runProcess(
	executable: string,
	args: string[],
	timeoutMs = 30_000,
	cwd?: string,
): Promise<ProcessResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(executable, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] })
		let stdout = ""
		let stderr = ""
		const timer = setTimeout(() => {
			child.kill("SIGKILL")
			reject(new Error(`${path.basename(executable)} timed out`))
		}, timeoutMs)
		child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
		child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
		child.on("error", (error) => {
			clearTimeout(timer)
			reject(error)
		})
		child.on("close", (code) => {
			clearTimeout(timer)
			if (code === 0) {
				resolve({ stdout, stderr })
			} else {
				reject(new Error(stderr.trim() || `Process exited with code ${code}`))
			}
		})
	})
}

export async function extractTarGzArchive(archivePath: string, destination: string): Promise<void> {
	const args = ["-xzf", archivePath, "-C", destination, "--no-same-owner"]
	if (process.platform === "linux") {
		args.push("--no-overwrite-dir")
	}
	await runProcess("tar", args)
}

export async function extractTarXzArchive(archivePath: string, destination: string): Promise<void> {
	const args = ["-xJf", archivePath, "-C", destination, "--no-same-owner"]
	if (process.platform === "linux") {
		args.push("--no-overwrite-dir")
	}
	await runProcess("tar", args)
}

export async function extractZipArchive(archivePath: string, destination: string): Promise<void> {
	if (process.platform === "win32") {
		// tar.exe can damage letters outside the Windows code page, for example in the user name.
		// Relative paths keep those folders out of its arguments.
		const { basename, dirname, relative } = path.win32
		const folder = dirname(archivePath)
		const args = ["-xf", basename(archivePath), "-C", relative(folder, destination) || "."]
		await runProcess(windowsTar(), args, undefined, folder)
		return
	}

	await runProcess("unzip", ["-o", archivePath, "-d", destination])
}

/** @internal Exported for focused implementation tests. */
export async function extractSingleFileTarXzArchive(
	archivePath: string,
	destination: string,
	expectedFile: string,
	archiveName: string,
): Promise<void> {
	const listing = await runProcess("tar", ["-tvJf", archivePath])
	const entries = listing.stdout
		.split(/\r?\n/)
		.map((entry) => entry.trim())
		.filter(Boolean)
	if (entries.length !== 1) {
		throw new Error(`${archiveName} archive has an unexpected layout`)
	}
	const archiveEntry = entries[0]
	const entryName = archiveEntry?.split(/\s+/).at(-1)
	if (
		!archiveEntry ||
		!entryName ||
		!archiveEntry.startsWith("-") ||
		entryName.replace(/^\.\//, "") !== expectedFile
	) {
		throw new Error(`${archiveName} archive has an unexpected layout`)
	}

	const args = ["-xJf", archivePath, "-C", destination, "--no-same-owner"]
	if (process.platform === "linux") {
		args.push("--no-overwrite-dir")
	}
	args.push(entryName)
	await runProcess("tar", args)
}
