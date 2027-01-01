import fs from "fs/promises"
import { execFile } from "child_process"
import path from "path"
import { promisify } from "util"

/** The shell that runs the command. Any other shell always asks the user. */
export type CommandShell = "cmd" | "bash"

/** One argument as the program receives it, and how the user's shell could still change it. */
interface Word {
	text: string
	quoted: boolean
}
interface Rule {
	/** Options that the command may use. An option that is not listed here asks the user. */
	options: RegExp
	/** Options whose next argument, or value after "=", is free text and not a path. */
	textOptions?: RegExp
	/** The first argument is a search pattern and not a path. */
	pattern?: boolean
	/** Limits the other arguments. */
	operands?: (operands: string[]) => boolean
	git?: boolean
	/** Runs code of the project. Its arguments use a small character set. */
	project?: boolean
	/** Creates what its arguments name, so a pattern without a match becomes a name. */
	creates?: boolean
}

const NONE = /^$/
/** Options for a test, lint or build script, whatever tool is behind it. */
const TOOL_OPTIONS =
	"-t|--testNamePattern|--run|--coverage|--no-coverage|--watch=false|--watchAll=false|--ci|--silent|--verbose|--bail|--fix|--check|--noEmit|--reporter=(?:default|verbose|dot|basic)"
const PROJECT_TEXT = /^(?:-t|-k|-g|--ext|--testNamePattern|--grep)$/
const tool = (extra = ""): Rule => ({
	options: new RegExp(`^(?:${TOOL_OPTIONS}${extra && "|" + extra})$`),
	textOptions: PROJECT_TEXT,
	project: true,
})
const DIFF_OPTIONS =
	/^(?:-[pwbsn]|-\d+|-n\d+|--(?:stat|shortstat|summary|name-only|name-status|cached|staged|patch|no-patch|no-color|oneline|graph|all|decorate|follow|no-merges|merges|first-parent|abbrev-commit|reverse)|--(?:since|until|author|grep|format|pretty|max-count|unified)=.*)$/
const GIT_TEXT = /^--(?:since|until|author|grep|format|pretty|message)$/

const READ: Record<string, Rule> = {
	ls: { options: /^(?:-[alhtrRS1dFp]+|--all|--color=never)$/ },
	cat: { options: /^-[nAbET]+$/ },
	head: { options: /^(?:-\d+|-[nc]\d*)$/ },
	tail: { options: /^(?:-\d+|-[nc]\d*)$/ },
	wc: { options: /^-[lwcm]+$/ },
	pwd: { options: NONE },
	stat: { options: NONE },
	file: { options: /^-b$/ },
	du: { options: /^(?:-[shac]+|-d\d+)$/ },
	diff: { options: /^(?:-[uqwbB]+|-U\d+|--brief)$/ },
	grep: {
		options:
			/^(?:-[nirclwvEFHhosqIxP]+|-[ABCm]\d*|--(?:include|exclude|exclude-dir)(?:=.*)?|--(?:max-count|context)=\d+|--color=never)$/,
		textOptions: /^--(?:include|exclude|exclude-dir)$/,
		pattern: true,
	},
	rg: {
		options:
			/^(?:-[nilcwvFSsUoN]+|-[ABCmgtT]\d*|--(?:files-with-matches|line-number|no-heading|ignore-case|fixed-strings|count|hidden)|--(?:glob|type)(?:=.*)?|--(?:max-count|context|color)=\w+)$/,
		textOptions: /^(?:-[gtT]|--glob|--type)$/,
		pattern: true,
	},
	find: { options: /^-(?:name|iname|path|type|maxdepth|mindepth|not|empty|size|mtime|print)$/ },
	sort: { options: /^-[rnufhV]+$/, operands: (operands) => operands.length < 2 },
	uniq: { options: /^-[cdui]+$/, operands: (operands) => !operands.length },
	sed: {
		options: /^-n$/,
		pattern: true,
		operands: ([script]) => /^\d+(?:,(?:\d+|\$))?p$/.test(script ?? ""),
	},
	echo: { options: /^-n$/ },
	which: { options: NONE },
	mkdir: { options: /^-p$/, creates: true },
	touch: { options: NONE, creates: true },
}
const CMD: Record<string, Rule> = {
	dir: { options: /^\/(?:[sbwqplnx]|a(?::?-?[dhsrail])*|o(?::?-?[nsedg])*|t:[caw])$/i },
	type: { options: NONE },
	findstr: { options: /^\/(?:[belrsixvnmop]|c:.*)$/i, pattern: true },
	where: { options: NONE },
	echo: { options: NONE },
	mkdir: { options: NONE, creates: true },
	md: { options: NONE, creates: true },
	cd: { options: NONE, operands: (operands) => !operands.length },
}
const SHARED = ["find", "sort"] // cmd has its own programs with these names.

