import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { looksLikeSecret } from "../secrets"
import {
	changeMemory,
	ensureMemoryFile,
	MAX_MEMORY_TOTAL,
	memoryFile,
	readMemories,
	undoMemory,
	type MemoryScope,
} from "../store"

describe("memory store", () => {
	let directory: string
	let storage: string
	let cwd: string
	beforeEach(async () => {
		directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zoo-memory-")))
		storage = path.join(directory, "storage")
		cwd = path.join(directory, "My project!")
		await fs.mkdir(cwd)
	})
	afterEach(() => fs.rm(directory, { recursive: true, force: true }))
	const change = (values: { add?: string; remove?: string }, scope: MemoryScope = "project", folder = cwd) =>
		changeMemory(storage, folder, scope, values)
	const texts = async (scope: MemoryScope = "project", folder = cwd) =>
		(await readMemories(storage, folder, scope)).map(({ text }) => text)

	it("keeps separate memories for each project and for all projects", async () => {
		const other = path.join(directory, "other")
		await fs.mkdir(other)
		expect(await texts()).toEqual([])
		await change({ add: "Tests run with mvn -q test" })
		await change({ add: "Answer in short sentences" }, "general")
		expect(await texts()).toEqual(["Tests run with mvn -q test"])
		expect(await texts("project", other)).toEqual([])
		expect(await texts("general", other)).toEqual(["Answer in short sentences"])
		expect(await fs.readdir(cwd)).toEqual([])
		expect(path.basename(await memoryFile(storage, cwd, "project"))).toMatch(/^My_project_-[0-9a-f]{12}\.md$/)
	})

	it("finds the same project through a link", async () => {
		const link = path.join(directory, "link")
		await fs.symlink(cwd, link, "junction")
		expect(await memoryFile(storage, link, "project")).toBe(await memoryFile(storage, cwd, "project"))
	})

	it("adds, changes and deletes, and can undo each step", async () => {
		await change({ add: "one" })
		await change({ add: "two" })
		const [one] = await readMemories(storage, cwd, "project")
		const changed = await change({ remove: one.id, add: "  ONE\n  again " })
		expect(changed).toEqual({ scope: "project", added: "ONE again", removed: "one", line: 4 })
		expect(await texts()).toEqual(["ONE again", "two"])
		await undoMemory(storage, cwd, changed!)
		expect(await texts()).toEqual(["one", "two"])
		const deleted = await change({ remove: "one" })
		expect(deleted).toEqual({ scope: "project", removed: "one", line: 4 })
		expect(await texts()).toEqual(["two"])
		await undoMemory(storage, cwd, deleted!)
		expect(await texts()).toEqual(["one", "two"])
		const three = await change({ add: "three" })
		await undoMemory(storage, cwd, three!)
		expect(await texts()).toEqual(["one", "two"])
		expect(await change({ add: "one" })).toBeUndefined()
		await expect(change({ remove: "missing" })).rejects.toThrow(`IDs: ${one.id}`)
	})

	it("removes an ID that starts the text", async () => {
		await change({ add: "- [a1b2c3] one" })
		expect(await texts()).toEqual(["one"])
	})

	it("combines two memories without a double line, and reports only the deleted one", async () => {
		await change({ add: "one" })
		await change({ add: "two" })
		expect(await change({ remove: "one", add: "two" })).toEqual({ scope: "project", removed: "one", line: 4 })
		expect(await texts()).toEqual(["two"])
	})

	it("keeps the other lines that the user wrote", async () => {
		const file = await ensureMemoryFile(storage, cwd, "project")
		await fs.writeFile(file, "\uFEFF# Mine\r\n\r\nNote\r\n* first\r\n\r\n## More\r\n- second\r\n")
		await change({ remove: "first" })
		await change({ add: "third" })
		expect(await fs.readFile(file, "utf8")).toBe("# Mine\r\n\r\nNote\r\n\r\n## More\r\n- second\r\n- third\r\n")
	})

	it("can undo the deletion of a line that the user wrote and that it would not save itself", async () => {
		const file = await ensureMemoryFile(storage, cwd, "project")
		const line = `password: Summer#2026 ${"x".repeat(MAX_MEMORY_TOTAL)}`
		const source = `# A\n- ${line}\n# B\n- other\n`
		await fs.writeFile(file, source)
		const deleted = await change({ remove: line })
		await undoMemory(storage, cwd, deleted!)
		expect(await fs.readFile(file, "utf8")).toBe(source)
	})

	it("keeps a restored line visible when a comment moved to its place", async () => {
		const file = await ensureMemoryFile(storage, cwd, "project")
		await fs.writeFile(file, "- a\n- b\n<!--\nnote\n-->\n")
		const deleted = await change({ remove: "b" })
		await change({ remove: "a" })
		await undoMemory(storage, cwd, deleted!)
		expect(await texts()).toEqual(["b"])
	})

	it("ignores lists in comments and code, and horizontal lines", async () => {
		const file = await ensureMemoryFile(storage, cwd, "project")
		await fs.writeFile(
			file,
			"<!--\n- a\n-->\n```\n- b\n```\n* * *\n- real <!-- x -->\n```\n- after an open block\n",
		)
		expect(await texts()).toEqual(["real <!-- x -->", "after an open block"])
	})

	it.each(["latin1", "utf16le"] as const)("does not damage a file in %s", async (encoding) => {
		const file = await ensureMemoryFile(storage, cwd, "project")
		const source = Buffer.from("- caf\u00e9\n", encoding)
		await fs.writeFile(file, source)
		await expect(change({ add: "new" })).rejects.toThrow("not UTF-8")
		expect(await fs.readFile(file)).toEqual(source)
	})

	it("loses nothing when several changes come at the same time", async () => {
		const names = Array.from({ length: 8 }, (_, i) => `memory ${i}`)
		await Promise.all(names.map((add) => change({ add })))
		expect((await texts()).sort()).toEqual(names)
		expect(await fs.readdir(path.join(storage, "memory"))).toHaveLength(1)
	})

	it("has limits, but always permits a shorter text", async () => {
		await expect(change({ add: " " })).rejects.toThrow("empty")
		await expect(change({ add: "x".repeat(501) })).rejects.toThrow("too long")
		const file = await ensureMemoryFile(storage, cwd, "project")
		await fs.writeFile(file, `- ${"a".repeat(MAX_MEMORY_TOTAL + 100)}\n`)
		await expect(change({ add: "new" })).rejects.toThrow("full")
		await change({ remove: "a".repeat(MAX_MEMORY_TOTAL + 100), add: "short" })
		expect(await texts()).toEqual(["short"])
	})

	it("refuses secrets before it creates a file", async () => {
		await expect(change({ add: "The password is hunter2!" })).rejects.toThrow("Do not save secrets")
		await expect(fs.access(storage)).rejects.toThrow()
	})
})

