import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { z } from "zod"
import { getErrorCode } from "../../utils/errorCode"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { OperationError } from "./workspace"

const run = promisify(execFile)

const workspaceSchema = z.object({
	id: z.string().uuid(),
	/** The root of the repository of the user. */
	repo: z.string(),
	/** The root of the copy. */
	root: z.string(),
	/** The path of the open workspace folder below the repository root. */
	prefix: z.string(),
	/** The Git tree that the copy started from. */
	base: z.string().regex(/^[0-9a-f]{40,64}$/),
})
/** A separate copy of the project for one agent. The agent never writes to the workspace of the user. */
export type AgentWorkspace = z.infer<typeof workspaceSchema>

/** The path uses forward slashes. */
export interface AgentChange {
	path: string
	status: "added" | "modified" | "deleted"
}

// An agent can edit a hook in its copy. Nothing can exist below a file, so Git finds no hook here.
const NO_HOOKS = path.join(process.execPath, "no-hooks")
const SETTINGS = [
	`core.hooksPath=${NO_HOOKS}`,
	"core.fsmonitor=false",
	"core.longpaths=true",
	// A strict line ending check must not stop `git add`.
	"core.safecrlf=false",
].flatMap((setting) => ["-c", setting])

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input = "") {
	// Inherited variables such as GIT_DIR or GIT_INDEX_FILE can redirect Git to another repository.
	const inherited = Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))
	const command = run("git", [...SETTINGS, ...args], {
		cwd,
		encoding: "buffer",
		env: { ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
	})
	// Git can exit before it reads the input. The exit code then reports the error.
	command.child.stdin?.on("error", () => {}).end(input)
	return (await command).stdout
}
const gitLine = async (...args: Parameters<typeof git>) => (await git(...args)).toString("utf8").trim()

async function withTempDir<T>(use: (directory: string) => Promise<T>) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-agent-"))
	try {
		return await use(directory)
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
}

// The only commands from the config that can run: those of Git LFS.
const LFS_COMMANDS = new Set([
	"clean git-lfs clean -- %f",
	"smudge git-lfs smudge -- %f",
	"smudge git-lfs smudge --skip -- %f",
	"process git-lfs filter-process",
	"process git-lfs filter-process --skip",
])

// Git runs these commands in the copy. A command can use a file that the agent can edit.
async function refuseProjectCommands(root: string) {
	const pattern = "^(filter\\..*\\.(clean|smudge|process)|hook\\..*\\.command)$"
	const output = await git(root, ["config", "--null", "--get-regexp", pattern]).catch((error) => {
		// Exit code 1 means that no setting matches.
		if (error.code === 1) return Buffer.alloc(0)
		throw error
	})
	// The last value of a setting is the one that Git uses.
	const settings = new Map<string, string>()
	for (const entry of output.toString("utf8").split("\0")) {
		const [key, ...value] = entry.split("\n")
		settings.set(key, value.join("\n"))
	}
	for (const [key, command] of settings) {
		const parts = key.split(".")
		const [section, variable] = [parts[0], parts[parts.length - 1]]
		if (!command || (section === "filter" && LFS_COMMANDS.has(`${variable} ${command}`))) continue
		throw new OperationError(
			`Editing agents cannot work in this project, because Git runs its own commands there (${section} "${parts.slice(1, -1).join(".")}"). Use new_task or a read-only agent.`,
		)
	}
}

/** Stores the files of a repository as a Git tree. The index, branches and files of the user do not change. */
async function snapshot(root: string) {
	// `git add` runs filters. Check each time, because the config can change.
	await refuseProjectCommands(root)
	return withTempDir(async (directory) => {
		const index = path.join(directory, "index")
		const current = path.resolve(root, await gitLine(root, ["rev-parse", "--git-path", "index"]))
		try {
			const { mtimeMs } = await fs.stat(current)
			await fs.copyFile(current, index)
			// Git compares a file again if it is not older than the index. A newer copy hides recent edits.
			const time = Math.floor(mtimeMs / 1000)
			await fs.utimes(index, time, time)
		} catch (error) {
			// A new repository has no index.
			if (getErrorCode(error) !== "ENOENT") throw error
		}
		const env = { GIT_INDEX_FILE: index }
		// A sparse checkout hides the flags below and refuses files outside it, but they belong to the snapshot.
		const indexGit = (args: string[], input?: string) =>
			git(root, ["-c", "core.sparseCheckout=false", ...args], env, input)
		// Git does not look at files with these flags: "S" is skip-worktree, a small letter is assume-unchanged.
		const flagged = (await indexGit(["ls-files", "-v", "-z"]))
			.toString("utf8")
			.split("\0")
			.filter((entry) => /^[Sa-z] /.test(entry))
			.map((entry) => entry.slice(2))
		const present: string[] = []
		for (const name of flagged)
			if (await fs.lstat(path.join(root, name)).catch(() => undefined)) present.push(name + "\0")
		if (present.length)
			for (const flag of ["--no-skip-worktree", "--no-assume-unchanged"])
				await indexGit(["update-index", flag, "-z", "--stdin"], present.join(""))
		// Git cannot store the files of a nested repository. Git lists such a folder with a slash at the end.
		const nested = (await indexGit(["ls-files", "--others", "--exclude-standard", "-z"]))
			.toString("utf8")
			.split("\0")
			.filter((name) => name.endsWith("/"))
			.map((name) => `:(top,exclude,literal)${name.slice(0, -1)}`)
		await indexGit(["add", "--all", "--", ":/", ...nested])
		return gitLine(root, ["write-tree"], env)
	})
}

