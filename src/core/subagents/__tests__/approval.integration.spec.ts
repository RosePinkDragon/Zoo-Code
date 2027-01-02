import { execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { ORGANIZATION_ALLOW_ALL, RooCodeEventName, type ClineMessage, type SubagentSnapshot } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import type { ApiHandler } from "../../../api"
import type { ToolUse } from "../../../shared/tools"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../../config/ContextProxy"
import { presentAssistantMessage } from "../../assistant-message/presentAssistantMessage"
import { formatResponse } from "../../prompts/responses"
import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import { Task } from "../../task/Task"
import { readTaskMessages } from "../../task-persistence"
import { ClineProvider } from "../../webview/ClineProvider"
import { WebviewFocusTracker } from "../../webview/WebviewFocusTracker"
import { subagents } from "../manager"
import { agentStorage, createAgentWorkspace } from "../worktree"

const { createMessage, disposeApi, buildApiHandlerMock } = vi.hoisted(() => {
	const createMessage = vi.fn<ApiHandler["createMessage"]>()
	const disposeApi = vi.fn()
	const buildApiHandlerMock = vi.fn(() => ({
		createMessage,
		dispose: disposeApi,
		getModel: () => ({
			id: "test-model",
			info: { maxTokens: 4096, contextWindow: 200_000, supportsNativeTools: true },
		}),
		countTokens: vi.fn(async () => 0),
	}))
	return { createMessage, disposeApi, buildApiHandlerMock }
})

// Isolate external host services and replace only the model execution boundary.
vi.mock("../../../api", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../api")>()),
	buildApiHandler: buildApiHandlerMock,
}))
vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
}))
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: class {
		dispose() {}
	},
}))
vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn().mockResolvedValue({ registerClient() {}, unregisterClient() {}, getAllServers: () => [] }),
		unregisterProvider: vi.fn(),
	},
}))
vi.mock("../../../services/skills/SkillsManager", () => ({
	SkillsManager: class {
		async initialize() {}
		async dispose() {}
	},
}))
vi.mock("@roo-code/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("@roo-code/telemetry")>()),
	TelemetryService: {
		hasInstance: () => false,
		instance: {
			setProvider: vi.fn(),
			captureTaskCreated: vi.fn(),
			captureTaskRestarted: vi.fn(),
			captureTaskCompleted: vi.fn(),
			captureEvent: vi.fn(),
			captureTaskAborted: vi.fn(),
			captureToolUsage: vi.fn(),
			captureConsecutiveMistakeError: vi.fn(),
			captureException: vi.fn(),
		},
	},
}))
vi.mock("@roo-code/cloud", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@roo-code/cloud")>()
	return {
		...actual,
		CloudService: {
			hasInstance: vi.fn(() => false),
			get instance() {
				return {
					getAllowList: vi.fn(async () => ORGANIZATION_ALLOW_ALL),
					getUserInfo: vi.fn(() => null),
					isAuthenticated: vi.fn(() => false),
					getOrganizationSettings: vi.fn(() => undefined),
				}
			},
		},
	}
})

