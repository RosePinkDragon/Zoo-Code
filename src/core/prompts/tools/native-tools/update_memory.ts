import type OpenAI from "openai"

export default {
	type: "function",
	function: {
		name: "update_memory",
		description:
			"Save, change or forget one memory for later chats. The user sees each change and can undo it, so do not ask first. " +
			"To save a new memory, give text and use null for id. To change a memory, give its id and the new text. " +
			"To forget a memory, give its id and use null for text. Never save passwords, keys or personal data.",
		strict: true,
		parameters: {
			type: "object",
			properties: {
				text: {
					type: ["string", "null"],
					description:
						"One short, complete sentence of 500 characters or fewer. For example: 'Run the tests with mvn -q test.'",
				},
				id: {
					type: ["string", "null"],
					description:
						"The ID in square brackets before the memory that you change or forget, for example a1b2c3.",
				},
				scope: {
					type: ["string", "null"],
					enum: ["project", "general", null],
					description:
						"For a new memory. Use 'project' for facts about this project. Use 'general' only for preferences of the user that apply to all projects.",
				},
			},
			required: ["text", "id", "scope"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
