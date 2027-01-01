import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { z } from "zod"
import { getErrorCode } from "../../utils/errorCode"
import { safeWriteJson } from "../../utils/safeWriteJson"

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

/** Paths are relative to the repository root and use forward slashes. */
export interface AgentChange {
	path: string
	status: "added" | "modified" | "deleted"
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
	// Inherited variables such as GIT_DIR or GIT_INDEX_FILE can redirect Git to another repository.
	const inherited = Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))
	const { stdout } = await run("git", ["-c", "core.fsmonitor=false", "-c", "core.longpaths=true", ...args], {
		cwd,
		encoding: "buffer",
		env: { ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
	})
	return stdout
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

/** Stores the files of a repository as a Git tree. The index, branches and files of the user do not change. */
async function snapshot(root: string) {
	return withTempDir(async (directory) => {
		const index = path.join(directory, "index")
		const current = path.resolve(root, await gitLine(root, ["rev-parse", "--git-path", "index"]))
		await fs.copyFile(current, index).catch((error) => {
			// A new repository has no index.
			if (getErrorCode(error) !== "ENOENT") throw error
		})
		const env = { GIT_INDEX_FILE: index }
		await git(root, ["add", "--all"], env)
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

const metadataFile = (storage: string, id: string) => path.join(storage, `${z.string().uuid().parse(id)}.json`)

export async function createAgentWorkspace(storage: string, cwd: string, id: string): Promise<AgentWorkspace> {
	const metadata = metadataFile(storage, id)
	const folder = await fs.realpath(cwd)
	let repo: string
	try {
		repo = await fs.realpath(path.resolve(await gitLine(folder, ["rev-parse", "--show-toplevel"])))
	} catch {
		throw new Error("An agent that edits files needs a Git repository. Use new_task, or start a read-only agent.")
	}
	await fs.mkdir(storage, { recursive: true })
	// Windows limits the length of a path, so the name of the copy is short.
	const root = path.join(await fs.realpath(storage), id.slice(0, 8))
	const workspace = { id, repo, root, prefix: path.relative(repo, folder), base: await snapshot(repo) }
	// `worktree add` needs a commit. No branch points to this one.
	const identity = ["-c", "user.name=Zoo Code", "-c", "user.email=agent@localhost"]
	const commit = await gitLine(repo, [...identity, "commit-tree", workspace.base, "-m", "Agent workspace"])
	try {
		// A checkout hook of the project must not run for a copy.
		const hooks = ["-c", `core.hooksPath=${path.join(storage, "no-hooks")}`]
		await git(repo, [...hooks, "worktree", "add", "--quiet", "--detach", root, commit])
		await fs.access(path.join(root, workspace.prefix))
		await safeWriteJson(metadata, workspace)
	} catch (error) {
		await removeAgentWorkspace(storage, workspace)
		throw error
	}
	return workspace
}

/** Finds the copy of an agent, also after a restart. */
export async function openAgentWorkspace(storage: string, id: string): Promise<AgentWorkspace | undefined> {
	try {
		const workspace = workspaceSchema.parse(JSON.parse(await fs.readFile(metadataFile(storage, id), "utf8")))
		const expected = path.join(await fs.realpath(storage), id.slice(0, 8))
		await fs.access(workspace.root)
		return workspace.id === id && workspace.root === expected ? workspace : undefined
	} catch {
		return undefined
	}
}

/** The folder in the copy that matches the workspace folder of the user. */
export const agentFolder = ({ root, prefix }: AgentWorkspace) => path.join(root, prefix)

export async function agentChanges(workspace: AgentWorkspace) {
	return compare(workspace.root, workspace.base, await snapshot(workspace.root))
}

export async function agentDiff(workspace: AgentWorkspace) {
	const args = ["diff-tree", "-r", "-p", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"]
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

/**
 * Brings the changes of an agent into the workspace of the user.
 * Changes that the user made in the meantime stay. If one file has a conflict, no file changes.
 */
export async function applyAgentChanges(storage: string, workspace: AgentWorkspace) {
	const { repo, root, prefix, base } = workspace
	const folder = path.join(repo, prefix)
	const tree = await snapshot(root)
	const changes = await compare(root, base, tree)
	const changedHere = new Set((await compare(repo, base, await snapshot(repo))).map((change) => change.path))
	const conflicts: string[] = []
	const plan: { file: string; before?: Buffer; after?: Buffer }[] = []
	for (const { path: name, status } of changes) {
		const file = path.join(repo, name)
		await assertPlainPath(folder, file)
		const before = await readFile(file)
		const after = status === "deleted" ? undefined : await fs.readFile(path.join(root, name))
		if (before && after ? before.equals(after) : before === after) continue
		const untouched = !changedHere.has(name) && (status === "added") === (before === undefined)
		if (untouched) plan.push({ file, before, after })
		else {
			const merged = status === "modified" && before && after && (await merge(workspace, name, before, after))
			if (merged) plan.push({ file, before, after: merged })
			else conflicts.push(name)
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
			await write(step.file, step.after)
		}
	} catch (error) {
		for (const { file, before } of done.reverse()) await write(file, before)
		throw error
	}
	// A later follow-up of this agent starts from the changes that the user already has.
	workspace.base = tree
	await safeWriteJson(metadataFile(storage, workspace.id), workspace)
	return { changes, conflicts }
}

async function write(file: string, content: Buffer | undefined) {
	if (!content) return fs.rm(file, { force: true })
	await fs.mkdir(path.dirname(file), { recursive: true })
	await fs.writeFile(file, content)
}

export async function removeAgentWorkspace(storage: string, { id, repo, root }: AgentWorkspace) {
	// The caller can hold data from a file, so delete only the expected folder.
	if (root !== path.join(await fs.realpath(storage), id.slice(0, 8))) throw new Error("Invalid agent workspace.")
	await git(repo, ["worktree", "remove", "--force", root]).catch(() => {})
	await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
	await git(repo, ["worktree", "prune"]).catch(() => {})
	await fs.rm(metadataFile(storage, id), { force: true })
}
