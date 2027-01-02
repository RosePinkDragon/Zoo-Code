import os from "node:os"
import path from "node:path"
import fs from "node:fs/promises"

import { inspectWorkspace, type ReadOperation } from "../workspace"

let root: string

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-")))
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

async function write(file: string, content: string) {
	await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
	await fs.writeFile(path.join(root, file), content)
}

const inspect = (operation: ReadOperation, input: object, contextWindow?: number) =>
	inspectWorkspace(root, operation, input, () => true, new AbortController().signal, contextWindow)

const numbered = (count: number, width = 0) =>
	Array.from({ length: count }, (_, i) => `line ${i + 1} ${"x".repeat(width)}`.trim())

/** Reads a file until no notice asks for more. */
async function readAll(file: string, contextWindow?: number) {
	const parts: string[] = []
	for (let offset: number | undefined = 1; offset;) {
		const result: string = await inspect("read_file", { path: file, offset }, contextWindow)
		const notice = /\n\[Lines \d+-\d+(?: of \d+)? shown\. Continue with offset (\d+)\.\]$/.exec(result)
		parts.push(notice ? result.slice(0, notice.index) : result)
		offset = notice ? Number(notice[1]) : undefined
	}
	return parts
}

describe("read_file", () => {
	it("reads a file of 600 lines in one call", async () => {
		const content = numbered(600).join("\n") + "\n"
		await write("file", content)
		expect(await inspect("read_file", { path: "file" })).toBe(content)
	})

	it("returns the requested number of lines and says where to continue", async () => {
		await write("file", numbered(20).join("\n"))
		expect(await inspect("read_file", { path: "file", offset: 3, limit: 2 })).toBe(
			"line 3\nline 4\n[Lines 3-4 of 20 shown. Continue with offset 5.]",
		)
		expect(await inspect("read_file", { path: "file", offset: 99 })).toBe(
			"[No lines at offset 99. The file has 20 lines.]",
		)
	})

	it.each([undefined, 64_000])("gives each line of a long file once (window %s)", async (contextWindow) => {
		const content = numbered(5000, 60).join("\n")
		await write("file", content)
		const parts = await readAll("file", contextWindow)
		expect(parts.length).toBeGreaterThan(2)
		expect(parts.join("\n")).toBe(content)
		const maximum = contextWindow ? contextWindow * 0.3 : 48_000
		expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(maximum)
	})

	it("keeps the smallest limit for a small context window", async () => {
		await write("file", numbered(1000, 60).join("\n"))
		const [first] = await readAll("file", 4000)
		expect(first.length).toBeGreaterThan(7700)
		expect(first.length).toBeLessThanOrEqual(7800)
	})

	it("cuts a single line that is too long and continues after it", async () => {
		await write("file", "start\n" + "y".repeat(60_000) + "\nend")
		const parts = await readAll("file")
		expect(parts).toHaveLength(3)
		expect(parts[1]).toMatch(/^y{48000}\n\[Line 2 is too long\./)
		expect(parts[2]).toBe("end")
	})

	it("says that the rest of a file over 10 MB cannot be read", async () => {
		await write("file", ("z".repeat(9999) + "\n").repeat(1100))
		const last = await inspect("read_file", { path: "file", offset: 1048 })
		expect(last).toContain("[Scan incomplete. The file is larger than 10 MB, so the rest cannot be read.]")
	})
})

describe("search_files", () => {
	const search = (query: string, options: object = {}) => inspect("search_files", { path: ".", query, ...options })

	it("ignores case by default and accepts a regular expression", async () => {
		await write("file", "Alpha\r\nbeta42\r\n")
		expect(await search("ALPHA")).toBe("file:1:Alpha\n")
		expect(await search("ALPHA", { case_sensitive: true })).toBe("")
		expect(await search("^BETA\\d+$", { regex: true })).toBe("file:2:beta42\n")
		expect(await search("beta\\d+")).toBe("")
	})

	it("refuses an invalid and a very slow expression", async () => {
		await write("file", "a".repeat(50) + "!")
		await expect(search("(", { regex: true })).rejects.toThrow("not valid")
		await expect(search("(a+)+$", { regex: true })).rejects.toThrow("too slow")
	})

	it("limits the output by the context window", async () => {
		await write("file", numbered(3000, 60).join("\n"))
		expect((await search("line")).length).toBeGreaterThan(47_000)
		const small = await inspect("search_files", { path: ".", query: "line" }, 4000)
		expect(small.length).toBeLessThan(8000)
		expect(small).toContain("Narrow the path or the query.")
	})

	it("skips build and ignored folders, unless the path is inside one", async () => {
		for (const file of ["src/a", "target/b", "node_modules/c", "src/generated/d", "src/kept/e"])
			await write(file, "needle")
		await write("src/.gitignore", "generated/\n/kept/\n!kept/\n")
		await write("pom.xml", "<project/>")
		const found = await search("needle")
		expect(found).toContain(["src/a", "src/kept/e"].map((file) => path.normalize(file) + ":1:needle\n").join(""))
		expect(found).toMatch(/\n\[Skipped: (node_modules, target|target, node_modules)\. Pass such a path/)
		for (const file of ["target/b", "src/generated/d"])
			expect(await inspect("search_files", { path: path.dirname(file), query: "needle" })).toContain(":1:needle")
		const listed = await inspect("list_files", { path: "src" })
		expect(listed).not.toContain("generated")
		const top = await inspect("list_files", { path: "." })
		expect(top).toContain("src/\n")
		expect(top).not.toContain("target/")
		expect(await inspect("list_files", { path: "src/generated" })).toContain("d")
	})

	it("finds Java packages that are named like build folders", async () => {
		await write("pom.xml", "<project/>")
		const packages = ["build", "dist", "out", "target", "coverage"]
		for (const name of packages) await write(`src/main/java/com/acme/${name}/Port.java`, "needle")
		const found = await inspect("search_files", { path: ".", query: "needle" })
		const listed = await inspect("list_files", { path: "src/main/java/com/acme" })
		for (const name of packages) {
			expect(found).toContain(path.normalize(`src/main/java/com/acme/${name}/Port.java`) + ":1:needle")
			expect(listed).toContain(path.normalize(`src/main/java/com/acme/${name}`) + "/")
		}
		expect(found + listed).not.toContain("[Skipped")
	})

	it("skips the output folders of Maven and Gradle and names them", async () => {
		await write("maven/pom.xml", "<project/>")
		await write("maven/target/App.class", "needle")
		await write("gradle/build.gradle.kts", "")
		await write("gradle/build/App.class", "needle")
		await write("ignored/.gitignore", "out/\n")
		await write("ignored/out/App.class", "needle")
		await write("plain/out/App.java", "needle")
		const found = await inspect("search_files", { path: ".", query: "needle" })
		expect(found).toContain(path.normalize("plain/out/App.java") + ":1:needle")
		expect(found).not.toContain("App.class")
		for (const folder of ["maven/target", "gradle/build", "ignored/out"])
			expect(found).toContain(path.normalize(folder))
		expect(await inspect("list_files", { path: "maven" })).toContain(
			`[Skipped: ${path.normalize("maven/target")}. Pass such a path to look inside.]`,
		)
		for (let i = 1; i < 8; i++) await write(`many/m${i}/node_modules/a`, "needle")
		expect(await inspect("search_files", { path: "many", query: "needle" })).toContain(" and 2 more. Pass")
	})

	it("keeps a denied file denied for read and search", async () => {
		await write("secret", "needle")
		await write("open", "needle")
		const allowed = (file: string) => !file.endsWith("secret")
		const signal = new AbortController().signal
		await expect(inspectWorkspace(root, "read_file", { path: "secret" }, allowed, signal)).rejects.toThrow(
			"Access denied",
		)
		expect(
			await inspectWorkspace(root, "search_files", { path: ".", query: "NEED", regex: true }, allowed, signal),
		).toBe("open:1:needle\n")
	})
})
