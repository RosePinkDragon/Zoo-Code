import type OpenAI from "openai"
import type { subagentTools } from "../../shared/tools"

function tool(
	name: (typeof subagentTools)[number],
	description: string,
	properties: Record<string, unknown>,
): OpenAI.Chat.ChatCompletionFunctionTool {
	return {
		type: "function",
		function: {
			name,
			description,
			strict: true,
			parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
		},
	}
}

const ids = { type: "array", items: { type: "string" } }
export const agentDefinitions = [
	tool(
		"spawn_agent",
		"Start one agent in the background. " +
			"For broad project analysis, use this tool early to investigate independent questions in parallel. " +
			"For example, ask one agent to trace the main data flow and another to check test coverage. " +
			"Map the architecture yourself while they work. " +
			"Use the same approach for independent parts of code reviews and bug investigations. " +
			"Handle simple lookups yourself. " +
			"Agents are read-only unless edit is true. An agent with edit works in its own copy of the project, " +
			"so several agents can edit at the same time. Its result lists the changed files. " +
			"Your own workspace does not change until you use apply_agent_changes. Agents cannot run commands. " +
			"Workspace reads require automatic read approval. " +
			"Keep each returned ID. Collect the findings with wait_agent and combine them in your answer.",
		{
			message: {
				type: "string",
				description:
					"The agent sees only this text, not the chat. Write three parts: one specific question, " +
					"the files or folders to start with, and the exact answer to return, with file references. " +
					"Good: 'How does login refresh an expired token? Start in src/auth. Return the functions in call order " +
					"with file and line.' Too broad: 'Analyze the auth code.' " +
					"Split a broad topic into several agents with distinct scopes.",
			},
			title: {
				type: ["string", "null"],
				description: "Give the run a short, distinct name for the monitor, or use null.",
			},
			edit: {
				type: ["boolean", "null"],
				description: "Use true only if the agent must change files. Use null for research and reviews.",
			},
			mode: {
				type: ["string", "null"],
				description:
					"Only for an agent with edit. Use null if your current mode can edit the files of the task. " +
					"If it cannot, give the slug of a mode that can, for example 'code'.",
			},
			review_id: {
				type: ["string", "null"],
				description:
					"To review the changes of a finished agent before you apply them, give its ID. " +
					"The new agent reads that copy and gets the diff. Use null for every other agent.",
			},
		},
	),
	tool(
		"message_agent",
		"Send a follow-up message to an agent. The agent still knows everything that it read and answered, " +
			"so use this tool instead of a new agent to correct, extend or continue its work. " +
			"For example, send the findings of a review agent to the agent that did the work. " +
			"Only an agent that started with edit can change files. " +
			"A finished agent starts again, with a new request limit if one is set. " +
			"If an agent ended before its task was complete (limit, stuck, silence or length), " +
			"continue it with this tool yourself. Do not start a new agent and do not ask the user. " +
			"An active agent gets the message before its next request. Use wait_agent to get the new result.",
		{
			id: { type: "string", description: "The ID that spawn_agent returned for this run." },
			message: {
				type: "string",
				description:
					"The agent sees only this text and its own earlier work, not the chat or other agents. " +
					"Include the full findings or question, and say what to return.",
			},
		},
	),
	tool(
		"apply_agent_changes",
		"Bring the changes of a finished agent into the project. Call it as soon as the work is done and checked. " +
			"Do not ask the user in the chat first. Zoo asks the user if it is needed. " +
			"If the same lines also changed in the project, nothing changes and you get the conflicts. " +
			"For important changes, first start a reviewer with review_id. " +
			"Send its findings to the agent with message_agent, so that the agent fixes its own work.",
		{
			id: { type: "string", description: "The ID that spawn_agent returned for this run." },
			discard: {
				type: ["boolean", "null"],
				description: "Use true to delete the changes without using them. Use null to apply them.",
			},
		},
	),
	tool(
		"get_agent_status",
		"Check progress without waiting. Use wait_agent when you need a result before you can continue.",
		{
			ids: {
				...ids,
				description:
					"Supply up to 8 IDs from spawn_agent. Use [] to list this task's runs with short output previews.",
			},
		},
	),
	tool(
		"wait_agent",
		"Wait for results when you have no independent work left. Check each agent's state before using its output. " +
			"A timeout leaves agents active. If timedOut is true, wait again for unfinished IDs as needed. " +
			"A message from the user also ends the wait. Answer it before you wait again.",
		{
			ids: { ...ids, description: "Supply 1 to 8 IDs from spawn_agent." },
			mode: {
				type: "string",
				enum: ["any", "all"],
				description: "Use 'any' for the first result or 'all' for every selected result.",
			},
			timeout_ms: {
				type: ["integer", "null"],
				description: "Wait for 1 to 120000 milliseconds. Use null for 30000 milliseconds.",
			},
		},
	),
	tool("stop_agent", "Stop a queued or running agent when you no longer need its result.", {
		id: { type: "string", description: "The ID that spawn_agent returned for this run." },
	}),
]
