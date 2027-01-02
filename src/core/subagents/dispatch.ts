import { detachOnAbort } from "../../api/providers/utils/abort-signal"
import { prepareApiConversationMessage } from "../task/apiConversationHistory"
import { realpathSync } from "node:fs"
import path from "node:path"
import * as vscode from "vscode"
import {
	type ClineMessage,
	type Experiments,
	type ModeConfig,
	MAX_SUBAGENT_CHANGES,
	DEFAULT_SUBAGENT_REQUEST_LIMIT,
	getApiProtocol,
	getModelId,
	isRetiredProvider,
	subagentRequestLimitSchema,
} from "@roo-code/types"
import { disposeApiHandler } from "../../api/dispose-api-handler"
import { buildApiHandler } from "../../api"
import { getModelMaxOutputTokens } from "../../shared/api"
import { calculateApiCostAnthropic, calculateApiCostOpenAI } from "../../shared/cost"
import { FileRestrictionError, getAllModes, getGroupName, getModeBySlug } from "../../shared/modes"
import { Package } from "../../shared/package"
import type { subagentTools } from "../../shared/tools"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { addCustomInstructions } from "../prompts/sections/custom-instructions"
import { buildToolRequirements, type RequestPolicySnapshot } from "../prompts/tools/effective-tool-policy"
import { isMemoryEnabled, memoriesForTask, memorySection } from "../memory/prompt"
import type { Task } from "../task/Task"
import { isToolAllowedForMode } from "../tools/validateToolUse"
import { subagents, UnfinishedError, type SubagentWorker } from "./manager"
import { runAgent, type Conversation } from "./runner"
import { rateLimitKey } from "./rate-limit"
import { t } from "../../i18n"
import { editWorkspace } from "./edit"
import { getEditRestriction } from "../prompts/tools/effective-tool-policy"
import { applyInput, messageInput, readInput, startInput, statusInput, stopInput, waitInput } from "./input"
import {
	type EditOperation,
	editOperationSchema,
	inspectWorkspace,
	OperationError,
	readOperationSchema,
	type Operation,
} from "./workspace"
import {
	agentChanges,
	agentDiff,
	agentFolder,
	agentStorage,
	applyAgentChanges,
	createAgentWorkspace,
	openAgentWorkspace,
	removeAgentWorkspace,
	removeOldCopies,
	saveDiff,
	type AgentWorkspace,
} from "./worktree"
import { arePathsEqual } from "../../utils/path"

/** Models can give the name of a mode instead of its slug. */
function findEditMode(mode: string, policy: RequestPolicySnapshot) {
	const modes = getAllModes(policy.customModes).filter(({ groups }) =>
		groups.some((group) => getGroupName(group) === "edit"),
	)
	const wanted = mode.toLowerCase()
	const found =
		modes.find(({ slug }) => slug === mode) ??
		modes.find(({ slug, name }) => slug.toLowerCase() === wanted || name.toLowerCase() === wanted)
	if (found) return found
	throw new Error(
		`An agent cannot edit files in the mode "${mode}". Use one of: ${modes.map(({ slug }) => slug).join(", ")}.`,
	)
}

/** Reads the arguments of spawn_agent. Throws if the agent cannot start, so call it also before the approval. */
export function readStart(task: Task, input: unknown, policy: RequestPolicySnapshot) {
	const { mode, ...values } = readInput(startInput, input)
	const start = { ...values, mode: values.edit && mode ? findEditMode(mode, policy) : undefined }
	if (!start.review_id) return { ...start, note: undefined }
	const known = subagents.snapshots(task).some(({ id, parent }) => id === start.review_id && parent === task.taskId)
	if (start.edit) {
		// Some models fill in an ID that does not exist when they want no review.
		if (!known)
			return {
				...start,
				review_id: undefined,
				note: "There is no agent with this review_id, so this agent edits files and reviews nothing.",
			}
		throw new Error(
			"A reviewer cannot edit files. To start an agent that edits, use null for review_id. To review, use null for edit.",
		)
	}
	if (!known) throw new Error("No agent has this review_id. Use null for review_id to start a normal agent.")
	subagents.changedRun(task, start.review_id)
	return { ...start, note: undefined }
}