describe("looksLikeSecret", () => {
	// The parts are joined here, so that a scanner does not report this file.
	const random = "a8Fk2LmQ9xZt" + "7RbW4cVn1PsD6yHg"
	it.each([
		"sk-" + random,
		"Use gh" + "p_" + random,
		"AKIA" + "ABCDEFGHIJKLMNOP",
		"DB is postgres://admin:" + "pass@db/app",
		"api_key = " + "abc12345",
		"Password: " + "Summer#2026",
		"Header is Bearer " + random,
		"The value is " + random + "99887766",
		"-----BEGIN RSA " + "PRIVATE KEY-----",
		"spring.datasource.password=" + "changeit",
		"DB_PASS=" + "Summer#2026",
		"Run app --password " + "S3cretPass99",
		"<password>" + "S3cretPass99</password>",
		"Authorization: Basic " + "YWRtaW46cGFzcw==",
		"https://hooks.slack.com/services/" + "T000/B000/xyz",
		"sk-proj-" + random,
	])("finds %s", (text) => expect(looksLikeSecret(text)).toBe(true))

	it.each([
		"Tests run with mvn -q test",
		"The token is read from the vault",
		"API key: see process.env.API_KEY",
		"The secret is stored in $VAULT_PATH/app1",
		"Password rules are in docs/security.md",
		"Fixed in commit 1234567890abcdef1234567890abcdef12345678",
		"Main class is com.example.payments.PaymentReconciliationServiceImplementationV2",
		"The test is should_return_404_when_the_user_does_not_exist_in_db2",
		"Docs are at https://docs.example.com/a/b?x=1",
		"The server needs 2 tokens per request",
		"token = jwtService.createToken(user)",
		"The secret is base64-encoded",
		"The API uses Bearer authentication",
		"Set npm_config_registry_for_internal_packages first",
		"The branch is sk-refactor-authentication-module",
		"OAuth2ResourceServerAutoConfiguration1x2 is excluded",
		"spring.datasource.password=${DB_PASSWORD}",
		"jdbc:postgresql://localhost:5432/app uses the user app",
		"The access key: docs/access-keys.md explains it",
		"All tests pass: 120/120 in CI",
		"The credentials: ~/.m2/settings.xml has them",
		"The token: C:\\config\\app.properties has it",
		"private Map<String, String> token = new HashMap<>()",
	])("accepts %s", (text) => expect(looksLikeSecret(text)).toBe(false))
})
