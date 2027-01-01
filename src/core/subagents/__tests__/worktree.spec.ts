import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
	agentChanges,
	agentDiff,
	agentFolder,
	applyAgentChanges,
	createAgentWorkspace,
	openAgentWorkspace,
	removeAgentWorkspace,
} from "../worktree"

const id = "0a1b2c3d-1111-4111-8111-111111111111"
const lines = (...changed: [number, string][]) => {
	const all = Array.from({ length: 12 }, (_, i) => `line ${i}`)
	for (const [i, text] of changed) all[i] = text
	return all.join("\n") + "\n"
}

describe("agent workspaces", () => {
	let directory: string
	let repo: string
	let storage: string
	const git = (...args: string[]) => {
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
		return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
			cwd: repo,
			env,
			encoding: "utf8",
		})
	}
	const put = async (root: string, file: string, text: string) => {
		await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
		await fs.writeFile(path.join(root, file), text)
	}
	const get = (file: string, root = repo) => fs.readFile(path.join(root, file), "utf8")

	beforeEach(async () => {
		directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo worktree-")))
		repo = path.join(directory, "my project")
		storage = path.join(directory, "storage")
		await fs.mkdir(repo)
		git("init", "-q")
		await put(repo, ".gitignore", "secret.env\n")
		await put(repo, "a.txt", lines())
		await put(repo, "app/b.txt", "b\n")
		git("add", "-A")
		git("commit", "-qm", "first")
	})
	afterEach(() => fs.rm(directory, { recursive: true, force: true }))

	it("copies uncommitted work without changing the repository of the user", async () => {
		await put(repo, "a.txt", "staged\n")
		git("add", "a.txt")
		await put(repo, "a.txt", "edited\n")
		await put(repo, "new.txt", "untracked\n")
		await put(repo, "secret.env", "password\n")
		await put(repo, ".git/hooks/post-checkout", `#!/bin/sh\ntouch "${directory}/hook-ran"\n`)
		await fs.chmod(path.join(repo, ".git/hooks/post-checkout"), 0o755)
		const state = () => [git("status", "--porcelain"), git("diff", "--cached"), git("branch", "-a"), git("log")]
		const before = state()
		const workspace = await createAgentWorkspace(storage, repo, id)
		expect(state()).toEqual(before)
		expect(await get("a.txt", workspace.root)).toBe("edited\n")
		expect(await get("new.txt", workspace.root)).toBe("untracked\n")
		await expect(get("secret.env", workspace.root)).rejects.toThrow("ENOENT")
		await expect(fs.access(path.join(directory, "hook-ran"))).rejects.toThrow("ENOENT")
		expect(await agentChanges(workspace)).toEqual([])
	})

	it("brings changes back and keeps what the user changed in the meantime", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "a.txt", lines([1, "agent"]))
		await put(workspace.root, "docs/é new.txt", "new\n")
		await fs.rm(path.join(workspace.root, "app/b.txt"))
		await put(repo, "a.txt", lines([10, "user"]))
		await put(repo, "user.txt", "user\n")
		const changes = [
			{ path: "a.txt", status: "modified" },
			{ path: "app/b.txt", status: "deleted" },
			{ path: "docs/é new.txt", status: "added" },
		]
		expect(await agentChanges(workspace)).toEqual(changes)
		expect(await agentDiff(workspace)).toContain("+agent")
		expect(await get("a.txt")).not.toContain("agent")

		expect(await applyAgentChanges(storage, workspace)).toEqual({ changes, conflicts: [] })
		expect(await get("a.txt")).toBe(lines([1, "agent"], [10, "user"]))
		expect(await get("docs/é new.txt")).toBe("new\n")
		expect(await get("user.txt")).toBe("user\n")
		await expect(get("app/b.txt")).rejects.toThrow("ENOENT")
		expect(git("diff", "--cached")).toBe("")

		// A follow-up brings only its new changes.
		await put(workspace.root, "a.txt", lines([1, "agent"], [3, "again"]))
		const reopened = await openAgentWorkspace(storage, id)
		expect(reopened).toEqual(workspace)
		const second = await applyAgentChanges(storage, reopened!)
		expect(second).toEqual({ changes: [{ path: "a.txt", status: "modified" }], conflicts: [] })
		expect(await get("a.txt")).toBe(lines([1, "agent"], [3, "again"], [10, "user"]))
	})

	it("changes nothing when one file has a conflict", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "a.txt", lines([1, "agent"]))
		await put(workspace.root, "app/b.txt", "agent\n")
		await put(workspace.root, "app/c.txt", "agent\n")
		await put(repo, "a.txt", lines([1, "user"]))
		await put(repo, "app/c.txt", "user\n")
		expect((await applyAgentChanges(storage, workspace)).conflicts).toEqual(["a.txt", "app/c.txt"])
		expect(await get("a.txt")).toBe(lines([1, "user"]))
		expect(await get("app/b.txt")).toBe("b\n")
		expect(await get("app/c.txt")).toBe("user\n")
	})

	it("does not overwrite an ignored file and does not follow a link", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, ".gitignore", "")
		await put(workspace.root, "secret.env", "agent\n")
		await put(repo, "secret.env", "password\n")
		expect((await applyAgentChanges(storage, workspace)).conflicts).toEqual(["secret.env"])
		expect(await get("secret.env")).toBe("password\n")

		await fs.rm(path.join(workspace.root, "secret.env"))
		await put(workspace.root, "app/new.txt", "agent\n")
		await fs.rename(path.join(repo, "app"), path.join(directory, "outside"))
		await fs.symlink(path.join(directory, "outside"), path.join(repo, "app"))
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow("symbolic link")
		expect(await fs.readdir(path.join(directory, "outside"))).toEqual(["b.txt"])
	})

	it("restores all files when a write fails", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "a.txt", "agent\n")
		await put(workspace.root, "app/b.txt", "agent\n")
		const writeFile = fs.writeFile
		const spy = vi.spyOn(fs, "writeFile").mockImplementation(async (file, ...rest) => {
			if (file === path.join(repo, "app/b.txt") && String(rest[0]) === "agent\n") throw new Error("disk full")
			return writeFile(file, ...rest)
		})
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow("disk full")
		spy.mockRestore()
		expect(await get("a.txt")).toBe(lines())
		expect(await get("app/b.txt")).toBe("b\n")
	})

	it("merges files with Windows line endings", async () => {
		git("config", "core.autocrlf", "true")
		const crlf = (text: string) => text.replaceAll("\n", "\r\n")
		await put(repo, "a.txt", crlf(lines()))
		const workspace = await createAgentWorkspace(storage, repo, id)
		expect(await get("a.txt", workspace.root)).toBe(crlf(lines()))
		await put(workspace.root, "a.txt", crlf(lines([1, "agent"])))
		await put(repo, "a.txt", crlf(lines([10, "user"])))
		expect((await applyAgentChanges(storage, workspace)).conflicts).toEqual([])
		expect(await get("a.txt")).toBe(crlf(lines([1, "agent"], [10, "user"])))
	})

	it("uses the open folder below the repository root and rejects changes outside it", async () => {
		const workspace = await createAgentWorkspace(storage, path.join(repo, "app"), id)
		expect(await get("b.txt", agentFolder(workspace))).toBe("b\n")
		await put(workspace.root, "a.txt", "agent\n")
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow("outside the workspace")
		expect(await get("a.txt")).toBe(lines())
	})

	it("removes only its own copy", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await expect(removeAgentWorkspace(storage, { ...workspace, root: repo })).rejects.toThrow("Invalid")
		await put(workspace.root, "a.txt", "agent\n")
		await removeAgentWorkspace(storage, workspace)
		expect(await get("a.txt")).toBe(lines())
		expect(await fs.readdir(storage)).toEqual([])
		expect(git("worktree", "list").trim().split("\n")).toHaveLength(1)
		expect(await openAgentWorkspace(storage, id)).toBeUndefined()
	})

	it("explains that a folder without Git cannot have a copy", async () => {
		await expect(createAgentWorkspace(storage, directory, id)).rejects.toThrow("needs a Git repository")
	})
})