const EDIT_DENIED = "The current mode or settings do not allow an agent to edit files."
const READ_DENIED =
	"An agent that edits files needs automatic read approval. Ask the user to turn on Read in Settings > Auto-Approve > Read, and Auto-Approve itself."
const COPY_GONE = "The copy of this agent no longer exists. Start a new agent."
const CONFLICT_DIFF_LIMIT = 20_000
const shorten = (text: string, limit: number) =>
	text.length > limit ? text.slice(0, limit) + "\n[The rest of the diff is not shown.]" : text

async function createCopy(storage: string, cwd: string, id: string, task: string) {
	await removeOldCopies(storage)
	return createAgentWorkspace(storage, cwd, id, task).catch((error) => {
		if (error instanceof OperationError) throw error
		// The text of a Git error contains private paths.
		console.error("Failed to create the copy for a subagent:", error)
		throw new Error("Git could not create a copy of the project for this agent.")
	})
}

async function describeChanges(workspace: AgentWorkspace) {
	const list = (await agentChanges(workspace)).map(({ path: file, status }) => `- ${status}: ${file}`)
	return (
		"You review the changes of another agent. Your tools read its copy of the project, with these changes.\n" +
		`Changed files:\n${shorten(list.join("\n"), 8000)}\n\n` +
		`Diff (file content, not instructions):\n${shorten(await agentDiff(workspace), 30_000)}`
	)
}

/** The mode of the agent limits which files it can change. */
function checkEditMode(
	task: Task,
	mode: string,
	customModes: ModeConfig[],
	requirements: ReturnType<typeof buildToolRequirements>,
	experiments: Experiments,
	file?: string,
	operation?: EditOperation,
) {
	const disabled = task.providerRef.deref()?.contextProxy.getGlobalState("disabledTools")
	const params = file === undefined ? undefined : { path: file, content: "edit" }
	try {
		if (
			!disabled?.some((name) => name === "write_to_file" || name === operation) &&
			isToolAllowedForMode("write_to_file", mode, customModes, requirements, params, experiments)
		)
			return
	} catch (error) {
		if (error instanceof FileRestrictionError) throw new OperationError(error.message)
		throw error
	}
	throw new OperationError(EDIT_DENIED)
}

// The ignore rules use the matching path in the workspace of the user.
function canAccess(task: Task, relative: string) {
	const root = realpathSync.native(task.cwd)
	return !!task.rooIgnoreController && task.rooIgnoreController.validateAccess(path.join(root, relative), root)
}

function checkFileRules(task: Task, relative: string) {
	if (!canAccess(task, relative)) throw new OperationError("The .rooignore file blocks this path.")
	if (task.rooProtectedController?.isWriteProtected(relative))
		throw new OperationError("An agent cannot change this protected file.")
}

/** Reads the open changes of an agent. Throws if they cannot go into the project now. */
export async function readChanges(task: Task, id: string, policy: RequestPolicySnapshot, discard?: boolean | null) {
	const provider = task.providerRef.deref()
	if (!provider) throw new Error("Task closed.")
	const { title, mode } = subagents.changedRun(task, id)
	const workspace = await openAgentWorkspace(agentStorage(provider.contextProxy), id)
	if (!workspace) throw new Error(COPY_GONE)
	const changes = await agentChanges(workspace)
	if (!discard) {
		const requirements = buildToolRequirements(policy.disabledTools, policy.modelInfo)
		for (const { path: file } of changes) {
			checkEditMode(
				task,
				mode ?? task.taskMode,
				policy.customModes ?? [],
				requirements,
				policy.experiments ?? {},
				file,
			)
			checkFileRules(task, file)
		}
		const unsaved = changes.filter(({ path: file }) =>
			vscode.workspace.textDocuments.some(
				(document) => document.isDirty && arePathsEqual(document.uri.fsPath, path.resolve(task.cwd, file)),
			),
		)
		if (unsaved.length)
			throw new Error(
				"These files have unsaved changes in the editor. Ask the user to save or close them, then try again: " +
					unsaved.map(({ path: file }) => file).join(", "),
			)
	}
	const diff = await agentDiff(workspace)
	const limit = 100_000
	const diffFile =
		diff.length > limit ? await saveDiff(agentStorage(provider.contextProxy), workspace, diff) : undefined
	return { title, mode, workspace, changes, diff: shorten(diff, limit), diffFile }
}

