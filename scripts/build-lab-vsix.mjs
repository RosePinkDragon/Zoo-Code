// Packages this fork as "Zoo Code Lab", so it installs beside the original extension.
// The rename happens only during packaging. The tracked files keep the upstream
// identifiers, which keeps merges from upstream small.
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const src = path.join(root, "src")
const LAB_NAME = "zoo-code-lab"
const LAB_PUBLISHER = "zoo-code-lab"
const LAB_TITLE = "Zoo Code Lab"

const manifestPath = path.join(src, "package.json")
const nlsPaths = readdirSync(src)
	.filter((name) => /^package\.nls(\..+)?\.json$/.test(name))
	.map((name) => path.join(src, name))
const originals = new Map([manifestPath, ...nlsPaths].map((file) => [file, readFileSync(file, "utf8")]))

// A second run would save the renamed files as the originals.
if (JSON.parse(originals.get(manifestPath)).name === LAB_NAME) {
	console.error(
		"The manifests are already renamed. Another lab build is running, or one was stopped.\n" +
			"If none is running, restore them (this also discards your own changes to them): git checkout -- src/package.json src/package.nls*.json",
	)
	process.exit(1)
}

// Counts from a fixed commit of this fork, so the number is also right in a clone without the full history.
const NUMBERED_COMMIT = "fc6538d26bc752f8360b07e5a60916b040086c85"
const NUMBERED_BUILD = 1703
// Each commit gives a higher version, so VS Code installs the new build as an update and the user can recognize it.
const commits = spawnSync("git", ["rev-list", "--count", `${NUMBERED_COMMIT}..HEAD`], { cwd: root, encoding: "utf8" })
const count = commits.stdout?.trim()
const build = String(NUMBERED_BUILD + Number(count))
if (commits.status !== 0 || !/^\d+$/.test(count)) {
	console.error("Git could not count the commits for the build number.")
	process.exit(1)
}

/** Renames contributed identifiers such as `zoo-code.newTask` and `zoo-code-ActivityBar`. */
function renameIds(value) {
	if (typeof value === "string") return value.replace(/\bzoo-code(?=\.|-ActivityBar)/g, LAB_NAME)
	if (Array.isArray(value)) return value.map(renameIds)
	if (value && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, child]) => [renameIds(key), renameIds(child)]))
	return value
}

const TITLE_KEYS = [
	"extension.displayName",
	"views.contextMenu.label",
	"views.terminalMenu.label",
	"views.activitybar.title",
	"views.sidebar.name",
	"configuration.title",
]

// Keep this process alive on Ctrl+C. The child build stops, then the files are restored below.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {})

let status = 1
try {
	const manifest = JSON.parse(originals.get(manifestPath))
	manifest.name = LAB_NAME
	manifest.publisher = LAB_PUBLISHER
	manifest.version = manifest.version.replace(/\d+$/, build)
	manifest.contributes = renameIds(manifest.contributes)
	writeFileSync(manifestPath, JSON.stringify(manifest, null, "\t") + "\n")
	for (const file of nlsPaths) {
		const strings = JSON.parse(originals.get(file))
		for (const key of TITLE_KEYS) if (key in strings) strings[key] = LAB_TITLE
		writeFileSync(file, JSON.stringify(strings, null, "\t") + "\n")
	}
	const result = spawnSync("pnpm", ["vsix"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" })
	status = result.status ?? 1
} finally {
	for (const [file, text] of originals) writeFileSync(file, text)
}
process.exit(status)
