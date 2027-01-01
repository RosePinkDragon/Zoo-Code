import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { withFileLock } from "../../utils/fileLock"
import { looksLikeSecret } from "./secrets"

export type MemoryScope = "project" | "general"
export interface Memory {
	/** Comes from the text, so it stays the same when other memories change. */
	id: string
	text: string
}
/** One change. To undo it, exchange `added` and `removed`. */
export interface MemoryChange {
	scope: MemoryScope
	added?: string
	removed?: string
}

export const MAX_MEMORY_LENGTH = 500
/** The limit for one file. Each request sends the memories, so they must stay small for local models. */
export const MAX_MEMORY_TOTAL = 4000

const TITLES = {
	project: "What Zoo remembers about this project",
	general: "What Zoo remembers for all projects",
}
const HELP = 'Each line that starts with "- " is one memory. You can change or delete these lines.'

/** Tells the model what to correct. */
export class MemoryError extends Error {}

const memoryId = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 6)
const oneLine = (text: string) =>
	text
		.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
		.replace(/ {2,}/g, " ")
		.trim()

/** Returns the memory in a line, or undefined for a title, a comment or an empty line. */
const readLine = (line: string) => line.match(/^\s*[-*]\s+(.*\S)/)?.[1]

const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"

/** Both files are outside the project, so they do not get into Git. */
export async function memoryFile(storage: string, cwd: string, scope: MemoryScope) {
	const folder = path.join(storage, "memory")
	if (scope === "general") return path.join(folder, "general.md")
	// The same folder can have different paths, for example through a link or with other capitals on Windows.
	const real = await fs.realpath(cwd).catch(() => path.resolve(cwd))
	const key = process.platform === "win32" ? real.toLowerCase() : real
	const name =
		path
			.basename(real)
			.replace(/[^\w.-]+/g, "_")
			.slice(0, 40) || "project"
	return path.join(folder, `${name}-${createHash("sha256").update(key).digest("hex").slice(0, 12)}.md`)
}

async function readText(file: string) {
	try {
		return (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")
	} catch (error) {
		if (isMissing(error)) return undefined
		throw error
	}
}

const parse = (text: string): Memory[] =>
	text.split(/\r?\n/).flatMap((line) => {
		const memory = readLine(line)
		return memory === undefined ? [] : [{ id: memoryId(oneLine(memory)), text: oneLine(memory) }]
	})

export async function readMemories(storage: string, cwd: string, scope: MemoryScope) {
	return parse((await readText(await memoryFile(storage, cwd, scope))) ?? "")
}

/** Creates the file if it does not exist, so that the user can open it. */
export async function ensureMemoryFile(storage: string, cwd: string, scope: MemoryScope) {
	const file = await memoryFile(storage, cwd, scope)
	await fs.mkdir(path.dirname(file), { recursive: true })
	await fs.writeFile(file, `# ${TITLES[scope]}\n\n${HELP}\n\n`, { flag: "wx" }).catch((error) => {
		if (error.code !== "EEXIST") throw error
	})
	return file
}

/** Replaces the file in one step, so that a crash cannot leave half a file. */
async function replaceFile(file: string, text: string) {
	const temporary = `${file}.${randomUUID()}.tmp`
	try {
		await fs.writeFile(temporary, text)
		for (let attempt = 1; ; attempt++) {
			try {
				return await fs.rename(temporary, file)
			} catch (error) {
				// Windows refuses this while another program reads the file.
				if (attempt === 5) throw error
				await new Promise((resolve) => setTimeout(resolve, attempt * 50))
			}
		}
	} finally {
		await fs.rm(temporary, { force: true })
	}
}

/**
 * Adds, changes or deletes one memory. `remove` is the ID or the text of a memory.
 * Returns undefined if the file already has the wanted content. Other lines of the file do not change.
 */
export async function changeMemory(
	storage: string,
	cwd: string,
	scope: MemoryScope,
	change: { add?: string; remove?: string },
): Promise<MemoryChange | undefined> {
	const added = change.add === undefined ? undefined : oneLine(change.add).replace(/^[-*]\s+/, "")
	if (added === "") throw new MemoryError("The memory is empty.")
	if (added && added.length > MAX_MEMORY_LENGTH)
		throw new MemoryError(`The memory is too long. Use ${MAX_MEMORY_LENGTH} characters or fewer.`)
	if (added && looksLikeSecret(added))
		throw new MemoryError(
			"This looks like a password or a key. Do not save secrets. Save where to find it instead.",
		)

	return withFileLock(await ensureMemoryFile(storage, cwd, scope), async (file) => {
		const source = (await readText(file)) ?? ""
		const end = source.includes("\r\n") ? "\r\n" : "\n"
		const lines = source.split(/\r?\n/)
		const memories = lines.map((line) => {
			const text = readLine(line)
			return text === undefined ? undefined : oneLine(text)
		})
		const known = memories.filter((text) => text !== undefined)
		let removed: string | undefined
		let index = -1
		if (change.remove !== undefined) {
			const wanted = change.remove.trim()
			index = memories.findIndex(
				(text) => text !== undefined && (memoryId(text) === wanted || text === oneLine(wanted)),
			)
			if (index < 0)
				throw new MemoryError(
					`There is no memory "${wanted}". IDs: ${known.map((text) => memoryId(text)).join(", ") || "none"}.`,
				)
			removed = memories[index]
		}
		if (added === removed) return undefined
		const exists = added !== undefined && known.includes(added)
		if (exists && removed === undefined) return undefined
		if (added && !exists) {
			const total = known.reduce((sum, text) => sum + text.length, added.length - (removed?.length ?? 0))
			// A shorter text must be possible when the user made the file too long.
			if (total > MAX_MEMORY_TOTAL && added.length >= (removed?.length ?? 0))
				throw new MemoryError(
					`The memory is full (${MAX_MEMORY_TOTAL} characters). Combine or delete memories that are no longer useful first.`,
				)
		}
		const line = added !== undefined && !exists ? [`- ${added}`] : []
		if (index >= 0) lines.splice(index, 1, ...line)
		else {
			while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
			// Keep an empty line between the help text and the first memory.
			if (lines.length && readLine(lines[lines.length - 1]) === undefined) lines.push("")
			lines.push(...line, "")
		}
		await replaceFile(file, lines.join(end))
		return { scope, ...(added !== undefined && !exists && { added }), ...(removed !== undefined && { removed }) }
	})
}
