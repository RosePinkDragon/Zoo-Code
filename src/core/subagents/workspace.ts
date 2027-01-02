import { getErrorCode } from "../../utils/errorCode"
import path from "node:path"
import fs from "node:fs/promises"
import { constants } from "node:fs"
import vm from "node:vm"
import ignore, { type Ignore } from "ignore"
import { z } from "zod"
import type OpenAI from "openai"

const readOperations = ["list_files", "read_file", "search_files"] as const
const editOperations = ["edit_file", "write_file", "delete_file"] as const
export const readOperationSchema = z.enum(readOperations)
export const editOperationSchema = z.enum(editOperations)
export const operationSchema = z.enum([...readOperations, ...editOperations])
export type ReadOperation = z.infer<typeof readOperationSchema>
export type EditOperation = z.infer<typeof editOperationSchema>
export type Operation = z.infer<typeof operationSchema>
/** An error whose text the model can see. Other errors can contain private paths. */
export class OperationError extends Error {}
/** Bounds one search. The output limit usually stops a search first. */
const MAX_SCANNED_ENTRIES = 10_000
const MIN_OUTPUT = 7800
const MAX_OUTPUT = 48_000
const MAX_LINES = 2000
const SEARCH_FILE_BYTES = 256 * 1024
const READ_FILE_BYTES = 10 * 1024 * 1024
// Time for one file, and for all files of one search.
const REGEX_FILE_MS = 500
const REGEX_SEARCH_MS = 5000
const SKIPPED = new Set(["node_modules", ".gradle"])
// Java packages can have these names too, such as "out" and "target".
const BUILD_FOLDERS = new Set(["target", "build", "dist", "out", ".next", "coverage"])
const BUILD_FILES = [
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"settings.gradle",
	"settings.gradle.kts",
	"package.json",
]
const MAX_NAMED_SKIPS = 5
type Rules = [base: string, rules: Ignore][]
const inputSchema = z
	.object({
		path: z.string().max(1024),
		offset: z.number().int().positive().nullish(),
		query: z.string().min(1).max(256).optional(),
		limit: z.number().int().positive().nullish(),
		regex: z.boolean().nullish(),
		case_sensitive: z.boolean().nullish(),
	})
	.strict()

const text = { type: "string" }
const integer = { type: "integer" }
const flag = { type: "boolean" }
const together = " You can send up to 8 tool calls in one answer. Send calls together to save requests."
const skipped = " Skips .git, node_modules, build output and folders that Git ignores, unless the path is inside one."
const definitions: Record<Operation, [description: string, properties: Record<string, object>, optional?: string[]]> = {
	list_files: ["List one directory." + skipped + together, { path: text }],
	read_file: [
		"Read a text file. One call returns up to 2000 lines, so read a whole file at once. " +
			"If lines are left, continue with the offset in the notice. offset is the first line (from 1), " +
			"limit is the number of lines." +
			together,
		{ path: text, offset: integer, limit: integer },
		["offset", "limit"],
	],
	search_files: [
		"Find text below a directory, ignoring case. Set regex to true for a JavaScript regular expression." +
			skipped +
			together,
		{ path: text, query: text, regex: flag, case_sensitive: flag },
		["regex", "case_sensitive"],
	],
	edit_file: [
		"Replace one piece of text in a file. Read the file first. old_string must be exact and occur once.",
		{ path: text, old_string: text, new_string: text },
	],
	write_file: [
		"Create a file, or replace all of its content. Use edit_file to change a part of a file.",
		{ path: text, content: text },
	],
	delete_file: ["Delete one file.", { path: text }],
}

export function workspaceTools(allowed: Operation[]): OpenAI.Chat.ChatCompletionFunctionTool[] {
	return allowed.map((name) => {
		const [description, properties, optional] = definitions[name]
		const required = Object.keys(properties).filter((key) => !optional?.includes(key))
		return {
			type: "function",
			function: {
				name,
				description,
				parameters: { type: "object", properties, required, additionalProperties: false },
			},
		}
	})
}

