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
	removeOldWorkspaces,
	unsupportedPath,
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

	it("deletes only copies that are old and not used", async () => {
		const other = "22222222-2222-4222-8222-222222222222"
		const old = await createAgentWorkspace(storage, repo, id)
		const used = await createAgentWorkspace(storage, repo, other)
		const longAgo = new Date(Date.now() - 10_000)
		for (const name of [id, other]) await fs.utimes(path.join(storage, `${name}.json`), longAgo, longAgo)
		await openAgentWorkspace(storage, other)
		await removeOldWorkspaces(storage, 5000)
		await expect(fs.access(old.root)).rejects.toThrow("ENOENT")
		await fs.access(used.root)
		expect(await openAgentWorkspace(storage, id)).toBeUndefined()
		await removeOldWorkspaces(path.join(directory, "missing"), 0)
	})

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

	it.each([".githooks", ".git/hooks"])("runs no hook of %s for a copy", async (hooks) => {
		const hook = `${hooks}/post-index-change`
		const marker = path.join(directory, "hook-ran").split(path.sep).join("/")
		const writesMarker = `#!/bin/sh\ntouch "${marker}"\n`
		await put(repo, hook, "#!/bin/sh\n")
		await fs.chmod(path.join(repo, hook), 0o755)
		if (hooks === ".githooks") {
			git("add", "-A")
			git("commit", "-qm", "hooks")
			git("config", "core.hooksPath", hooks)
		} else await put(repo, hook, writesMarker)
		const workspace = await createAgentWorkspace(storage, repo, id)
		// The agent can edit only the hook that is a file of the project.
		if (hooks === ".githooks") await put(workspace.root, hook, writesMarker)
		await put(workspace.root, "a.txt", "agent\n")
		await agentDiff(workspace)
		await agentChanges(workspace)
		await expect(fs.access(marker)).rejects.toThrow("ENOENT")
	})

	// The filter runs a script of the project, which the agent can edit.
	const useScriptFilter = async () => {
		await put(repo, ".gitattributes", "*.dat filter=x\n")
		await put(repo, "filter.sh", "cat\n")
		git("add", "-A")
		git("commit", "-qm", "filter")
	}

	it("refuses a copy when a filter can run a file of the project", async () => {
		await useScriptFilter()
		git("config", "filter.x.clean", "sh filter.sh")
		await expect(createAgentWorkspace(storage, repo, id)).rejects.toThrow('(filter "x")')
	})

	it("does not run a filter that is added after the copy was made", async () => {
		await useScriptFilter()
		const marker = path.join(directory, "filter-ran").split(path.sep).join("/")
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "filter.sh", `touch "${marker}"\ncat\n`)
		await put(workspace.root, "new.dat", "x\n")
		git("config", "filter.x.clean", "sh filter.sh")
		await expect(agentChanges(workspace)).rejects.toThrow('(filter "x")')
		await expect(agentDiff(workspace)).rejects.toThrow('(filter "x")')
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow('(filter "x")')
		await expect(fs.access(marker)).rejects.toThrow("ENOENT")
	})

	it("accepts the Git LFS filters and empty commands", async () => {
		git("config", "filter.lfs.clean", "git-lfs clean -- %f")
		git("config", "filter.lfs.smudge", "git-lfs smudge --skip -- %f")
		git("config", "filter.lfs.process", "git-lfs filter-process")
		git("config", "filter.off.clean", "")
		await expect(createAgentWorkspace(storage, repo, id)).resolves.toMatchObject({ id })
	})

	it.each([
		["filter.lfs.clean", "git-lfs clean -- %f; sh x.sh", '(filter "lfs")'],
		["hook.check.command", "sh check.sh", '(hook "check")'],
	])("refuses the setting %s with another command", async (key, command, name) => {
		git("config", key, command)
		await expect(createAgentWorkspace(storage, repo, id)).rejects.toThrow(name)
	})

	it("reads mixed line endings also with a strict safecrlf setting", async () => {
		git("config", "core.autocrlf", "true")
		git("config", "core.safecrlf", "true")
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "mixed.txt", "one\r\ntwo\n")
		expect(await agentChanges(workspace)).toEqual([{ path: "mixed.txt", status: "added" }])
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
		await put(agentFolder(workspace), "b.txt", "agent\n")
		expect(await agentChanges(workspace)).toEqual([{ path: "b.txt", status: "modified" }])
		await put(workspace.root, "a.txt", "agent\n")
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow("outside the workspace")
		expect(await get("a.txt")).toBe(lines())
	})

	it("sees an edit with the same size and time as the indexed file", async () => {
		const time = Math.floor(Date.now() / 1000) - 5
		const touch = (file: string) => fs.utimes(path.join(repo, file), time, time)
		git("config", "core.trustctime", "false")
		await put(repo, "a.txt", "old\n")
		await touch("a.txt")
		git("add", "a.txt")
		await touch(".git/index")
		await put(repo, "a.txt", "new\n")
		await touch("a.txt")
		const workspace = await createAgentWorkspace(storage, repo, id)
		expect(await get("a.txt", workspace.root)).toBe("new\n")
	})

	it("restores the other files when a new folder has the name of a file", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "a.txt", "agent\n")
		await put(workspace.root, "docs/n.txt", "agent\n")
		await put(repo, "docs", "user\n")
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow()
		expect(await get("a.txt")).toBe(lines())
		expect(await get("docs")).toBe("user\n")
	})

	it("restores the mode of a deleted script", async () => {
		await put(repo, "a-run.sh", "echo\n")
		await fs.chmod(path.join(repo, "a-run.sh"), 0o755)
		const workspace = await createAgentWorkspace(storage, repo, id)
		await fs.rm(path.join(workspace.root, "a-run.sh"))
		await put(workspace.root, "docs/n.txt", "agent\n")
		await put(repo, "docs", "user\n")
		await expect(applyAgentChanges(storage, workspace)).rejects.toThrow()
		expect((await fs.stat(path.join(repo, "a-run.sh"))).mode & 0o777).toBe(0o755)
	})

	it("merges the changes of two agents that finish together", async () => {
		const first = await createAgentWorkspace(storage, repo, id)
		const second = await createAgentWorkspace(storage, repo, "1a1b2c3d-1111-4111-8111-111111111111")
		await put(first.root, "a.txt", lines([1, "first"]))
		await put(second.root, "a.txt", lines([10, "second"]))
		const results = await Promise.all([first, second].map((agent) => applyAgentChanges(storage, agent)))
		expect(results.flatMap(({ conflicts }) => conflicts)).toEqual([])
		expect(await get("a.txt")).toBe(lines([1, "first"], [10, "second"]))
	})

	it("continues after Git deletes unused objects", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "a.txt", lines([1, "agent"]))
		await applyAgentChanges(storage, workspace)
		git("gc", "-q", "--prune=now")
		await put(workspace.root, "a.txt", lines([1, "agent"], [3, "again"]))
		await put(repo, "a.txt", lines([1, "agent"], [10, "user"]))
		await applyAgentChanges(storage, workspace)
		expect(await get("a.txt")).toBe(lines([1, "agent"], [3, "again"], [10, "user"]))
	})

	it("skips nested repositories and keeps files outside a sparse checkout", async () => {
		git("init", "-q", "empty [nested]")
		git("sparse-checkout", "set", "docs")
		await put(repo, "app/extra.txt", "extra\n")
		const workspace = await createAgentWorkspace(storage, repo, id)
		expect(await agentChanges(workspace)).toEqual([])
		expect(git("ls-tree", "-r", "--name-only", workspace.base).trim().split("\n")).toEqual([
			".gitignore",
			"a.txt",
			"app/b.txt",
			"app/extra.txt",
		])
	})

	it("reports an edit outside a sparse checkout", async () => {
		git("sparse-checkout", "set", "docs")
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "app/b.txt", "agent\n")
		const { changes, conflicts } = await applyAgentChanges(storage, workspace)
		expect(changes).toEqual([{ path: "app/b.txt", status: "modified" }])
		// The workspace does not contain this file, so the user has to decide.
		expect(conflicts).toEqual(["app/b.txt"])
	})

	it.each(["--skip-worktree", "--assume-unchanged"])("keeps user edits in a file marked with %s", async (flag) => {
		git("update-index", flag, "app/b.txt", "a.txt")
		await put(repo, "a.txt", "before\n")
		const workspace = await createAgentWorkspace(storage, repo, id)
		expect(await get("a.txt", workspace.root)).toBe("before\n")
		await put(workspace.root, "app/b.txt", "agent\n")
		await put(repo, "app/b.txt", "user\n")
		expect((await applyAgentChanges(storage, workspace)).conflicts).toEqual(["app/b.txt"])
		expect(await get("app/b.txt")).toBe("user\n")
		expect(git("ls-files", "-v", "app/b.txt")).toMatch(flag === "--skip-worktree" ? /^S / : /^h /)
	})

	it("names the files that cannot come back", async () => {
		await fs.mkdir(path.join(repo, "module"))
		git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},module`)
		const workspace = await createAgentWorkspace(storage, repo, id)
		expect(await unsupportedPath(workspace, "secret.env")).toContain("ignores")
		expect(await unsupportedPath(workspace, "module/x.txt")).toContain("submodule")
		expect(await unsupportedPath(workspace, "app/new.txt")).toBeUndefined()
		await put(
			workspace.root,
			"app/.gitattributes",
			"*.bin filter=lfs\n*.sh ident\n*.txt working-tree-encoding=UTF-16\n*.ts text eol=lf\n",
		)
		for (const file of ["app/new.bin", "app/run.sh", "app/b.txt"])
			expect(await unsupportedPath(workspace, file)).toContain("converts")
		expect(await unsupportedPath(workspace, "app/new.ts")).toBeUndefined()
		expect(await unsupportedPath(workspace, "app/.GitAttributes")).toContain(".gitattributes")
	})

	it("does not replace or delete an existing copy", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await put(workspace.root, "a.txt", "agent\n")
		await expect(createAgentWorkspace(storage, repo, id)).rejects.toThrow("already has a copy")
		expect(await get("a.txt", workspace.root)).toBe("agent\n")
	})

	it("removes only its own copy", async () => {
		const workspace = await createAgentWorkspace(storage, repo, id)
		await expect(removeAgentWorkspace(storage, { ...workspace, root: repo })).rejects.toThrow("Invalid")
		await expect(removeAgentWorkspace(storage, { ...workspace, id: "..", root: directory })).rejects.toThrow()
		// The user can have a copy on a drive that is not connected now.
		git("worktree", "add", "-q", "--detach", path.join(directory, "usb"))
		await fs.rename(path.join(directory, "usb"), path.join(directory, "gone"))
		await fs.rm(path.join(workspace.root, ".git"))
		await removeAgentWorkspace(storage, workspace)
		expect(await get("a.txt")).toBe(lines())
		expect(await fs.readdir(storage)).toEqual([])
		expect(git("worktree", "list").match(/zoo worktree-.*(usb|storage)/g)).toEqual([expect.stringContaining("usb")])
		expect(await openAgentWorkspace(storage, id)).toBeUndefined()
	})

	it("explains that a folder without Git cannot have a copy", async () => {
		await expect(createAgentWorkspace(storage, directory, id)).rejects.toThrow("needs a Git repository")
	})

	it("explains that Git is not installed", async () => {
		vi.stubEnv("PATH", path.join(directory, "empty"))
		try {
			await expect(createAgentWorkspace(storage, repo, id)).rejects.toThrow("Git is not installed")
		} finally {
			vi.unstubAllEnvs()
		}
	})

	// Only the administrator can give a folder to another owner.
	it.skipIf(process.getuid?.() !== 0)("explains that another user owns the folder", async () => {
		for (const folder of [repo, path.join(repo, ".git")]) await fs.chown(folder, 65534, 65534)
		await expect(createAgentWorkspace(storage, repo, id)).rejects.toThrow("safe.directory")
	})
})