const GIT: Record<string, Rule> = {
	status: {
		options:
			/^(?:-s|-b|-sb|-u(?:no|normal|all)|--(?:short|branch|ignored|untracked-files=\w+|porcelain(?:=v\d)?))$/,
	},
	diff: { options: DIFF_OPTIONS, textOptions: GIT_TEXT },
	log: { options: DIFF_OPTIONS, textOptions: GIT_TEXT },
	show: { options: DIFF_OPTIONS, textOptions: GIT_TEXT },
	blame: { options: /^(?:-w|-s|-L\d+,\d+)$/ },
	"ls-files": { options: /^(?:-[mocd]|--(?:others|modified|cached|exclude-standard))$/ },
	"rev-parse": {
		options: /^--(?:short|abbrev-ref|show-toplevel|is-inside-work-tree|verify)$/,
	},
	branch: {
		options: /^(?:-a|-r|-v|-vv|--list|--show-current|--all)$/,
		operands: (operands) => !operands.length,
	},
	stash: { options: NONE, operands: (operands) => operands.join() === "list" },
	add: { options: /^(?:-A|-u|--all|--update)$/ },
	commit: { options: /^(?:-m|-am|-a|--message(?:=.*)?|--all)$/, textOptions: /^(?:-m|-am|--message)$/ },
}

const SCRIPT =
	/^(?:test|tests|unit|lint|eslint|format|prettier|build|compile|check|check-types|typecheck|type-check|types|tsc|coverage|vitest|jest|verify)(?:[:._-][\w:.-]+)?$/
const SIDE_EFFECT_SCRIPT =
	/deploy|publish|release|upload|push|prod|clean|reset|drop|delete|remove|migrat|seed|install|watch|serve|start/i
const isProjectScript = (name: string | undefined) => !!name && SCRIPT.test(name) && !SIDE_EFFECT_SCRIPT.test(name)
const TOOLS: Record<string, Rule> = {
	vitest: tool("--maxWorkers=\\d+|--no-file-parallelism"),
	jest: tool("-i|--runInBand|--maxWorkers=\\d+"),
	mocha: tool("-g|--grep|--exit"),
	eslint: tool("--ext|--quiet|--max-warnings=\\d+|--no-warn-ignored"),
	stylelint: tool("--quiet"),
	prettier: tool("-w|--write|-c|-l|--list-different"),
	tsc: tool("-p|--project|-b|--build|--pretty|--pretty=false|--skipLibCheck"),
	pytest: tool("-x|-q|-s|-v|-vv|-k|--lf|--ff|--maxfail=\\d+|--tb=\\w+"),
	mypy: tool("--strict"),
	ruff: tool("--diff"),
}
const SCRIPT_RULE = tool()
const GO: Rule = { options: /^(?:-v|-race|-short|-count=\d+|-run(?:=.*)?)$/, textOptions: /^-run$/, project: true }
const CARGO: Rule = {
	options: /^(?:-q|-p|--(?:release|workspace|all|all-targets|all-features|lib|bins|no-run|check|locked|offline))$/,
	project: true,
}
const VERSION = /^(?:(?:node|npm|pnpm|yarn|python3?|py|git|cargo|rustc|tsc) --version|(?:node|npm) -v|go version)$/
/** The first argument of some tools can be a task, for example "init". */
const TASK_WORD = /^(?:init|install|add|publish|deploy|login|upload|create|update|upgrade|watch|serve|dev|bench|list)$/i