export async function inspectWorkspace(
	cwd: string,
	operation: ReadOperation,
	input: unknown,
	allowed: (file: string, root: string) => boolean,
	signal: AbortSignal,
	contextWindow?: number,
	/** The part of one answer that this result can use, in characters. */
	share?: number,
) {
	const parsed = inputSchema.parse(input)
	const { path: requested, query } = parsed
	const offset = parsed.offset ?? 1
	// One result takes at most about 10% of the context window, at 3 characters per token.
	const alone = Math.max(MIN_OUTPUT, Math.min(MAX_OUTPUT, Math.floor((contextWindow ?? Infinity) * 0.3)))
	const maxOutput = Math.min(alone, share ?? Infinity)
	const root = await fs.realpath(cwd)
	const contained = (file: string) => {
		const relative = path.relative(root, file)
		if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return false
		return !relative.split(path.sep).some((segment) => segment.toLowerCase() === ".git")
	}
	const check = async (file: string) => {
		signal.throwIfAborted()
		if (!contained(file) || !allowed(file, root)) return false
		const real = await fs.realpath(file)
		return real === file && contained(real) && allowed(real, root)
	}
	const target = path.resolve(root, requested)
	if (!(await check(target))) throw new Error("Access denied.")
	let incomplete = false
	const notice = "\n[Scan incomplete. Some files are larger than 256 KB and were searched only in part.]"
	const read = async (file: string, maxBytes = SEARCH_FILE_BYTES) => {
		const expected = await fs.lstat(file, { bigint: true })
		if (!expected.isFile()) return ""
		const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
		try {
			signal.throwIfAborted()
			// A parent directory can be replaced during open and restored before check().
			// Match the descriptor to the approved file on both sides of the open.
			const stat = await handle.stat({ bigint: true })
			const current = await fs.lstat(file, { bigint: true })
			if (
				!stat.isFile() ||
				stat.ino === 0n ||
				[expected, current].some((entry) => entry.dev !== stat.dev || entry.ino !== stat.ino) ||
				!(await check(file))
			)
				throw new Error("Access denied.")
			const buffer = Buffer.alloc(Math.min(Number(stat.size), maxBytes))
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
			if (bytesRead < stat.size) incomplete = true
			const bytes = buffer.subarray(0, bytesRead)
			return bytes.includes(0) ? "" : bytes.toString("utf8")
		} finally {
			await handle.close()
		}
	}
	if (operation === "read_file") {
		const lines = (await read(target, READ_FILE_BYTES)).split("\n")
		// The last piece is a part of a line, or the empty text after the last line break.
		const last = lines.length > 1 && (incomplete || lines.at(-1) === "") ? lines.pop() : undefined
		const total = lines.length
		const unread = "The file is larger than 10 MB, so the rest cannot be read."
		if (offset > total)
			return `[No lines at offset ${offset}. ${incomplete ? unread : `The file has ${total} lines.`}]`
		const stop = Math.min(total, offset - 1 + Math.min(parsed.limit ?? MAX_LINES, MAX_LINES))
		let end = offset - 1
		let size = -1
		while (end < stop && size + lines[end].length + 1 <= maxOutput) size += lines[end++].length + 1
		const notes: string[] = []
		let result = lines.slice(offset - 1, end).join("\n")
		if (end === offset - 1) {
			// Alone, this line can fit, so do not cut it here.
			if (maxOutput < alone)
				return `[Line ${offset} does not fit next to the other results. Continue with offset ${offset} in an answer with fewer tool calls.]`
			result = lines[end++].slice(0, maxOutput)
			notes.push(
				`[Line ${offset} is too long. Only its first ${maxOutput} characters are shown. The rest cannot be read.]`,
			)
		}
		if (end < total) {
			const of = incomplete ? "" : ` of ${total}`
			notes.push(`[Lines ${offset}-${end}${of} shown. Continue with offset ${end + 1}.]`)
		} else if (incomplete) notes.push(`[Scan incomplete. ${unread}]`)
		else if (last === "" && !notes.length) result += "\n"
		return [result, ...notes].join("\n")
	}
	let find: (lines: string[]) => number[] = () => []
	if (operation === "search_files") {
		if (!query) throw new OperationError("Supply a search query.")
		const flags = parsed.case_sensitive ? "" : "i"
		if (parsed.regex) {
			// The time limit of a script also stops a regular expression that backtracks too much.
			const context = vm.createContext({})
			try {
				context.pattern = new RegExp(query, flags)
			} catch {
				throw new OperationError("This regular expression is not valid.")
			}
			const script = new vm.Script("lines.flatMap((line, i) => (pattern.test(line) ? [i] : []))")
			const tooSlow = "The regular expression is too slow. Use a simpler one or a narrower path."
			let time = REGEX_SEARCH_MS
			find = (lines) => {
				if (time <= 0) throw new OperationError(tooSlow)
				context.lines = lines
				const started = Date.now()
				try {
					return script.runInContext(context, { timeout: Math.min(REGEX_FILE_MS, time) })
				} catch (error) {
					if (getErrorCode(error) === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new OperationError(tooSlow)
					throw error
				} finally {
					time -= Date.now() - started
				}
			}
		} else {
			const fold = (value: string) => (flags ? value.toLowerCase() : value)
			const wanted = fold(query)
			find = (lines) => lines.flatMap((line, i) => (fold(line).includes(wanted) ? [i] : []))
		}
	}
	/** Adds the .gitignore rules of a directory. It reads the file only; it does not run Git. */
	const addRules = async (rules: Rules, directory: string): Promise<Rules> => {
		const file = path.join(directory, ".gitignore")
		try {
			if (await check(file)) return [...rules, [directory, ignore().add(await read(file))]]
		} catch (error) {
			const code = getErrorCode(error)
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error
		}
		return rules
	}
	const ignored = (rules: Rules, directory: string) =>
		rules.reduce((result, [base, rule]) => {
			const match = rule.test(path.relative(base, directory).split(path.sep).join("/") + "/")
			return match.ignored || (result && !match.unignored)
		}, false)
	// A requested path inside an ignored folder turns the Git rules off.
	let useGit = true
	let targetRules: Rules = []
	let parent = root
	for (const segment of path.relative(root, target).split(path.sep).filter(Boolean)) {
		targetRules = await addRules(targetRules, parent)
		parent = path.join(parent, segment)
		if (ignored(targetRules, parent)) {
			useGit = false
			targetRules = []
			break
		}
	}
	const hasBuildFile = async (directory: string) => {
		const found = BUILD_FILES.map((name) =>
			fs.lstat(path.join(directory, name)).then(
				() => true,
				() => false,
			),
		)
		return (await Promise.all(found)).includes(true)
	}
	const skippedByName = async (directory: string, name: string, rules: Rules) => {
		if (SKIPPED.has(name)) return true
		if (!BUILD_FOLDERS.has(name) || path.relative(root, directory).split(path.sep).includes("src")) return false
		return ignored(rules, path.join(directory, name)) || (await hasBuildFile(directory))
	}
	const directories: [string, Rules][] = [[target, targetRules]]
	let output = ""
	const skips: string[] = []
	const skipNote = () => {
		if (!skips.length) return ""
		const more = skips.length - MAX_NAMED_SKIPS
		const names = skips.slice(0, MAX_NAMED_SKIPS).join(", ") + (more > 0 ? ` and ${more} more` : "")
		return `\n[Skipped: ${names}. Pass such a path to look inside.]`
	}
	const limited = () => output + "\n[Limit reached. The result is cut. Narrow the path or the query.]" + skipNote()
	const add = (line: string) => {
		if (output.length + line.length > maxOutput) return false
		output += line + "\n"
		return true
	}
	let remaining = MAX_SCANNED_ENTRIES
	while (directories.length) {
		const [directory, inherited] = directories.shift()!
		try {
			if (!(await check(directory))) continue
			const rules = useGit ? await addRules(inherited, directory) : inherited
			for await (const entry of await fs.opendir(directory)) {
				signal.throwIfAborted()
				if (--remaining < 0) return limited()
				if (entry.isSymbolicLink()) continue
				const absolute = path.join(directory, entry.name)
				if (entry.isDirectory()) {
					if (await skippedByName(directory, entry.name, rules)) {
						if (await check(absolute)) skips.push(path.relative(root, absolute))
						continue
					}
					if (ignored(rules, absolute)) continue
				}
				try {
					if (!(await check(absolute))) continue
					const relative = path.relative(root, absolute)
					if (operation === "list_files") {
						if (!add(relative + (entry.isDirectory() ? "/" : ""))) return limited()
					} else if (entry.isDirectory()) directories.push([absolute, rules])
					else if (entry.isFile()) {
						const lines = (await read(absolute)).split(/\r?\n/)
						if (lines.at(-1) === "") lines.pop()
						for (const i of find(lines)) {
							if (!add(relative + ":" + (i + 1) + ":" + lines[i].slice(0, 300))) return limited()
						}
					}
				} catch (error) {
					if (getErrorCode(error) !== "ENOENT") throw error
				}
			}
		} catch (error) {
			if (directory === target || getErrorCode(error) !== "ENOENT") throw error
		}
	}
	return output + (incomplete ? notice : "") + skipNote()
}