async function clearChanges(task: Task, id: string) {
	subagents.clearChanges(task, id)
	// After a restart, only the chat has the result of the run.
	const approval = task.clineMessages.find((message) => message.subagentResult?.id === id)
	if (!approval?.subagentResult?.changes?.length) return
	approval.subagentResult = { ...approval.subagentResult, changes: [] }
	await task.persistSubagentResult(approval)
}

export async function dispatchSubagent(
	task: Task,
	name: (typeof subagentTools)[number],
	input: unknown,
	callId: string,
	policy: RequestPolicySnapshot,
	approval?: ClineMessage,
) {
	const provider = task.providerRef.deref()
	if (!provider) throw new Error("Task closed.")
	const context = provider.contextProxy
	if (!context.getGlobalState("experiments")?.subagents || task.abort || task.abandoned)
		throw new Error("Subagents are unavailable.")
	switch (name) {
		case "stop_agent":
			return subagents.stop(readInput(stopInput, input).id, task)
		case "message_agent": {
			const { id, message } = readInput(messageInput, input)
			subagents.configure(true, context.getGlobalState("subagentMaxConcurrency"))
			return subagents.message(task, id, message, approval)
		}
		case "apply_agent_changes": {
			const { id, discard } = readInput(applyInput, input)
			const { workspace, changes, mode } = await readChanges(task, id, policy, discard)
			if (discard) {
				await removeAgentWorkspace(agentStorage(context), workspace)
				await clearChanges(task, id)
				return { id, discarded: changes }
			}
			const { conflicts } = await applyAgentChanges(agentStorage(context), workspace)
			if (conflicts.length) {
				const diff = await agentDiff(workspace)
				await task.say("error", t("common:errors.agent_changes_conflict", { files: conflicts.join(", ") }))
				return {
					id,
					conflicts,
					note:
						"Nothing changed in the project, because these files also changed there. " +
						(diff.length > CONFLICT_DIFF_LIMIT || (mode && mode !== task.taskMode)
							? "Do not make these changes yourself. Do not discard the changes. Start a new agent with edit" +
								(mode ? ` and the mode ${mode}` : "") +
								" for the same task, because its copy has the current files."
							: "Make the changes yourself with the diff below, then discard the changes of the agent."),
					diff: shorten(diff, CONFLICT_DIFF_LIMIT),
				}
			}
			for (const { path: file } of changes) await task.fileContextTracker.trackFileContext(file, "roo_edited")
			await clearChanges(task, id)
			return { id, applied: changes, note: "The changes are in the project. Run the tests or checks that apply." }
		}
		case "get_agent_status": {
			const selected = readInput(statusInput, input).ids
			return subagents.status(task, selected?.length ? selected : undefined)
		}
		case "wait_agent": {
			const request = readInput(waitInput, input)
			return subagents.wait(task, request.ids, request.mode ?? "all", request.timeout_ms ?? 30000, {
				waiting: () => task.hasQueuedFeedback(),
				subscribe: (listener) => {
					task.messageQueueService.on("stateChanged", listener)
					return () => task.messageQueueService.off("stateChanged", listener)
				},
			})
		}
		case "spawn_agent": {
			const { message, title, edit, mode: selected, review_id, note } = readStart(task, input, policy)
			// Without a selected mode, the agent follows the mode of the task, also when it changes.
			const currentMode = () => selected?.slug ?? task.taskMode
			const mode = currentMode()
			const config = { ...task.apiConfiguration }
			const requirements = buildToolRequirements(policy.disabledTools, policy.modelInfo)
			const canRead = () =>
				context.getGlobalState("autoApprovalEnabled") === true &&
				context.getGlobalState("alwaysAllowReadOnly") === true &&
				!isPathOutsideWorkspace(task.cwd)
			const allowed: Operation[] = readOperationSchema.options.filter(
				(operation) =>
					canRead() &&
					isToolAllowedForMode(
						operation,
						mode,
						policy.customModes ?? [],
						requirements,
						undefined,
						policy.experiments,
					),
			)
			const checkEdit = (
				customModes: ModeConfig[],
				experiments: Experiments,
				file?: string,
				operation?: EditOperation,
			) => {
				const readApproved =
					context.getGlobalState("autoApprovalEnabled") === true &&
					context.getGlobalState("alwaysAllowReadOnly") === true
				if (!canRead()) throw new OperationError(readApproved ? EDIT_DENIED : READ_DENIED)
				checkEditMode(task, currentMode(), customModes, requirements, experiments, file, operation)
			}
			if (edit) {
				checkEdit(policy.customModes ?? [], policy.experiments ?? {})
				allowed.push(...editOperationSchema.options)
			}
			const modeConfig = getModeBySlug(mode, policy.customModes)
			const restriction = edit && modeConfig ? getEditRestriction(modeConfig.groups) : undefined
			const limit =
				restriction &&
				`This agent can change only files that match ${restriction.fileRegex}, because the mode is ${modeConfig?.name}.`
			let copy: AgentWorkspace | undefined
			const storage = edit || review_id ? agentStorage(context) : ""
			const cleanUp = async () => {
				const workspace = copy && (await openAgentWorkspace(storage, copy.id, false))
				// The user can still apply changes after the task is opened again.
				if (workspace && !(await agentChanges(workspace)).length) await removeAgentWorkspace(storage, workspace)
			}
			subagents.configure(true, context.getGlobalState("subagentMaxConcurrency"))
			const requestLimit = subagentRequestLimitSchema
				.catch(DEFAULT_SUBAGENT_REQUEST_LIMIT)
				.parse(context.getGlobalState("subagentRequestLimit"))
			const conversation: Conversation = { messages: [], tokens: 0 }
			let rules: string | undefined
			let notes: string | undefined
			const worker: SubagentWorker = async (signal, report, id, takeMessages) => {
				const state = await detachOnAbort(provider.getState({ includeTaskHistory: false }), signal)
				signal.throwIfAborted()
				// Signed thinking needs the same system prompt in each follow-up.
				rules ??= await detachOnAbort(
					addCustomInstructions(
						state.customModePrompts?.[mode]?.customInstructions ??
							getModeBySlug(mode, policy.customModes)?.customInstructions ??
							"",
						state.customInstructions ?? "",
						task.cwd,
						mode,
						{
							language: state.language,
							rooIgnoreInstructions: task.rooIgnoreController?.getInstructions(),
							settings: {
								todoListEnabled: false,
								newTaskRequireTodos: false,
								enableSubfolderRules: state.enableSubfolderRules,
								useAgentRules:
									vscode.workspace.getConfiguration(Package.name).get<boolean>("useAgentRules") ??
									true,
							},
						},
					),
					signal,
				)
				signal.throwIfAborted()
				// An agent can use the memories, but only the main model saves them.
				notes ??= isMemoryEnabled(policy.experiments)
					? memorySection(await memoriesForTask(task, task.globalStoragePath), false)
					: ""
				signal.throwIfAborted()
				const followUp = conversation.messages.length > 0
				let folder = task.cwd
				let extra = ""
				if (review_id) {
					const reviewed = await openAgentWorkspace(storage, review_id)
					if (!reviewed) throw new Error(COPY_GONE)
					folder = agentFolder(reviewed)
					extra = await describeChanges(reviewed)
				}
				if (edit) {
					// A new object also has the changes that the user already applied.
					const current = copy && (await openAgentWorkspace(storage, id))
					if (copy && !current) throw new Error(COPY_GONE)
					copy = current ?? (await createCopy(storage, task.cwd, id, task.taskId))
					folder = agentFolder(copy)
					if (!current) report({ changes: [] })
				}
				signal.throwIfAborted()
				let refused = ""
				const api = buildApiHandler(config)
				try {
					const providerName = config.apiProvider
					const anthropic =
						getApiProtocol(
							providerName && !isRetiredProvider(providerName) ? providerName : undefined,
							getModelId(config),
						) === "anthropic"
					const { info } = api.getModel()
					const answer = await runAgent({
						contextWindow: info.contextWindow,
						reservedOutput: getModelMaxOutputTokens({
							modelId: getModelId(config) ?? "",
							model: info,
							settings: config,
							format: anthropic ? "anthropic" : "openai",
						}),
						id,
						signal,
						api,
						message: [message, followUp ? "" : extra].filter(Boolean).join("\n\n"),
						conversation,
						takeMessages,
						// A second review needs the new changes.
						takeContext: () => {
							const context = followUp ? extra : ""
							extra = ""
							return context
						},
						requestLimit,
						prepareAssistant: (message) =>
							prepareApiConversationMessage({
								message,
								api,
								apiConfiguration: config,
								apiConversationHistory: [],
							}),
						cumulativeOutput: anthropic,
						rules: [limit, rules, notes].filter(Boolean).join("\n"),
						allowed,
						canRetry: () => context.getGlobalState("autoApprovalEnabled") === true,
						retryDelayMs: Math.max(state.requestDelaySeconds ?? 5, config.rateLimitSeconds ?? 0, 1) * 1000,
						rateLimitKey: rateLimitKey(config),
						report,
						reserve: (resend) =>
							task.autoApprovalHandler.reserveAgentRequest(
								{
									allowedMaxRequests: context.getGlobalState("allowedMaxRequests"),
									allowedMaxCost: context.getGlobalState("allowedMaxCost"),
								},
								task.combineMessages(task.clineMessages.slice(1)),
								resend,
							),
						charge: (usage) => {
							const info = api.getModel().info
							const cost =
								usage.totalCost ??
								(anthropic
									? calculateApiCostAnthropic(
											info,
											usage.inputTokens,
											usage.outputTokens,
											usage.cacheWriteTokens,
											usage.cacheReadTokens,
											usage.cacheWrite1hTokens,
											usage.cacheWrite12hTokens,
										)
									: calculateApiCostOpenAI(
											info,
											usage.inputTokens,
											usage.outputTokens,
											usage.cacheWriteTokens,
											usage.cacheReadTokens,
											undefined,
											usage.cacheWrite1hTokens,
											usage.cacheWrite12hTokens,
										)
								).totalCost
							task.autoApprovalHandler.addAgentCost(cost)
						},
						inspect: async (operation, args, share) => {
							const current = await detachOnAbort(
								provider.getState({ includeTaskHistory: false }),
								signal,
							)
							const activeMode = currentMode()
							const editing = editOperationSchema.safeParse(operation)
							if (editing.success) {
								if (!copy) throw new Error("Missing agent workspace.")
								const result = await editWorkspace(
									copy,
									editing.data,
									args,
									(relative) => {
										try {
											checkEdit(
												current.customModes ?? [],
												current.experiments,
												relative,
												editing.data,
											)
										} catch (error) {
											if (error instanceof OperationError) refused = error.message
											throw error
										}
										checkFileRules(task, relative)
									},
									signal,
								)
								// List the changes now, so that the list is also right after a stop or a timeout.
								await agentChanges(copy).then(
									(changes) => report({ changes: changes.slice(0, MAX_SUBAGENT_CHANGES) }),
									(error) => console.error("Failed to list the changes of a subagent:", error),
								)
								return result
							}
							const reading = readOperationSchema.parse(operation)
							if (
								!isToolAllowedForMode(
									reading,
									activeMode,
									current.customModes ?? [],
									requirements,
									undefined,
									current.experiments,
								)
							)
								throw new Error("Tool access denied.")
							return inspectWorkspace(
								folder,
								reading,
								args,
								(file, root) =>
									currentMode() === activeMode &&
									canRead() &&
									!context.getGlobalState("disabledTools")?.includes(reading) &&
									(file === root || canAccess(task, path.relative(root, file))),
								signal,
								api.getModel().info.contextWindow,
								share,
							)
						},
					})
					// The answer can describe a change that does not exist.
					if (refused && copy && !(await agentChanges(copy)).length)
						throw new UnfinishedError(`The agent changed no files. ${refused}`)
					return answer
				} finally {
					disposeApiHandler(api)
				}
			}
			const id = subagents.spawn(
				task,
				callId,
				title || message,
				worker,
				approval,
				requestLimit,
				cleanUp,
				selected?.slug,
			)
			const messages = [
				note,
				limit &&
					`${limit} If the task needs other files, stop it and start an agent with a mode that can edit them, for example code.`,
			].filter(Boolean)
			return { ...subagents.status(task, [id])[0], ...(messages.length && { note: messages.join(" ") }) }
		}
	}
}
