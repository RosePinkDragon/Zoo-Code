import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { getErrorCode } from "../../utils/errorCode"
import { OperationError, type EditOperation } from "./workspace"
import { agentFolder, unsupportedPath, type AgentWorkspace } from "./worktree"

const file = z.string().trim().min(1).max(1024)
const inputSchema = z.discriminatedUnion("operation", [
	z.object({
		operation: z.literal("edit_file"),
		path: file,
		old_string: z.string().min(1),
		new_string: z.string(),
	}),
	z.object({ operation: z.literal("write_file"), path: file, content: z.string() }),
	z.object({ operation: z.literal("delete_file"), path: file }),
])

// Windows ignores dots and spaces at the end of a name, a colon opens a hidden stream, and some names are devices.
const WINDOWS_NAMES = /[. ]$|:|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i

const missing = (error: unknown) => {
	if (getErrorCode(error) === "ENOENT") return undefined
	throw error
}

/** Returns the absolute path of a file in the copy. The path cannot leave the folder of the agent. */
async function resolveTarget(workspace: AgentWorkspace, requested: string) {
	const folder = agentFolder(workspace)
	const target = path.resolve(folder, requested)
	const relative = path.relative(folder, target)
	const parts = relative.split(path.sep)
	const denied = new OperationError("Access denied. Use a path inside the project, relative to its root.")
	if (!relative || path.isAbsolute(relative) || parts[0] === "..") throw denied
	if (parts.some((part) => /^\.git[. ]*$/i.test(part) || (process.platform === "win32" && WINDOWS_NAMES.test(part))))
		throw denied
	let existing = target
	while (!(await fs.lstat(existing).catch(missing))) existing = path.dirname(existing)
	// A different real path means a link, a short Windows name or different capital letters.
	if ((await fs.realpath(existing)) !== existing)
		throw new OperationError("Access denied. Use the exact name of the file. Links are not supported.")
	return { target, relative: parts.join("/") }
}

/** Changes one file in the copy of the agent. `check` throws if the agent must not change the file. */
export async function editWorkspace(
	workspace: AgentWorkspace,
	operation: EditOperation,
	input: object,
	check: (relative: string) => void,
	signal: AbortSignal,
) {
	const parsed = inputSchema.safeParse({ ...input, operation })
	if (!parsed.success) {
		const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))].join(", ")
		throw new OperationError(`Missing or invalid arguments: ${fields}.`)
	}
	const change = parsed.data
	const { target, relative } = await resolveTarget(workspace, change.path)
	check(relative)
	const unsupported = await unsupportedPath(
		workspace,
		path.relative(workspace.root, target).split(path.sep).join("/"),
	)
	if (unsupported) throw new OperationError(unsupported)
	const stat = await fs.lstat(target).catch(missing)
	if (stat && !stat.isFile()) throw new OperationError("This path is not a file.")
	signal.throwIfAborted()

	const bytes = stat && (await fs.readFile(target))
	const text = bytes?.toString("utf8") ?? ""
	// Models write "\n" also for a file with Windows line endings.
	const windowsLines = text.includes("\r\n") && !/(?<!\r)\n/.test(text)
	const withLineEndings = (value: string) => (windowsLines ? value.replace(/\r?\n/g, "\r\n") : value)
	if (change.operation === "write_file") {
		const mark = text.startsWith("\uFEFF") && !change.content.startsWith("\uFEFF") ? "\uFEFF" : ""
		await fs.mkdir(path.dirname(target), { recursive: true })
		await fs.writeFile(target, mark + withLineEndings(change.content))
		return stat ? `Replaced ${relative}.` : `Created ${relative}.`
	}
	if (!bytes) throw new OperationError("This file does not exist. Use list_files to find it.")
	if (change.operation === "delete_file") {
		await fs.rm(target)
		return `Deleted ${relative}.`
	}

	// A lossy conversion would damage the rest of the file.
	if (!Buffer.from(text, "utf8").equals(bytes)) throw new OperationError("This file is not UTF-8 text.")
	let from = withLineEndings(change.old_string)
	let to = withLineEndings(change.new_string)
	if (!text.includes(from) && text.includes("\r\n")) {
		// Only some lines of the file have Windows line endings. The text can be in that part.
		from = from.replace(/\r?\n/g, "\r\n")
		to = to.replace(/\r?\n/g, "\r\n")
	}
	const at = text.indexOf(from)
	if (at < 0)
		throw new OperationError(
			"old_string is not in the file. Read the file again and copy the exact text and spaces.",
		)
	if (text.indexOf(from, at + 1) >= 0)
		throw new OperationError("old_string is in the file more than once. Add lines around it to make it unique.")
	await fs.writeFile(target, text.slice(0, at) + to + text.slice(at + from.length))
	return `Changed ${relative}.`
}