/** Finds the rule for a command and the arguments that it applies to. */
async function findRule(
	words: Word[],
	shell: CommandShell,
	isInstalled: (tool: string) => Promise<boolean>,
): Promise<{ rule: Rule; args: Word[] } | undefined> {
	const texts = words.map(({ text }) => text)
	const name = shell === "cmd" ? texts[0].toLowerCase() : texts[0]
	const [, first, second] = texts
	if (VERSION.test([name, ...texts.slice(1)].join(" "))) return { rule: { options: NONE }, args: [] }

	if (name === "git") {
		const start = first === "--no-pager" ? 2 : 1
		const sub = texts[start]
		return Object.hasOwn(GIT, sub ?? "")
			? { rule: { ...GIT[sub], git: true }, args: words.slice(start + 1) }
			: undefined
	}
	if (name === "npm" || name === "pnpm" || name === "yarn") {
		let start = 1
		while (/^(?:-s|--silent)$/.test(texts[start] ?? "")) start++
		if (name === "pnpm" && texts[start] === "exec" && Object.hasOwn(TOOLS, texts[start + 1] ?? ""))
			return { rule: TOOLS[texts[start + 1]], args: words.slice(start + 2) }
		if (texts[start] === "run") start++
		if (!isProjectScript(texts[start])) return undefined
		// Without a built-in of that name, `npm lint` is not a script. npm also reads options that stand before "--".
		if (name === "npm") {
			if (texts[start - 1] !== "run" && texts[start] !== "test") return undefined
			if (texts[start + 1] !== undefined && texts[start + 1] !== "--") return undefined
		}
		return { rule: SCRIPT_RULE, args: words.slice(start + (name === "npm" ? 2 : 1)) }
	}
	if (name === "npx") {
		const start = /^--no(?:-install)?$/.test(first ?? "") ? 2 : 1
		const tool = texts[start]
		// npx downloads a tool that the project does not have.
		return tool && Object.hasOwn(TOOLS, tool) && (await isInstalled(tool))
			? { rule: TOOLS[tool], args: words.slice(start + 1) }
			: undefined
	}
	const isPython = /^(?:python3?|py)$/.test(name) && first === "-m" && /^(?:pytest|mypy|ruff)$/.test(second ?? "")
	const toolStart = isPython ? 2 : 0
	const toolName = isPython ? second : name
	if (Object.hasOwn(TOOLS, toolName)) {
		if (toolName !== "ruff") return { rule: TOOLS[toolName], args: words.slice(toolStart + 1) }
		return /^(?:check|format)$/.test(texts[toolStart + 1] ?? "")
			? { rule: TOOLS.ruff, args: words.slice(toolStart + 2) }
			: undefined
	}
	if (name === "go" && /^(?:test|build|vet)$/.test(first ?? "")) return { rule: GO, args: words.slice(2) }
	if (name === "cargo" && /^(?:test|build|check|clippy|fmt)$/.test(first ?? ""))
		return { rule: CARGO, args: words.slice(2) }

	if (shell === "cmd") {
		if (Object.hasOwn(CMD, name)) return { rule: CMD[name], args: words.slice(1) }
		if (SHARED.includes(name)) return undefined
	}
	return Object.hasOwn(READ, name) ? { rule: READ[name], args: words.slice(1) } : undefined
}

/**
 * Splits a command into simple commands. Returns undefined for anything that is not plain words,
 * plain quotes, `&&`, `||`, `;` or `|`. The accepted characters mean the same in every shell of that type.
 */
