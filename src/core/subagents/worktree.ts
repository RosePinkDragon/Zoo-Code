import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { z } from "zod"
import { getErrorCode } from "../../utils/errorCode"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { OperationError } from "./workspace"

const execute = promisify(execFile)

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
	/** The chat that started the agent. */
	task: z.string().optional(),
	/** Tracked files that were not checked out (sparse checkout), so the copy does not have them. */
	absent: z.array(z.string()),
})
/** A separate copy of the project for one agent. The agent never writes to the workspace of the user. */
export type AgentWorkspace = z.infer<typeof workspaceSchema>

/** The path uses forward slashes. */
export interface AgentChange {
	path: string
	status: "added" | "modified" | "deleted"
}

async function withTempDir<T>(use: (directory: string) => Promise<T>) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-agent-"))
	try {
		return await use(directory)
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
}

// A Git setup can start programs that an agent can edit. So all work on files uses a private
// Git directory with only our settings. Calls in the project of the user only read.
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null"
const settings = (...list: string[]) => list.flatMap((setting) => ["-c", setting])
const SAFE = settings(
	// Nothing can exist below a file, so Git finds no hook here.
	`core.hooksPath=${path.join(process.execPath, "no-hooks")}`,
	"core.fsmonitor=false",
	"core.longpaths=true",
)
const EXACT = settings("core.autocrlf=false", "core.safecrlf=false", `core.attributesFile=${NULL_DEVICE}`)

const inside = (folder: string, file: string) => {
	const relative = path.relative(folder, file)
	return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".."
}

const programs = new Map<string, Promise<{ program: string; PATH: string }>>()

/** Finds Git only in absolute PATH folders outside the project and the copies. */
function findGit(outside: string[]) {
	const all = process.env.PATH ?? ""
	const key = [all, ...outside].join("\0")
	const found =
		programs.get(key) ??
		(async () => {
			const folders: string[] = []
			for (const folder of all.split(path.delimiter).filter((entry) => path.isAbsolute(entry))) {
				const real = await fs.realpath(folder).catch(() => folder)
				if (!outside.some((root) => inside(root, real))) folders.push(folder)
			}
			for (const folder of folders) {
				const program = path.join(folder, process.platform === "win32" ? "git.exe" : "git")
				const usable = await fs.access(program, fs.constants.X_OK).then(
					() => true,
					() => false,
				)
				if (usable) return { program, PATH: folders.join(path.delimiter) }
			}
			throw Object.assign(new Error("Git is not installed."), { code: "ENOENT" })
		})()
	programs.set(key, found)
	found.catch(() => programs.delete(key))
	return found
}

async function run(outside: string[], cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input = "") {
	const { program, PATH } = await findGit(outside)
	// Inherited variables such as GIT_DIR or GIT_INDEX_FILE can redirect Git to another repository.
	const inherited = Object.entries(process.env).filter(([name]) => !/^(GIT_|PATH$)/i.test(name))
	const command = execute(program, args, {
		cwd,
		encoding: "buffer",
		env: {
			...Object.fromEntries(inherited),
			PATH,
			NoDefaultCurrentDirectoryInExePath: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_OPTIONAL_LOCKS: "0",
			// A partial clone must not fetch, because the fetch starts a configured program.
			GIT_ALLOW_PROTOCOL: "none",
			...env,
		},
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
	})
	// Git can exit before it reads the input.
	command.child.stdin?.on("error", () => {}).end(input)
	return (await command).stdout
}

const text = (output: Buffer) => output.toString("utf8").replace(/\r?\n$/, "")
const fields = (output: Buffer) => output.toString("utf8").split("\0").filter(Boolean)
const input = (list: string[]) => list.map((name) => name + "\0").join("")

function privateStore(storage: string, repo: string) {
	const home = `${storage}-git`
	const name = createHash("sha256").update(repo).digest("hex").slice(0, 16)
	return { repo, storage, home, dir: path.join(home, name) }
}
type Store = ReturnType<typeof privateStore>
const storeOf = ({ repo, root }: Pick<AgentWorkspace, "repo" | "root">) => privateStore(path.dirname(root), repo)
const copyIndex = (workspace: Pick<AgentWorkspace, "id" | "repo" | "root">) =>
	path.join(storeOf(workspace).dir, `index-${workspace.id}`)

/** Reads from the project of the user, with the settings of the user. */
const projectGit = ({ repo, storage }: Store, args: string[]) => run([repo, storage], repo, [...SAFE, ...args])