type Deferred<T> = {
	promise: Promise<T>
	resolve: (value: T) => void
	reject: (error: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

function waitForToolAsk(task: Task): Promise<ClineMessage> {
	return new Promise<ClineMessage>((resolve) => {
		const handler = ({ action, message }: { action: "created" | "updated"; message: ClineMessage }) => {
			if (action === "created" && message.type === "ask" && message.ask === "tool" && !message.partial) {
				task.off(RooCodeEventName.Message, handler)
				resolve(message)
			}
		}
		task.on(RooCodeEventName.Message, handler)
	})
}

function makeSpawnBlock(id: string, message: string, title?: string): ToolUse<"spawn_agent"> {
	return {
		type: "tool_use",
		id,
		name: "spawn_agent",
		params: {},
		nativeArgs: title ? { message, title } : { message },
		partial: false,
	}
}

describe("spawn_agent approval integration", () => {
	let storage: string
	let provider: ClineProvider
	let task: Task | undefined
	let previousWorkspaceFolders: readonly vscode.WorkspaceFolder[] | undefined

	const policySnapshot: RequestPolicySnapshot = {
		disabledTools: [],
		customModes: [],
		experiments: { subagents: true },
	}

	async function setupHarness(options: {
		alwaysAllowSubtasks: boolean
		autoApprovalEnabled?: boolean
		workspacePath?: string
	}) {
		const context = makeExtensionContext({ globalStorageUri: makeUri(storage) })
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await proxy.setValue("taskTitleGenerationEnabled", false)
		await proxy.setValue("enableCheckpoints", false)
		await proxy.setValue("apiProvider", providerIdentifiers.anthropic)
		await proxy.setValue("experiments", { subagents: true })
		await proxy.setValue("autoApprovalEnabled", options.autoApprovalEnabled ?? true)
		await proxy.setValue("alwaysAllowSubtasks", options.alwaysAllowSubtasks)
		await proxy.setValue("alwaysAllowReadOnly", true)
		await proxy.setValue("subagentMaxConcurrency", 1)

		provider = new ClineProvider(
			context,
			vscode.window.createOutputChannel("test"),
			"sidebar",
			proxy,
			new WebviewFocusTracker(),
		)
		await provider["taskHistoryStore"].initialized
		vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(provider, "postStateToWebviewThrottled").mockResolvedValue(undefined)
		vi.spyOn(provider, "flushPostStateToWebviewThrottled").mockResolvedValue(undefined)
		vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

		task = new Task({
			provider,
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "test-key" },
			task: "Review the authentication module",
			startTask: false,
			enableCheckpoints: false,
			workspacePath: options.workspacePath ?? storage,
			onCreated: provider["taskCreationCallback"],
		})
		await provider.addClineToStack(task)
		await task.getTaskMode()
		await task["taskApiConfigReady"]
		buildApiHandlerMock.mockClear()
		createMessage.mockReset()
		disposeApi.mockClear()

		return task
	}

	beforeEach(async () => {
		task = undefined
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-approval-"))
		previousWorkspaceFolders = vscode.workspace.workspaceFolders
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: makeUri(storage), name: "workspace", index: 0 }],
		})
	})

	afterEach(async () => {
		if (task) {
			subagents.release(task)
			await subagents.flushResults(task)
			await task.dispose()
		}
		subagents.configure(false)
		await provider?.dispose()
		Object.defineProperty(vscode.workspace, "workspaceFolders", {
			configurable: true,
			value: previousWorkspaceFolders,
		})
		vi.restoreAllMocks()
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
	})

	it("preempts automatic spawn_agent approval with queued feedback and handles it on the parent", async () => {
		const activeTask = await setupHarness({ alwaysAllowSubtasks: true, autoApprovalEnabled: true })
		const feedback = "Stop and revise the plan with me first"
		activeTask.messageQueueService.addMessage(feedback)

		activeTask.assistantMessageContent = [makeSpawnBlock("call_queued", "Audit auth middleware", "Auth audit")]
		await presentAssistantMessage(activeTask, policySnapshot)

		expect(subagents.status(activeTask)).toEqual([])
		expect(subagents.snapshots(activeTask)).toEqual([])
		expect(buildApiHandlerMock).not.toHaveBeenCalled()
		expect(createMessage).not.toHaveBeenCalled()

		expect(activeTask.messageQueueService.isEmpty()).toBe(true)
		expect(activeTask.didRejectTool).toBe(true)

		const toolAsk = activeTask.clineMessages.find((msg) => msg.type === "ask" && msg.ask === "tool")
		expect(toolAsk).toBeDefined()
		expect(toolAsk?.autoApprovalDecision).toBeUndefined()
		expect(toolAsk?.isAnswered).toBeUndefined()

		const feedbackSay = activeTask.clineMessages.find((msg) => msg.type === "say" && msg.say === "user_feedback")
		expect(feedbackSay).toMatchObject({ type: "say", say: "user_feedback", text: feedback })

		expect(activeTask.userMessageContent).toEqual([
			{
				type: "tool_result",
				tool_use_id: "call_queued",
				content: formatResponse.toolDeniedWithFeedback(feedback),
			},
		])

		const persisted = await readTaskMessages({ taskId: activeTask.taskId, globalStoragePath: storage })
		expect(persisted).toContainEqual(expect.objectContaining({ type: "say", say: "user_feedback", text: feedback }))
	})

	it("asks before a follow-up message and rejects an unknown ID without asking", async () => {
		const activeTask = await setupHarness({ alwaysAllowSubtasks: false })
		subagents.configure(true, 1)
		const worker = vi.fn(async () => "done")
		const id = subagents.spawn(activeTask, "start", "Routing check", worker)
		await subagents.wait(activeTask, [id], "all", 1000)
		const block = (target: string): ToolUse<"message_agent"> => ({
			type: "tool_use",
			id: `call_${target}`,
			name: "message_agent",
			params: {},
			nativeArgs: { id: target, message: "Check the tests too" },
			partial: false,
		})

		activeTask.assistantMessageContent = [block("11111111-1111-4111-8111-111111111111")]
		await presentAssistantMessage(activeTask, policySnapshot)
		expect(activeTask.clineMessages.some((message) => message.ask === "tool")).toBe(false)
		expect(JSON.stringify(activeTask.userMessageContent)).toContain("Unknown subagent ID")

		activeTask.currentStreamingContentIndex = 0
		activeTask.userMessageContentReady = false
		activeTask.assistantMessageContent = [block(id)]
		const askCreated = waitForToolAsk(activeTask)
		const presenting = presentAssistantMessage(activeTask, policySnapshot)
		expect(JSON.parse((await askCreated).text ?? "")).toMatchObject({
			agentTitle: "Routing check",
			content: "Check the tests too",
		})
		activeTask.handleWebviewAskResponse("noButtonClicked")
		await presenting
		expect(worker).toHaveBeenCalledOnce()
		expect(subagents.pendingIds(activeTask)).toEqual([])
	})

	it("changes the project only after the user approves the changes of an agent", async () => {
		const project = path.join(storage, "project")
		await fs.mkdir(project)
		await fs.writeFile(path.join(project, "a.txt"), "user\n")
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
		execFileSync("git", ["init", "-q"], { cwd: project, env })
		const activeTask = await setupHarness({ alwaysAllowSubtasks: true, workspacePath: project })
		await provider.contextProxy.setValue("alwaysAllowWrite", true)
		vi.spyOn(activeTask, "taskMode", "get").mockReturnValue("code")
		subagents.configure(true, 1)
		const id = subagents.spawn(activeTask, "start", "Fix a.txt", async (_signal, report, runId) => {
			const workspace = await createAgentWorkspace(agentStorage(provider.contextProxy), project, runId)
			await fs.writeFile(path.join(workspace.root, "a.txt"), "agent\n")
			report({ changes: [{ path: "a.txt", status: "modified" }] })
			return "done"
		})
		await subagents.wait(activeTask, [id], "all", 10_000)
		const answer = async (response: "yesButtonClicked" | "noButtonClicked") => {
			Object.assign(activeTask, {
				currentStreamingContentIndex: 0,
				userMessageContentReady: false,
				didRejectTool: false,
				assistantMessageContent: [
					{
						type: "tool_use",
						id: response,
						name: "apply_agent_changes",
						params: {},
						nativeArgs: { id },
						partial: false,
					},
				],
			})
			const askCreated = waitForToolAsk(activeTask)
			const presenting = presentAssistantMessage(activeTask, policySnapshot)
			expect(JSON.parse((await askCreated).text ?? "")).toMatchObject({
				tool: "applyAgentChanges",
				agentTitle: "Fix a.txt",
				agentChanges: [{ path: "a.txt", status: "modified" }],
				diff: expect.stringContaining("+agent"),
			})
			activeTask.handleWebviewAskResponse(response)
			await presenting
			return fs.readFile(path.join(project, "a.txt"), "utf8")
		}
		expect(await answer("noButtonClicked")).toBe("user\n")
		expect(await answer("yesButtonClicked")).toBe("agent\n")
	})

	it.each([
		["applies them without a question", "a.txt", "applied"],
		["keeps a conflict", "a.txt", "conflict"],
		["refuses a protected file", "AGENTS.md", "protected"],
		["refuses a file with unsaved changes", "a.txt", "unsaved"],
	])("with the option on for agent changes, %s", async (_name, file, kind) => {
		const project = path.join(storage, "project")
		await fs.mkdir(project)
		await fs.writeFile(path.join(project, file), "user\n")
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
		execFileSync("git", ["init", "-q"], { cwd: project, env })
		const activeTask = await setupHarness({ alwaysAllowSubtasks: true, workspacePath: project })
		for (const key of ["alwaysAllowWrite", "alwaysAllowWriteProtected", "alwaysAllowWriteAgentChanges"] as const)
			await provider.contextProxy.setValue(key, true)
		vi.spyOn(activeTask, "taskMode", "get").mockReturnValue("code")
		const before: string[] = []
		const checkpoint = vi.spyOn(activeTask, "checkpointSave").mockImplementation(async () => {
			before.push(await fs.readFile(path.join(project, file), "utf8"))
		})
		subagents.configure(true, 1)
		const id = subagents.spawn(activeTask, "start", "Fix it", async (_signal, report, runId) => {
			const workspace = await createAgentWorkspace(agentStorage(provider.contextProxy), project, runId)
			await fs.writeFile(path.join(workspace.root, file), "agent\n")
			report({ changes: [{ path: file, status: "modified" }] })
			return "done"
		})
		await subagents.wait(activeTask, [id], "all", 10_000)
		if (kind === "conflict") await fs.writeFile(path.join(project, file), "newer\n")
		const documents = vscode.workspace.textDocuments
		if (kind === "unsaved")
			Object.defineProperty(vscode.workspace, "textDocuments", {
				configurable: true,
				value: [{ isDirty: true, uri: makeUri(path.join(project, file)) }],
			})
		activeTask.assistantMessageContent = [
			{
				type: "tool_use",
				id: "apply",
				name: "apply_agent_changes",
				params: {},
				nativeArgs: { id },
				partial: false,
			},
		]
		await presentAssistantMessage(activeTask, policySnapshot)
		Object.defineProperty(vscode.workspace, "textDocuments", { configurable: true, value: documents })

		const expected = { applied: "agent\n", conflict: "newer\n", protected: "user\n", unsaved: "user\n" }
		expect(await fs.readFile(path.join(project, file), "utf8")).toBe(expected[kind as keyof typeof expected])
		const ask = activeTask.clineMessages.find((message) => message.ask === "tool")
		if (kind === "protected" || kind === "unsaved") {
			expect(ask).toBeUndefined()
			expect(JSON.stringify(activeTask.userMessageContent)).toContain(kind)
			return
		}
		expect(ask?.autoApprovalDecision).toBe("approve")
		expect(JSON.parse(ask?.text ?? "")).toMatchObject({
			agentChanges: [{ path: file }],
			diff: expect.stringContaining("+agent"),
		})
		expect(checkpoint).toHaveBeenCalledOnce()
		expect(before).toEqual([kind === "conflict" ? "newer\n" : "user\n"])
	})

	it("does not enqueue or start a subagent run on direct rejection", async () => {
		const activeTask = await setupHarness({ alwaysAllowSubtasks: false, autoApprovalEnabled: true })
		activeTask.assistantMessageContent = [makeSpawnBlock("call_reject", "Inspect routing", "Routing check")]

		const askCreated = waitForToolAsk(activeTask)
		const presenting = presentAssistantMessage(activeTask, policySnapshot)

		const askMessage = await askCreated
		expect(askMessage.isAnswered).toBeUndefined()
		expect(subagents.status(activeTask)).toEqual([])

		activeTask.handleWebviewAskResponse("noButtonClicked")
		await presenting

		expect(subagents.status(activeTask)).toEqual([])
		expect(subagents.snapshots(activeTask)).toEqual([])
		expect(buildApiHandlerMock).not.toHaveBeenCalled()
		expect(createMessage).not.toHaveBeenCalled()
		expect(activeTask.didRejectTool).toBe(true)
		expect(activeTask.userMessageContent).toEqual([
			{
				type: "tool_result",
				tool_use_id: "call_reject",
				content: formatResponse.toolDenied(),
			},
		])
	})

	it.each([
		{ label: "automatic approval", alwaysAllowSubtasks: true },
		{ label: "explicit user approval", alwaysAllowSubtasks: false },
	])("starts exactly one run with expected input on $label", async ({ alwaysAllowSubtasks }) => {
		const activeTask = await setupHarness({ alwaysAllowSubtasks, autoApprovalEnabled: true })
		const workerStarted = createDeferred<void>()
		const releaseWorker = createDeferred<void>()

		createMessage.mockImplementationOnce(() =>
			(async function* () {
				workerStarted.resolve()
				await releaseWorker.promise
				yield { type: "usage", inputTokens: 10, outputTokens: 5 }
				yield { type: "text", text: "Worker findings" }
			})(),
		)

		const requestMessage = "Inspect auth token validation"
		const requestTitle = "Auth validation"
		activeTask.assistantMessageContent = [makeSpawnBlock("call_approve", requestMessage, requestTitle)]

		const askCreated = alwaysAllowSubtasks ? undefined : waitForToolAsk(activeTask)
		const presenting = presentAssistantMessage(activeTask, policySnapshot)

		if (askCreated) {
			await askCreated
			activeTask.handleWebviewAskResponse("yesButtonClicked")
		}

		await presenting
		await workerStarted.promise

		expect(buildApiHandlerMock).toHaveBeenCalledTimes(1)
		expect(createMessage).toHaveBeenCalledTimes(1)

		const runs = subagents.status(activeTask)
		expect(runs).toHaveLength(1)
		const runId = runs[0].id
		expect(runs[0]).toMatchObject({
			id: runId,
			parent: activeTask.taskId,
			title: requestTitle,
		})

		const [, workerMessages, workerMetadata] = createMessage.mock.calls[0]
		expect(workerMessages).toEqual([{ role: "user", content: requestMessage }])
		expect(workerMetadata).toMatchObject({ taskId: runId })

		expect(activeTask.userMessageContent).toHaveLength(1)
		const toolResult = activeTask.userMessageContent[0]
		expect(toolResult).toMatchObject({ type: "tool_result", tool_use_id: "call_approve" })
		if (toolResult.type === "tool_result" && typeof toolResult.content === "string") {
			const parsed = JSON.parse(toolResult.content) as SubagentSnapshot
			expect(parsed).toMatchObject({ id: runId, parent: activeTask.taskId, title: requestTitle })
		}

		releaseWorker.resolve()
		const waitResult = await subagents.wait(activeTask, [runId], "all", 5_000)
		expect(waitResult.timedOut).toBe(false)
		expect(waitResult.agents).toHaveLength(1)
		expect(waitResult.agents[0]).toMatchObject({
			id: runId,
			state: "succeeded",
			output: "Worker findings",
			tokens: 15,
		})
		expect(disposeApi).toHaveBeenCalledTimes(1)

		const askRow = activeTask.clineMessages.find((msg) => msg.type === "ask" && msg.ask === "tool")
		expect(askRow?.subagentResult).toMatchObject({
			id: runId,
			state: "succeeded",
			output: "Worker findings",
		})
		if (alwaysAllowSubtasks) {
			expect(askRow?.autoApprovalDecision).toBe("approve")
		} else {
			expect(askRow?.autoApprovalDecision).toBeUndefined()
			expect(askRow?.isAnswered).toBe(true)
		}

		const persisted = await readTaskMessages({ taskId: activeTask.taskId, globalStoragePath: storage })
		expect(persisted).toContainEqual(
			expect.objectContaining({
				type: "ask",
				ask: "tool",
				subagentResult: expect.objectContaining({ id: runId, state: "succeeded", output: "Worker findings" }),
			}),
		)
	})
})