export function splitCommand(command: string, shell: CommandShell): Word[][] | undefined {
	const commands: Word[][] = [[]]
	let rest = command.trim()
	// A word may hold "~" and "%" only where no shell expands them.
	const bare = shell === "cmd" ? /^(?:[\w./\\:=,@+*?-]|(?<=\w)~)+/ : /^(?:[\w./:=,@+*?%-]|(?<=\w)~)+/
	const quote = shell === "cmd" ? /^"([^"%!^\r\n]*)"/ : /^(?:'([^'\r\n]*)'|"([^"$`\\!\r\n]*)")/
	const separator = shell === "cmd" ? /^(?:&&|\|\||\|)/ : /^(?:&&|\|\||\||;)/
	const ignoredOutput = shell === "cmd" ? /^(?:2>&1|[12]?>nul)(?=\s|$)/i : /^(?:2>&1|[12]?>\s?\/dev\/null)(?=\s|;|$)/
	while (rest) {
		const current = commands[commands.length - 1]
		const split = separator.exec(rest)
		if (split) {
			if (!current.length) return undefined
			commands.push([])
			rest = rest.slice(split[0].length).replace(/^ +/, "")
			continue
		}
		const ignored = current.length ? ignoredOutput.exec(rest) : null
		if (ignored) {
			rest = rest.slice(ignored[0].length).replace(/^ +/, "")
			continue
		}
		let text = ""
		let quoted = true
		let length = 0
		for (;;) {
			const part = rest.slice(length)
			const plain = bare.exec(part)
			const literal = plain ? null : quote.exec(part)
			if (!plain && !literal) break
			if (plain) quoted = false
			// cmd passes quotes on, and each program reads \" and "" in its own way. Accept quotes only
			// around a whole word or a whole value, with no backslash beside them.
			if (literal && shell === "cmd") {
				const after = part[literal[0].length]
				if (!/^$|[=:]$/.test(text) || literal[1].endsWith("\\") || (after && !" |&".includes(after)))
					return undefined
			}
			text += plain ? plain[0] : (literal?.[1] ?? literal?.[2] ?? "")
			length += (plain ?? literal)?.[0].length ?? 0
		}
		const next = rest[length]
		if (!length || (next !== undefined && !" ;|&".includes(next))) return undefined
		// zsh expands a word that starts with "=". Programs can read more arguments from "@file".
		if (!text || /^[=@]/.test(text)) return undefined
		current.push({ text, quoted })
		rest = rest.slice(length).replace(/^ +/, "")
	}
	// Names of programs are never quoted or given as a path.
	return commands.every(([program]) => program && !program.quoted && /^[\w-]+(?:\.[\w-]+)?$/.test(program.text))
		? commands
		: undefined
}

function isInside(root: string, target: string) {
	const relative = path.relative(root, target)
	return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
}

/** Resolves symbolic links in the part of the path that exists. */
async function realTarget(target: string): Promise<string> {
	const missing: string[] = []
	for (let current = target; ; current = path.dirname(current)) {
		try {
			return path.join(await fs.realpath(current), ...missing)
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : undefined
			if ((code !== "ENOENT" && code !== "ENOTDIR") || path.dirname(current) === current) throw error
			// A broken link still points somewhere, and a write would follow it.
			if (await fs.lstat(current).catch(() => undefined)) throw error
			missing.unshift(path.basename(current))
		}
	}
}

const MAX_MATCHES = 2_000

/** Returns every path that the shell or the program can make from `*` and `?`. Undefined means too many. */
async function expand(absolute: string, shell: CommandShell): Promise<string[] | undefined> {
	if (!/[*?]/.test(absolute)) return [absolute]
	const parts = absolute.split("/")
	let found = [parts[0]]
	for (const part of parts.slice(1)) {
		if (!/[*?]/.test(part)) {
			found = found.map((folder) => `${folder}/${part}`)
			continue
		}
		const source = part
			.replace(/[.+\\]/g, "\\$&")
			.replace(/\*+/g, ".*")
			.replace(/\?/g, ".")
		const matcher = new RegExp(`^${source}$`, "i")
		const next: string[] = []
		for (const folder of found) {
			const entries = await fs.readdir(folder || "/").catch(() => [])
			for (const entry of [".", "..", ...entries])
				if (matcher.test(entry) && (shell === "cmd" || !entry.startsWith(".") || part.startsWith(".")))
					next.push(`${folder}/${entry}`)
			if (next.length > MAX_MATCHES) return undefined
		}
		found = next
	}
	return found
}