/** Works on the private Git directory. `tree` is the project or a copy. */
function storeGit(
	store: Store,
	args: string[],
	{ tree, index, stdin, dir = store.dir }: { tree?: string; index?: string; stdin?: string; dir?: string } = {},
) {
	const empty = path.join(store.home, "empty")
	const env = {
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: NULL_DEVICE,
		GIT_ATTR_NOSYSTEM: "1",
		// Git older than 2.32 does not know GIT_CONFIG_GLOBAL.
		HOME: empty,
		XDG_CONFIG_HOME: empty,
		...(process.platform === "win32" && { USERPROFILE: empty }),
		...(index && { GIT_INDEX_FILE: index }),
	}
	const location = [`--git-dir=${dir}`, ...(tree ? [`--work-tree=${tree}`] : [])]
	// Git reads relative names from the current folder, if that folder is inside the work tree.
	const cwd = tree === store.repo ? store.repo : store.home
	return run([store.repo, store.storage], cwd, [...location, ...SAFE, ...EXACT, ...args], env, stdin)
}

/** Creates the private Git directory and gives it the current ignore rules of the user. */
async function prepare(store: Store) {
	await fs.mkdir(path.join(store.home, "empty"), { recursive: true })
	// Mark the store as used first, so that the cleanup of another window does not delete it now.
	const touch = () => fs.utimes(store.dir, new Date(), new Date())
	const found = await touch().then(
		() => true,
		() => false,
	)
	if (!found) {
		// Another agent or window can create the same directory now, so rename a complete one.
		const dir = `${store.dir}.${randomUUID()}.tmp`
		await storeGit(store, ["init", "--quiet", "--bare", "--template="], { dir })
		await fs.mkdir(path.join(dir, "info"), { recursive: true })
		// This file has priority over each .gitattributes file of the project.
		await fs.writeFile(path.join(dir, "info/attributes"), "* -text -filter -ident -working-tree-encoding\n")
		await fs.rename(dir, store.dir).catch(async (error) => {
			await fs.rm(dir, { recursive: true, force: true })
			await fs.access(store.dir).catch(() => Promise.reject(error))
		})
	}
	const configured = await projectGit(store, ["config", "--type=path", "--get", "core.excludesFile"]).then(
		text,
		(error) => {
			if (error.code !== 1) throw error
			const config = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || os.homedir(), ".config")
			return path.join(config, "git", "ignore")
		},
	)
	const local = text(await projectGit(store, ["rev-parse", "--git-path", "info/exclude"]))
	const rules = await Promise.all(
		[configured, local].map((file) =>
			file ? fs.readFile(path.resolve(store.repo, file), "utf8").catch(() => "") : "",
		),
	)
	const exclude = path.join(store.dir, "info/exclude")
	if ((await fs.readFile(exclude, "utf8").catch(() => undefined)) !== rules.join("\n")) {
		const next = `${exclude}.${randomUUID()}.tmp`
		await fs.writeFile(next, rules.join("\n"))
		await fs.rename(next, exclude)
	}
	await touch()
}

/** Gives each operation its own index. The kept index only makes the next operation faster. */
async function withIndex<T>(kept: string, use: (index: string) => Promise<T>) {
	const index = `${kept}.${randomUUID()}.tmp`
	try {
		try {
			const { mtimeMs } = await fs.stat(kept)
			await fs.copyFile(kept, index)
			// Git compares a file again if it is not older than the index. A newer copy hides recent edits.
			const time = Math.floor(mtimeMs / 1000)
			await fs.utimes(index, time, time)
		} catch (error) {
			if (getErrorCode(error) !== "ENOENT") throw error
		}
		const result = await use(index)
		await fs.rename(index, kept).catch(() => {})
		return result
	} finally {
		await fs.rm(index, { force: true })
	}
}

