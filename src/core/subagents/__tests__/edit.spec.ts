import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { editWorkspace } from "../edit"
import { createAgentWorkspace, type AgentWorkspace } from "../worktree"

describe("editWorkspace", () => {
	let directory: string
	let workspace: AgentWorkspace
	const signal = new AbortController().signal
	const inCopy = (file: string) => path.join(workspace.root, file)
	const change = (path: string, old_string: string, new_string: string) =>
		editWorkspace(workspace, "edit_file", { path, old_string, new_string }, () => {}, signal)
	const write = (path: string, check = () => {}) =>
		editWorkspace(workspace, "write_file", { path, content: "new" }, check, signal)

	beforeEach(async () => {
		directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-edit-")))
		const repo = path.join(directory, "repo")
		await fs.mkdir(repo)
		await fs.writeFile(path.join(repo, "a.txt"), "one\r\ntwo\r\ntwo\r\n")
		await fs.writeFile(path.join(repo, "latin.txt"), Buffer.from([0x61, 0xe9]))
		await fs.writeFile(path.join(repo, ".gitignore"), "dist\n")
		await fs.symlink(directory, path.join(repo, "link"))
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
		execFileSync("git", ["init", "-q"], { cwd: repo, env })
		workspace = await createAgentWorkspace(
			path.join(directory, "storage"),
			repo,
			"0a1b2c3d-1111-4111-8111-111111111111",
		)
	})
	afterEach(() => fs.rm(directory, { recursive: true, force: true }))

	it("keeps Windows line endings and special replacement patterns", async () => {
		expect(await change("a.txt", "one\ntwo", "1 $& $1\n2")).toBe("Changed a.txt.")
		expect(await fs.readFile(inCopy("a.txt"), "utf8")).toBe("1 $& $1\r\n2\r\ntwo\r\n")
	})

	it("keeps the line endings and the byte order mark of a file", async () => {
		await change("a.txt", "one", "one\nand a half")
		expect(await fs.readFile(inCopy("a.txt"), "utf8")).toBe("one\r\nand a half\r\ntwo\r\ntwo\r\n")
		await fs.writeFile(inCopy("a.txt"), "\uFEFFone\r\n")
		await editWorkspace(workspace, "write_file", { path: "a.txt", content: "1\n2\n" }, () => {}, signal)
		expect(await fs.readFile(inCopy("a.txt"), "utf8")).toBe("\uFEFF1\r\n2\r\n")
		await fs.writeFile(inCopy("a.txt"), "mixed\r\nlines\n")
		await change("a.txt", "lines\n", "lines\nmore\n")
		expect(await fs.readFile(inCopy("a.txt"), "utf8")).toBe("mixed\r\nlines\nmore\n")
		await fs.writeFile(inCopy("a.txt"), "one\r\ntwo\r\nlast\n")
		await change("a.txt", "one\ntwo", "1\n2")
		expect(await fs.readFile(inCopy("a.txt"), "utf8")).toBe("1\r\n2\r\nlast\n")
	})

	it("denies names that Windows treats in a special way", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32")
		for (const name of ["NUL", "src/con.txt", "a.txt:stream", "a.txt.", "COM1"])
			await expect(write(name)).rejects.toThrow("Access denied")
		platform.mockRestore()
		expect(await write("console.ts")).toBe("Created console.ts.")
	})

	it("explains why an edit does not fit", async () => {
		await expect(change("a.txt", "three", "x")).rejects.toThrow("not in the file")
		await expect(change("a.txt", "two", "x")).rejects.toThrow("more than once")
		await expect(change("latin.txt", "a", "x")).rejects.toThrow("not UTF-8")
		await expect(change("none.txt", "a", "x")).rejects.toThrow("does not exist")
		await expect(editWorkspace(workspace, "edit_file", { path: "a.txt" }, () => {}, signal)).rejects.toThrow(
			"old_string, new_string",
		)
	})

	it("creates, replaces and deletes files", async () => {
		expect(await write("x/y/new.txt")).toBe("Created x/y/new.txt.")
		expect(await write(inCopy("x/y/new.txt"))).toBe("Replaced x/y/new.txt.")
		const remove = (file: string) => editWorkspace(workspace, "delete_file", { path: file }, () => {}, signal)
		expect(await remove("x/y/new.txt")).toBe("Deleted x/y/new.txt.")
		await expect(remove("x/y")).rejects.toThrow("not a file")
		await expect(write("dist/app.js")).rejects.toThrow("Git ignores")
	})

	it.each([
		"../out.txt",
		"/etc/out.txt",
		".",
		".git",
		".git/config",
		"x/.GIT/config",
		".git./config",
		"link/out.txt",
	])("denies the path %s", async (file) => {
		await expect(write(file)).rejects.toThrow("Access denied")
		expect((await fs.readdir(directory)).sort()).toEqual(["repo", "storage", "storage-git"])
	})

	it("asks the caller before it changes a file", async () => {
		const check = () => {
			throw new Error("blocked")
		}
		await expect(write("new.txt", check)).rejects.toThrow("blocked")
		await expect(fs.access(inCopy("new.txt"))).rejects.toThrow("ENOENT")
	})
})