const SECRET_FILE =
	/^(?:\.env(?!\.(?:example|sample|template)$).*|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|pfx|p12|kdbx))$/i

const SECRET_REASON = "it uses a file that can hold passwords or keys"

/** Returns why this path needs the user, or undefined. */
async function pathProblem(
	text: string,
	cwd: string,
	root: string,
	shell: CommandShell,
	isRevision = false,
): Promise<string | undefined> {
	const normal = text.replace(/\\/g, "/")
	const hasPattern = /[*?]/.test(normal)
	const isParent = normal.split("/").includes("..")
	// Windows ignores a dot or a space at the end of a name, so the name here is not the real one.
	if ((shell === "cmd" || process.platform === "win32") && /(?:[^./]\.+| )(?:\/|$)/.test(normal))
		return "a name ends with a dot or a space"
	const isDrive = /^[a-z]:\//i.test(normal)
	if (/^\/\//.test(normal) || (isDrive && process.platform !== "win32")) return "it uses another drive or computer"
	// "C:name" uses the current folder of that drive.
	if (isDrive ? normal.indexOf(":", 2) > 0 : normal.includes(":") && (!isRevision || /^[a-z]:|:\/\//i.test(normal)))
		return "it uses an address or drive that could not be checked"
	if (shell === "cmd" && /(?:^|\/)(?:con|prn|aux|com\d|lpt\d)(?:\.[^/]*)?$/i.test(normal)) return "it uses a device"
	if (isRevision && SECRET_FILE.test(normal.split(/[:/]/).pop() ?? "")) return SECRET_REASON
	if (hasPattern && isParent) return "it combines a file pattern with a parent folder"
	if ((normal.match(/\*+/g) ?? []).length > 4) return "its file pattern is too complex"
	const absolute = path.resolve(cwd, normal).replace(/\\/g, "/")
	const matches = await expand(absolute, shell)
	if (!matches) return "it matches too many files"
	// The folder counts also when the pattern matches nothing.
	if (hasPattern) matches.push(absolute.slice(0, absolute.search(/[^/]*[*?]/)) || "/")
	if (isParent) {
		// After a link, ".." leads to another place than the text suggests. Follow each step.
		let current = path.isAbsolute(normal) ? path.parse(path.resolve(normal)).root : cwd
		for (const part of normal.split("/")) current = await realTarget(path.join(current, part))
		matches.push(current)
	}
	const gitFolder = path.join(root, ".git")
	for (const match of matches) {
		if (path.basename(match).startsWith("-")) return "a file name looks like an option"
		const target = await realTarget(match)
		if (!isInside(root, target)) return `it uses a path outside the workspace (${text})`
		if (isInside(gitFolder, target)) return "it touches the Git data of the workspace"
		if (SECRET_FILE.test(path.basename(match)) || SECRET_FILE.test(path.basename(target))) return SECRET_REASON
	}
	return undefined
}

async function exists(target: string) {
	// A link counts also when its target is missing.
	return fs.lstat(target).then(
		() => true,
		() => false,
	)
}

/** Looks for a file in the folder and its parents, up to the workspace root. */
async function findUpwards(name: string, from: string, root: string) {
	for (let folder = from; isInside(root, folder); folder = path.dirname(folder)) {
		if (await exists(path.join(folder, name))) return true
		if (path.dirname(folder) === folder) break
	}
	return false
}

/**
 * `git status` and `git diff` also run Git inside each nested repository that the index lists,
 * and the settings of that repository can run a program.
 */
async function hasNestedRepository(root: string) {
	// Windows looks for the program in the working directory first.
	if ((await fs.readdir(root)).some((name) => /^git\.(?:exe|com)$/i.test(name))) return true
	const args = ["-c", "core.fsmonitor=false", "ls-files", "--stage"]
	const { stdout } = await promisify(execFile)("git", args, {
		cwd: root,
		timeout: 10_000,
		maxBuffer: 256 * 1024 * 1024,
		windowsHide: true,
	})
	return /^160000 /m.test(stdout)
}

export type CommandCheck =
	| { reason: string }
	/** The simple commands without quotes and extra spaces, for a comparison with the deny list. */
	| { reason?: undefined; commands: string[] }

/**
 * Decides whether the model may judge a command. Only simple commands from the lists above pass.
 * Everything else goes to the user.
 *
 * A project script, for example `npm test`, can do whatever its code does. These rules cannot see that.
 */
export async function checkCommand(
	command: string,
	cwd: string,
	workspaceRoot: string,
	shell: CommandShell | undefined,
): Promise<CommandCheck> {
	if (!shell) return { reason: "its shell is not supported by the reviewer" }
	const root = await fs.realpath(workspaceRoot)
	let folder = await fs.realpath(cwd)
	if (!isInside(root, folder)) return { reason: "it runs outside the workspace" }

	const commands = splitCommand(command, shell)
	if (!commands) return { reason: "it uses shell features that only you can approve" }

	// `cd folder && ...` is common. Accept it once, at the start, for a folder that exists.
	const [start] = commands
	if (start[0].text === "cd" && commands.length > 1 && !process.env.CDPATH) {
		const args = shell === "cmd" && /^\/d$/i.test(start[1]?.text ?? "") ? start.slice(2) : start.slice(1)
		const joined = command.trim().slice(0, command.indexOf("&&") + 2)
		const target = args[0]?.text ?? ""
		if (args.length !== 1 || /^-|[*?~]/.test(target) || splitCommand(joined + " ls", shell)?.length !== 2)
			return { reason: "it changes the folder in a way that could not be checked" }
		const problem = await pathProblem(target, folder, root, shell)
		if (problem) return { reason: problem }
		folder = await fs.realpath(path.resolve(folder, target.replace(/\\/g, "/")))
		if (!(await fs.stat(folder)).isDirectory()) return { reason: "it changes to a folder that does not exist" }
		commands.shift()
	}

	let addsToGit = false
	for (const words of commands) {
		const program = words[0].text
		const found = await findRule(words, shell, (tool) =>
			findUpwards(path.join("node_modules", ".bin", tool), folder, root),
		)
		if (!found)
			return {
				reason: `"${[program, words[1]?.text].filter(Boolean).join(" ")}" is not on the list of safe commands`,
			}
		const { rule, args } = found
		// cmd prefers a program in the current folder to the installed one.
		if (shell === "cmd") {
			const extensions = [".com.exe.bat.cmd.vbs.vbe.js.jse.wsf.wsh.msc", process.env.PATHEXT ?? ""]
				.join(".")
				.split(/[.;\s]+/)
				.filter((extension) => /^\w+$/.test(extension))
				.join("|")
			const local = new RegExp(`^${program.replace(/\./g, "\\.")}\\.(?:${extensions})$`, "i")
			if ((await fs.readdir(folder)).some((name) => local.test(name)))
				return { reason: `the folder has its own program named ${program}` }
		}
		if (rule.git) {
			if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || !(await exists(path.join(root, ".git"))))
				return { reason: "the workspace is not the main folder of a Git repository" }
			// A folder can pose as a repository, and its settings can run programs.
			for (let current = folder; current !== root; current = path.dirname(current))
				if ((await exists(path.join(current, ".git"))) || (await exists(path.join(current, "HEAD"))))
					return { reason: "it runs in another Git repository" }
			if (await hasNestedRepository(root)) return { reason: "the workspace contains another Git repository" }
			// `git add` can list a nested repository that the check above did not see yet.
			const texts = words.map(({ text }) => text)
			if (addsToGit && (!texts.includes("commit") || texts.some((text) => /^(?:-a|-am|--all)$/.test(text))))
				return { reason: "it uses Git again after git add" }
			addsToGit ||= texts.includes("add")
		}

		// A program that searches for text in quotes gets it as written. Without quotes, the shell can change it.
		const isLiteral = ({ text, quoted }: Word) => quoted || !/[*?]/.test(text)
		const operands: string[] = []
		let patternSeen = !rule.pattern || args.some(({ text }) => shell === "cmd" && /^\/c:/i.test(text))
		for (let i = 0; i < args.length; i++) {
			const { text } = args[i]
			// The same characters that a script runner or a .cmd file could read again as shell syntax.
			if (rule.project && !/^[\w ./\\:=,@*+-]*$/.test(text))
				return { reason: "it passes special characters to a project tool" }
			if (
				rule.project &&
				text.includes(":") &&
				!(rule === TOOLS.pytest && /^[\w./\\-]+(?:::\w+)+$/.test(text)) &&
				!/^[\w-]+(?::[\w-]+)+$/.test(text) &&
				!/^[a-z]:[\\/][^:]*$/i.test(text)
			)
				return { reason: "it passes an address to a project tool" }
			// Programs disagree on what follows "--".
			if (text === "--") {
				if (rule.git) continue
				return { reason: "it uses the option --" }
			}
			// Unix tools on Windows read "\\" before a pattern as an escape and not as a folder.
			if (
				shell === "cmd" &&
				rule !== CMD[program.toLowerCase()] &&
				!rule.project &&
				/\\/.test(text) &&
				/[*?]/.test(text)
			)
				return { reason: "it combines a file pattern with a backslash" }
			if (/\*\*/.test(text) && !(rule.project && args[i].quoted))
				return { reason: "it uses a pattern for all subfolders" }
			if (rule.creates && /[*?]/.test(text)) return { reason: "it creates files from a pattern" }
			const isSwitch = rule === CMD[program.toLowerCase()] && text.startsWith("/")
			if (text.startsWith("-") || isSwitch) {
				if (!rule.options.test(text)) return { reason: `it uses the option ${text}` }
				if (rule.textOptions?.test(text)) {
					const value = args[++i]
					if (!value || value.text.startsWith("-") || !isLiteral(value))
						return { reason: `the value of ${text} is not clear` }
					// Scripts differ in which options take text, so the value is also checked as a path.
					const problem =
						rule.project &&
						(!/^[\w ./=,*+-]*$/.test(value.text) || TASK_WORD.test(value.text)
							? "it passes special characters to a project tool"
							: await pathProblem(value.text, folder, root, shell))
					if (problem) return { reason: problem }
				}
				// The lists above accept only values that are text or numbers.
				continue
			}
			operands.push(text)
			// diff compares the files in two folders and follows their links.
			if (program === "diff" && (await fs.stat(path.resolve(folder, text)).catch(() => undefined))?.isDirectory())
				return { reason: "it compares folders" }
			if (rule.project && text === "./...") continue
			if (
				rule.project &&
				!/[./\\*]/.test(text) &&
				(TASK_WORD.test(text) || !(await exists(path.join(folder, text))))
			) {
				if (!(text === "run" && operands.length === 1 && rule === TOOLS.vitest) && rule !== CARGO)
					return { reason: `it passes the task "${text}" to a project tool` }
			}
			const isPattern = !patternSeen
			patternSeen = true
			// Without quotes, the shell can turn a pattern into several file names.
			if (isPattern && isLiteral(args[i])) continue
			if (program.toLowerCase() === "echo" && isLiteral(args[i])) continue
			// cmd splits the arguments of its own commands at these characters.
			const testFile = rule === TOOLS.pytest ? text.replace(/(?:::\w+)+$/, "") : text
			const parts = rule.project || shell === "cmd" ? [testFile, ...testFile.split(/[=,;]/)] : [text]
			for (const part of new Set(parts)) {
				const problem = part && (await pathProblem(part, folder, root, shell, rule.git))
				if (problem) return { reason: problem }
			}
		}
		if (rule.operands && !rule.operands(operands))
			return { reason: "its arguments are not on the list of safe commands" }
	}

	const plain = commands.map((words) => words.map(({ text }) => text))
	return {
		commands: plain.flatMap((words) => [words.join(" "), words.filter((word) => !/^-/.test(word)).join(" ")]),
	}
}