/** Stores the files of the project as a Git tree. The index, branches and files of the user do not change. */
async function snapshotProject(store: Store) {
	await prepare(store)
	const lstat = (name: string) => fs.lstat(path.join(store.repo, name)).catch(() => undefined)
	const links = new Map<string, Promise<boolean>>()
	const behindLink = (name: string): Promise<boolean> => {
		const parent = path.posix.dirname(name)
		if (parent === ".") return Promise.resolve(false)
		const known =
			links.get(parent) ??
			behindLink(parent).then(async (link) => link || !!(await lstat(parent))?.isSymbolicLink())
		links.set(parent, known)
		return known
	}
	const listed = await projectGit(store, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
	const files: string[] = []
	for (const name of new Set(fields(listed))) {
		const file = path.join(store.repo, name)
		const stat = await lstat(name)
		if (!stat || stat.isDirectory() || (await behindLink(name))) continue
		if (!inside(store.storage, file) && !inside(store.home, file)) files.push(name)
	}
	const absent: string[] = []
	// "S" marks a file that a sparse checkout can leave out.
	for (const entry of fields(await projectGit(store, ["ls-files", "-t", "-z"])))
		if (entry.startsWith("S ") && !(await lstat(entry.slice(2)))) absent.push(entry.slice(2))
	const tree = await withIndex(path.join(store.dir, "index"), async (index) => {
		const options = { tree: store.repo, index }
		const wanted = new Set(files)
		const stale = fields(await storeGit(store, ["ls-files", "-z"], options)).filter((name) => !wanted.has(name))
		const update = (flags: string[], list: string[]) =>
			storeGit(store, ["update-index", ...flags, "-z", "--stdin"], { ...options, stdin: input(list) })
		await update(["--force-remove"], stale)
		await update(["--add", "--replace"], files)
		return text(await storeGit(store, ["write-tree"], options))
	})
	return { tree, absent }
}

async function snapshotCopy(workspace: AgentWorkspace) {
	const store = storeOf(workspace)
	await prepare(store)
	return withIndex(copyIndex(workspace), async (index) => {
		const options = { tree: workspace.root, index }
		await storeGit(store, ["add", "--all"], options)
		return text(await storeGit(store, ["write-tree"], options))
	})
}

async function compare(store: Store, from: string, to: string): Promise<AgentChange[]> {
	const fields = (await storeGit(store, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", from, to]))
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

function noCopyReason(error: unknown) {
	if (getErrorCode(error) === "ENOENT")
		return "An agent that edits files needs Git, but Git is not installed or not on the PATH."
	// Git names this setting when another user owns the folder ("dubious ownership").
	if (String((error as { stderr?: unknown }).stderr).includes("safe.directory"))
		return "Git does not trust this folder, because it belongs to another owner. The user can add it to the Git setting safe.directory."
	return "An agent that edits files needs a Git repository."
}

export async function createAgentWorkspace(
	storage: string,
	cwd: string,
	id: string,
	task?: string,
): Promise<AgentWorkspace> {
	const metadata = metadataFile(storage, id)
	const folder = await fs.realpath(cwd)
	let repo: string
	try {
		// The nearest repository. A home folder can be a repository too, with Git installed below it.
		let project = folder
		for (let up = folder; up !== path.dirname(up); up = path.dirname(up))
			if (await fs.lstat(path.join(up, ".git")).catch(() => false)) {
				project = up
				break
			}
		const output = await run([project, path.resolve(storage)], folder, [...SAFE, "rev-parse", "--show-toplevel"])
		repo = await fs.realpath(path.resolve(text(output)))
	} catch (error) {
		throw new OperationError(`${noCopyReason(error)} Do the change yourself, or start a read-only agent.`)
	}
	await fs.mkdir(storage, { recursive: true })
	const root = await copyRoot(storage, id)
	if (await fs.lstat(root).catch(() => undefined)) throw new Error("This agent already has a copy of the project.")
	const store = privateStore(path.dirname(root), repo)
	const { tree, absent } = await snapshotProject(store)
	const workspace = { id, repo, root, prefix: path.relative(repo, folder), base: tree, absent, task }
	try {
		await fs.mkdir(root)
		const options = { tree: root, index: copyIndex(workspace) }
		await storeGit(store, ["read-tree", tree], options)
		await storeGit(store, ["checkout-index", "--all", "--force", "--index"], options)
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

/** The folder for the copies of editing agents. The name is short because Windows limits the length of a path. */
export const agentStorage = (context: { globalStorageUri: { fsPath: string } }) =>
	path.join(context.globalStorageUri.fsPath, "wt")

// Zoo deletes an unused copy after this time, also if its changes are not in the project.
const MAX_COPY_AGE_MS = 7 * 24 * 60 * 60 * 1000
// Other data with no owner is deleted after this time.
const MAX_ORPHAN_AGE_MS = 60 * 60 * 1000
let removingOld: Promise<void> | undefined

/** Runs the cleanup one time for each start of the extension. */
export const removeOldCopies = (storage: string) => (removingOld ??= removeOldWorkspaces(storage, MAX_COPY_AGE_MS))

/** Deletes the copies of the agents of these chats. */
export async function removeTaskWorkspaces(storage: string, tasks: string[]) {
	const files = await fs.readdir(storage).catch(() => [])
	for (const name of files.filter((file) => file.endsWith(".json"))) {
		try {
			const workspace = await openAgentWorkspace(storage, name.slice(0, -".json".length), false)
			if (workspace?.task && tasks.includes(workspace.task)) await removeAgentWorkspace(storage, workspace)
		} catch (error) {
			console.error("Failed to delete an agent workspace:", error)
		}
	}
}

/** A crash before the metadata file is written leaves a copy folder. */
async function removeOrphanFolders(storage: string, maxAge: number) {
	const entries = await fs.readdir(storage, { withFileTypes: true }).catch(() => [])
	const known = new Set(entries.filter(({ name }) => name.endsWith(".json")).map(({ name }) => name.slice(0, 8)))
	// A link is not a directory here, so the cleanup does not follow it.
	for (const entry of entries) {
		if (!entry.isDirectory() || !/^[0-9a-f]{8}$/.test(entry.name) || known.has(entry.name)) continue
		const folder = path.join(storage, entry.name)
		if (Date.now() - (await fs.lstat(folder)).mtimeMs < maxAge) continue
		await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 })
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
			else {
				await removeEarlierCopy(storage, file)
				await fs.rm(file, { force: true })
			}
		} catch (error) {
			console.error("Failed to delete an old agent workspace:", error)
		}
	}
	const orphanAge = Math.min(maxAge, MAX_ORPHAN_AGE_MS)
	await removeOrphanFolders(storage, orphanAge).catch((error) => console.error("Failed to delete old copies:", error))
	await removeOldStores(storage, orphanAge).catch((error) => console.error("Failed to delete old Git data:", error))
}

const earlierSchema = workspaceSchema.pick({ id: true, repo: true, root: true })
const readEarlier = async (file: string) =>
	earlierSchema.safeParse(JSON.parse(await fs.readFile(file, "utf8").catch(() => "null"))).data

/** An earlier version made each copy a worktree of the repository of the user. */
async function removeEarlierCopy(storage: string, file: string) {
	const workspace = await readEarlier(file).catch(() => undefined)
	if (!workspace || workspace.root !== (await copyRoot(storage, workspace.id))) return
	await removeAgentWorkspace(storage, workspace)
	// Git forgets a missing copy by name. `worktree prune` would also forget other copies of the user.
	const store = privateStore(path.dirname(workspace.root), workspace.repo)
	await projectGit(store, ["worktree", "remove", "--force", workspace.root]).catch(() => {})
}

async function removeOldStores(storage: string, maxAge: number) {
	const real = await fs.realpath(storage).catch(() => undefined)
	if (!real) return
	const used = new Set<string>()
	for (const name of (await fs.readdir(real)).filter((file) => file.endsWith(".json"))) {
		const workspace = await readEarlier(path.join(real, name))
		if (workspace) used.add(privateStore(real, workspace.repo).dir)
	}
	const { home } = privateStore(real, "")
	for (const name of await fs.readdir(home).catch(() => [])) {
		const dir = path.join(home, name)
		const unused = async (folder: string) => Date.now() - (await fs.stat(folder)).mtimeMs >= maxAge
		if (name === "empty" || used.has(dir) || !(await unused(dir))) continue
		// A new copy can start now. After the rename, it makes a new store, or its use time shows here.
		const removed = `${dir}.${randomUUID()}.tmp`
		await fs.rename(dir, removed)
		if (await unused(removed)) await fs.rm(removed, { recursive: true, force: true, maxRetries: 3 })
		else await fs.rename(removed, dir).catch(() => {})
	}
}

/** The folder in the copy that matches the workspace folder of the user. */
export const agentFolder = ({ root, prefix }: AgentWorkspace) => path.join(root, prefix)

/** The changes of the agent. The paths are relative to the open folder, like the paths that the agent uses. */
export async function agentChanges(workspace: AgentWorkspace) {
	const tree = await snapshotCopy(workspace)
	const changes = await compare(storeOf(workspace), workspace.base, tree)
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
	const tree = await snapshotCopy(workspace)
	return (await storeGit(storeOf(workspace), [...args, workspace.base, tree])).toString("utf8")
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

async function merge(workspace: AgentWorkspace, file: string, ours: Buffer, theirs: Buffer) {
	const store = storeOf(workspace)
	return withTempDir(async (directory) => {
		const names = ["ours", "base", "theirs"].map((name) => path.join(directory, name))
		const contents = [ours, await storeGit(store, ["cat-file", "blob", `${workspace.base}:${file}`]), theirs]
		await Promise.all(names.map((name, i) => fs.writeFile(name, contents[i])))
		try {
			return await storeGit(store, ["merge-file", "-p", ...names])
		} catch {
			// Git reports overlapping changes and binary files with an exit code.
			return undefined
		}
	})
}

/** Says if a path meets a tracked file that the copy never had. */
function absentMatcher(absent: string[]) {
	// These systems do not see a difference between capital and small letters.
	const fold = (name: string) => (["win32", "darwin"].includes(process.platform) ? name.toLowerCase() : name)
	const parents = (name: string) => name.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))
	const files = new Set(absent.map(fold))
	const folders = new Set(absent.flatMap((name) => parents(fold(name))))
	return (name: string) => folders.has(fold(name)) || parents(fold(name)).some((part) => files.has(part))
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
	const store = storeOf(workspace)
	const tree = await snapshotCopy(workspace)
	const changed = await compare(store, base, tree)
	const changes = changed.map((change) => ({ ...change, path: folderPath(workspace, change.path) }))
	const here = await compare(store, base, (await snapshotProject(store)).tree)
	const changedHere = new Set(here.map((change) => change.path))
	const isAbsent = absentMatcher(workspace.absent)
	const conflicts: string[] = []
	const plan: { file: string; before?: Buffer; after?: Buffer; mode?: number }[] = []
	for (const { path: name, status } of changed) {
		const file = path.join(repo, name)
		await assertPlainPath(folder, file)
		const before = await readFile(file)
		const after = status === "deleted" ? undefined : await fs.readFile(path.join(root, name))
		if (before && after ? before.equals(after) : before === after) continue
		if (after && isAbsent(name)) {
			const reason = "the project has this file, but it is not checked out here"
			conflicts.push(`${folderPath(workspace, name)} (${reason})`)
			continue
		}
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
export async function unsupportedPath(workspace: AgentWorkspace, file: string) {
	const store = storeOf(workspace)
	const parents = file.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))
	const entries = await projectGit(store, [
		"ls-files",
		"--stage",
		"-z",
		"--",
		...parents.map((name) => `:(literal)${name}`),
	])
	const inSubmodule = entries
		.toString("utf8")
		.split("\0")
		.some((entry) => entry.startsWith("160000 ") && parents.includes(entry.slice(entry.indexOf("\t") + 1)))
	if (inSubmodule) return "This file belongs to a Git submodule, so the change would be lost."
	// A conversion changes what the diff shows, so the user could approve text that they did not see.
	if (/(^|\/)\.gitattributes$/i.test(file)) return "An agent cannot change .gitattributes."
	const gitDir = text(await projectGit(store, ["rev-parse", "--absolute-git-dir"]))
	const names = ["filter", "ident", "working-tree-encoding"]
	const inCopy = [`--git-dir=${gitDir}`, `--work-tree=${workspace.root}`]
	const attributes = (await projectGit(store, [...inCopy, "check-attr", "-z", ...names, "--", file]))
		.toString("utf8")
		.split("\0")
	// Git prints the path, the name and the value of each attribute.
	if (attributes.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset"))
		return "Git converts this file (for example with Git LFS), so an agent cannot change it."
	// Exit code 1 means that Git does not ignore the file.
	const options = { tree: workspace.root, index: copyIndex(workspace) }
	const ignored = await storeGit(store, ["check-ignore", "--quiet", "--", file], options).then(
		() => true,
		(error) => {
			if (error.code !== 1) throw error
			return false
		},
	)
	return ignored ? "Git ignores this file, so the change would be lost." : undefined
}

export async function removeAgentWorkspace(storage: string, workspace: Pick<AgentWorkspace, "id" | "repo" | "root">) {
	const { id, root } = workspace
	// The caller can hold data from a file, so delete only the expected folder.
	if (root !== (await copyRoot(storage, id))) throw new Error("Invalid agent workspace.")
	await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
	await fs.rm(copyIndex(workspace), { force: true })
	await fs.rm(diffFile(storage, id), { force: true })
	await fs.rm(metadataFile(storage, id), { force: true })
}