async function compare(root: string, from: string, to: string): Promise<AgentChange[]> {
	const fields = (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", from, to]))
		.toString("utf8")
		.split("\0")
	const changes: AgentChange[] = []
	for (let i = 0; i + 1 < fields.length; i += 2)
		changes.push({
			path: fields[i + 1],
			status: fields[i] === "A" ? "added" : fields[i] === "D" ? "deleted" : "modified",
		})
	return changes
}

const validId = (id: string) => z.string().uuid().parse(id)
const metadataFile = (storage: string, id: string) => path.join(storage, `${validId(id)}.json`)
const diffFile = (storage: string, id: string) => path.join(storage, `${validId(id)}.diff`)
// Windows limits the length of a path, so the name of the copy is short.
const copyRoot = async (storage: string, id: string) => path.join(await fs.realpath(storage), validId(id).slice(0, 8))

// `worktree add` needs a commit. No branch points to this one.
function commitTree(repo: string, tree: string) {
	const identity = ["-c", "user.name=Zoo Code", "-c", "user.email=agent@localhost"]
	return gitLine(repo, [...identity, "commit-tree", tree, "-m", "Agent workspace"])
}

function noCopyReason(error: unknown) {
	if (getErrorCode(error) === "ENOENT")
		return "An agent that edits files needs Git, but Git is not installed or not on the PATH."
	// Git names this setting when another user owns the folder ("dubious ownership").
	if (String((error as { stderr?: unknown }).stderr).includes("safe.directory"))
		return "Git does not trust this folder, because it belongs to another owner. The user can add it to the Git setting safe.directory."
	return "An agent that edits files needs a Git repository."
}

export async function createAgentWorkspace(storage: string, cwd: string, id: string): Promise<AgentWorkspace> {
	const metadata = metadataFile(storage, id)
	const folder = await fs.realpath(cwd)
	let repo: string
	try {
		repo = await fs.realpath(path.resolve(await gitLine(folder, ["rev-parse", "--show-toplevel"])))
	} catch (error) {
		throw new OperationError(`${noCopyReason(error)} Use new_task, or start a read-only agent.`)
	}
	await fs.mkdir(storage, { recursive: true })
	const root = await copyRoot(storage, id)
	if (await fs.lstat(root).catch(() => undefined)) throw new Error("This agent already has a copy of the project.")
	const workspace = { id, repo, root, prefix: path.relative(repo, folder), base: await snapshot(repo) }
	const commit = await commitTree(repo, workspace.base)
	try {
		await git(repo, ["worktree", "add", "--quiet", "--detach", root, commit])
		await fs.access(path.join(root, workspace.prefix)).catch(() => {
			throw new OperationError("Git ignores the open folder, so an agent cannot have a copy of it.")
		})
		await safeWriteJson(metadata, workspace)
	} catch (error) {
		await removeAgentWorkspace(storage, workspace)
		throw error
	}
	return workspace
}

/** Finds the copy of an agent, also after a restart. */
/** `use` marks the copy as used, so that it is not deleted as an old one. */
export async function openAgentWorkspace(storage: string, id: string, use = true): Promise<AgentWorkspace | undefined> {
	try {
		const workspace = workspaceSchema.parse(JSON.parse(await fs.readFile(metadataFile(storage, id), "utf8")))
		const expected = await copyRoot(storage, id)
		await fs.access(workspace.root)
		if (workspace.id !== id || workspace.root !== expected) return undefined
		if (use) await fs.utimes(metadataFile(storage, id), new Date(), new Date())
		return workspace
	} catch {
		return undefined
	}
}

/** Deletes the copies that no task used for `maxAge` milliseconds. Other windows can still use newer copies. */
export async function removeOldWorkspaces(storage: string, maxAge: number) {
	const files = await fs.readdir(storage).catch(() => [])
	for (const name of files.filter((file) => file.endsWith(".json"))) {
		try {
			const file = path.join(storage, name)
			if (Date.now() - (await fs.stat(file)).mtimeMs < maxAge) continue
			const workspace = await openAgentWorkspace(storage, name.slice(0, -".json".length), false)
			if (workspace) await removeAgentWorkspace(storage, workspace)
			else await fs.rm(file, { force: true })
		} catch (error) {
			console.error("Failed to delete an old agent workspace:", error)
		}
	}
}

/** The folder in the copy that matches the workspace folder of the user. */
export const agentFolder = ({ root, prefix }: AgentWorkspace) => path.join(root, prefix)

/** The changes of the agent. The paths are relative to the open folder, like the paths that the agent uses. */
export async function agentChanges(workspace: AgentWorkspace) {
	const changes = await compare(workspace.root, workspace.base, await snapshot(workspace.root))
	return changes.map((change) => ({ ...change, path: folderPath(workspace, change.path) }))
}

const folderPath = ({ prefix }: AgentWorkspace, name: string) =>
	path.relative(prefix, path.normalize(name)).split(path.sep).join("/")

/** The full diff for the editor, if it is too long for the chat. */
export async function saveDiff(storage: string, { id }: AgentWorkspace, diff: string) {
	const file = diffFile(storage, id)
	await fs.writeFile(file, diff)
	return file
}

export async function agentDiff(workspace: AgentWorkspace) {
	// Without --text, a .gitattributes file of the agent could hide its changes from the user.
	const args = ["diff-tree", "-r", "-p", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"]
	// Show paths relative to the open folder, like the list of changes.
	if (workspace.prefix) args.push(`--relative=${workspace.prefix.split(path.sep).join("/")}/`)
	return (await git(workspace.root, [...args, workspace.base, await snapshot(workspace.root)])).toString("utf8")
}

const readFile = (file: string) =>
	fs.readFile(file).catch((error) => {
		if (["ENOENT", "ENOTDIR"].includes(getErrorCode(error) ?? "")) return undefined
		throw error
	})

// A link in the path could lead a write out of the workspace.
async function assertPlainPath(folder: string, file: string) {
	const relative = path.relative(folder, file)
	if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === "..")
		throw new Error(`The change is outside the workspace: ${file}`)
	let current = folder
	for (const part of relative.split(path.sep)) {
		current = path.join(current, part)
		const stat = await fs.lstat(current).catch((error) => {
			if (["ENOENT", "ENOTDIR"].includes(getErrorCode(error) ?? "")) return undefined
			throw error
		})
		if (!stat) return
		if (stat.isSymbolicLink()) throw new Error(`The path contains a symbolic link: ${file}`)
	}
}

async function merge({ repo, base }: AgentWorkspace, file: string, ours: Buffer, theirs: Buffer) {
	return withTempDir(async (directory) => {
		const names = ["ours", "base", "theirs"].map((name) => path.join(directory, name))
		// The filters give the base the same line endings as the files on disk.
		const contents = [ours, await git(repo, ["cat-file", "--filters", `${base}:${file}`]), theirs]
		await Promise.all(names.map((name, i) => fs.writeFile(name, contents[i])))
		try {
			return await git(repo, ["merge-file", "-p", ...names])
		} catch {
			// Git reports overlapping changes and binary files with an exit code.
			return undefined
		}
	})
}

const applying = new Map<string, Promise<unknown>>()

/**
 * Brings the changes of an agent into the workspace of the user.
 * Changes that the user made in the meantime stay. If one file has a conflict, no file changes.
 */
export async function applyAgentChanges(storage: string, workspace: AgentWorkspace) {
	// Two agents can finish together. The second one must see the changes of the first one.
	const previous = applying.get(workspace.repo)
	const result = (previous ?? Promise.resolve()).catch(() => {}).then(() => applyNow(storage, workspace))
	applying.set(workspace.repo, result)
	try {
		return await result
	} finally {
		if (applying.get(workspace.repo) === result) applying.delete(workspace.repo)
	}
}

async function applyNow(storage: string, workspace: AgentWorkspace) {
	const { repo, root, prefix, base } = workspace
	const folder = path.join(repo, prefix)
	const tree = await snapshot(root)
	const changed = await compare(root, base, tree)
	const changes = changed.map((change) => ({ ...change, path: folderPath(workspace, change.path) }))
	const changedHere = new Set((await compare(repo, base, await snapshot(repo))).map((change) => change.path))
	const conflicts: string[] = []
	const plan: { file: string; before?: Buffer; after?: Buffer; mode?: number }[] = []
	for (const { path: name, status } of changed) {
		const file = path.join(repo, name)
		await assertPlainPath(folder, file)
		const before = await readFile(file)
		const after = status === "deleted" ? undefined : await fs.readFile(path.join(root, name))
		if (before && after ? before.equals(after) : before === after) continue
		const untouched = !changedHere.has(name) && (status === "added") === (before === undefined)
		// The mode is for a file that the apply or its undo has to create.
		const mode = (await fs.stat(before ? file : path.join(root, name))).mode & 0o777
		if (untouched) plan.push({ file, before, after, mode })
		else {
			const merged = status === "modified" && before && after && (await merge(workspace, name, before, after))
			if (merged) plan.push({ file, before, after: merged, mode })
			else conflicts.push(folderPath(workspace, name))
		}
	}
	if (conflicts.length) return { changes, conflicts }

	const done: typeof plan = []
	try {
		for (const step of plan) {
			const current = await readFile(step.file)
			if (current && step.before ? !current.equals(step.before) : current !== step.before)
				throw new Error(`The file changed during the merge: ${step.file}`)
			done.push(step)
			await write(step.file, step.after, step.mode)
		}
	} catch (error) {
		const failed: string[] = []
		for (const { file, before, mode } of done.reverse())
			await write(file, before, mode).catch(() => failed.push(file))
		if (!failed.length) throw error
		throw new Error(`The apply failed and these files could not be restored: ${failed.join(", ")}`, {
			cause: error,
		})
	}
	// A later follow-up of this agent starts from the changes that the user already has.
	// The commit keeps the tree when Git deletes unused objects.
	await git(root, ["update-ref", "--no-deref", "HEAD", await commitTree(root, tree)])
	workspace.base = tree
	await safeWriteJson(metadataFile(storage, workspace.id), workspace)
	return { changes, conflicts }
}

async function write(file: string, content: Buffer | undefined, mode?: number) {
	if (content) {
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(file, content, { mode })
	} else if (await readFile(file)) await fs.rm(file)
}

/** Returns the reason why an agent cannot change this file. The path is relative to the copy. */
export async function unsupportedPath({ root }: AgentWorkspace, file: string) {
	const parents = file.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))
	const entries = await git(root, ["ls-files", "--stage", "-z", "--", ...parents.map((name) => `:(literal)${name}`)])
	const inSubmodule = entries
		.toString("utf8")
		.split("\0")
		.some((entry) => entry.startsWith("160000 ") && parents.includes(entry.slice(entry.indexOf("\t") + 1)))
	if (inSubmodule) return "This file belongs to a Git submodule, so the change would be lost."
	// A conversion changes what the diff shows, so the user could approve text that they did not see.
	if (/(^|\/)\.gitattributes$/i.test(file)) return "An agent cannot change .gitattributes."
	const names = ["filter", "ident", "working-tree-encoding"]
	const attributes = (await git(root, ["check-attr", "-z", ...names, "--", file])).toString("utf8").split("\0")
	// Git prints the path, the name and the value of each attribute.
	if (attributes.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset"))
		return "Git converts this file (for example with Git LFS), so an agent cannot change it."
	// Exit code 1 means that Git does not ignore the file.
	const ignored = await git(root, ["check-ignore", "--quiet", "--", file]).then(
		() => true,
		(error) => {
			if (error.code !== 1) throw error
			return false
		},
	)
	return ignored ? "Git ignores this file, so the change would be lost." : undefined
}

export async function removeAgentWorkspace(storage: string, { id, repo, root }: AgentWorkspace) {
	// The caller can hold data from a file, so delete only the expected folder.
	if (root !== (await copyRoot(storage, id))) throw new Error("Invalid agent workspace.")
	const forget = () => git(repo, ["worktree", "remove", "--force", root])
	await forget().catch(async () => {
		await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
		// Git forgets a missing copy by name. `worktree prune` would also forget other copies of the user.
		await forget().catch(() => {})
	})
	await fs.rm(diffFile(storage, id), { force: true })
	await fs.rm(metadataFile(storage, id), { force: true })
}
