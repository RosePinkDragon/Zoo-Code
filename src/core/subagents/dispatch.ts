import { detachOnAbort } from "../../api/providers/utils/abort-signal"
import { prepareApiConversationMessage } from "../task/apiConversationHistory"
import { realpathSync } from "node:fs"
import path from "node:path"
import * as vscode from "vscode"
import { z } from "zod"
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
import { calculateApiCostAnthropic, calculateApiCostOpenAI } from "../../shared/cost"
import { getModeBySlug } from "../../shared/modes"
import { Package } from "../../shared/package"
import type { subagentTools } from "../../shared/tools"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { addCustomInstructions } from "../prompts/sections/custom-instructions"
import { buildToolRequirements, type RequestPolicySnapshot } from "../prompts/tools/effective-tool-policy"
import type { Task } from "../task/Task"
import { FileRestrictionError } from "../../shared/modes"
import { isToolAllowedForMode } from "../tools/validateToolUse"
import { subagents, type SubagentWorker } from "./manager"
import { runAgent, type Conversation } from "./runner"
import { editWorkspace } from "./edit"
import {
	type EditOperation,
	editOperationSchema,
	inspectWorkspace,
	OperationError,
	readOperationSchema,
	type Operation,
} from "./workspace"
import { agentChanges, agentFolder, createAgentWorkspace, type AgentWorkspace } from "./worktree"

const ids = z.array(z.string().uuid()).max(8)
export const startInput = z
	.object({
		message: z.string().trim().min(1).max(16000),
		title: z.string().trim().max(120).nullish(),
		edit: z.boolean().nullish(),
	})
	.strict()

/** The folder for the copies of editing agents. The name is short because Windows limits the length of a path. */
export const agentStorage = (context: { globalStorageUri: vscode.Uri }) =>
	path.join(context.globalStorageUri.fsPath, "wt")

export const messageInput = z.object({ id: z.string().uuid(), message: z.string().trim().min(1).max(16000) }).strict()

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
			return subagents.stop(z.object({ id: z.string().uuid() }).parse(input).id, task)
		case "message_agent": {
			const { id, message } = messageInput.parse(input)
			subagents.configure(true, context.getGlobalState("subagentMaxConcurrency"))
			return subagents.message(task, id, message, approval)
		}
		case "get_agent_status": {
			const selected = z.object({ ids: ids.nullish() }).parse(input).ids
			return subagents.status(task, selected?.length ? selected : undefined)
		}
		case "wait_agent": {
			const request = z
				.object({
					ids: ids.min(1),
					mode: z.enum(["all", "any"]).nullish(),
					timeout_ms: z.number().int().min(1).max(120000).nullish(),
				})
				.parse(input)
			return subagents.wait(task, request.ids, request.mode ?? "all", request.timeout_ms ?? 30000)
		}
		case "spawn_agent": {
			const { message, title, edit } = startInput.parse(input)
			const mode = task.taskMode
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
			// The mode of the parent also limits which files an agent can change.
			const checkEdit = (
				customModes: ModeConfig[],
				experiments: Experiments,
				file?: string,
				operation?: EditOperation,
			) => {
				const params = file === undefined ? undefined : { path: file, content: "edit" }
				if (
					!canRead() ||
					context
						.getGlobalState("disabledTools")
						?.some((name) => name === "write_to_file" || name === operation) ||
					!isToolAllowedForMode(
						"write_to_file",
						task.taskMode,
						customModes,
						requirements,
						params,
						experiments,
					)
				)
					throw new OperationError("The current mode or settings do not allow an agent to edit files.")
			}
			if (edit) {
				checkEdit(policy.customModes ?? [], policy.experiments ?? {})
				allowed.push(...editOperationSchema.options)
			}
			let copy: AgentWorkspace | undefined
			subagents.configure(true, context.getGlobalState("subagentMaxConcurrency"))
			const requestLimit = subagentRequestLimitSchema
				.catch(DEFAULT_SUBAGENT_REQUEST_LIMIT)
				.parse(context.getGlobalState("subagentRequestLimit"))
			const conversation: Conversation = { messages: [], tokens: 0 }
			let rules: string | undefined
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
				if (edit && !copy) {
					copy = await createAgentWorkspace(agentStorage(context), task.cwd, id).catch((error) => {
						if (error instanceof OperationError) throw error
						// The text of a Git error contains private paths.
						console.error("Failed to create the copy for a subagent:", error)
						throw new Error("Git could not create a copy of the project for this agent.")
					})
					report({ changes: [] })
				}
				signal.throwIfAborted()
				const api = buildApiHandler(config)
				try {
					const providerName = config.apiProvider
					const anthropic =
						getApiProtocol(
							providerName && !isRetiredProvider(providerName) ? providerName : undefined,
							getModelId(config),
						) === "anthropic"
					return await runAgent({
						id,
						signal,
						api,
						message,
						conversation,
						takeMessages,
						requestLimit,
						prepareAssistant: (message) =>
							prepareApiConversationMessage({
								message,
								api,
								apiConfiguration: config,
								apiConversationHistory: [],
							}),
						cumulativeOutput: anthropic,
						rules,
						allowed,
						canRetry: () => context.getGlobalState("autoApprovalEnabled") === true,
						retryDelayMs: Math.max(state.requestDelaySeconds ?? 5, config.rateLimitSeconds ?? 0, 1) * 1000,
						report,
						reserve: () =>
							task.autoApprovalHandler.reserveAgentRequest(
								{
									allowedMaxRequests: context.getGlobalState("allowedMaxRequests"),
									allowedMaxCost: context.getGlobalState("allowedMaxCost"),
								},
								task.combineMessages(task.clineMessages.slice(1)),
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
						inspect: async (operation, args) => {
							const current = await detachOnAbort(
								provider.getState({ includeTaskHistory: false }),
								signal,
							)
							const activeMode = task.taskMode
							// The ignore rules use the matching path in the workspace of the user.
							const canAccess = (relative: string) => {
								const root = realpathSync.native(task.cwd)
								return (
									!!task.rooIgnoreController &&
									task.rooIgnoreController.validateAccess(path.join(root, relative), root)
								)
							}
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
											if (error instanceof FileRestrictionError)
												throw new OperationError(error.message)
											throw error
										}
										if (!canAccess(relative))
											throw new OperationError("The .rooignore file blocks this path.")
										if (task.rooProtectedController?.isWriteProtected(relative))
											throw new OperationError("An agent cannot change this protected file.")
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
								copy ? agentFolder(copy) : task.cwd,
								reading,
								args,
								(file, root) =>
									task.taskMode === activeMode &&
									canRead() &&
									!context.getGlobalState("disabledTools")?.includes(reading) &&
									(file === root || canAccess(path.relative(root, file))),
								signal,
							)
						},
					})
				} finally {
					disposeApiHandler(api)
				}
			}
			const id = subagents.spawn(task, callId, title || message, worker, approval, requestLimit)
			return subagents.status(task, [id])[0]
		}
	}
}
