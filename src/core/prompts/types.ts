import type { LoadedMemories } from "../memory/prompt"

/**
 * Settings passed to system prompt generation functions
 */
export interface SystemPromptSettings {
	todoListEnabled: boolean
	useAgentRules: boolean
	/** When true, recursively discover and load .roo/rules from subdirectories */
	enableSubfolderRules?: boolean
	newTaskRequireTodos: boolean
	/** With subagents on, new_task is only for the Orchestrator mode. On if undefined. */
	subagentsReplaceSubtasks?: boolean
	/** Notes from earlier chats. Undefined when the user turned off memory. */
	memories?: LoadedMemories
	/** When true, model should hide vendor/company identity in responses */
	isStealthModel?: boolean
}
