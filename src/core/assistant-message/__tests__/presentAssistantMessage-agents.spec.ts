import type { ClineSayTool } from "@roo-code/types"
import { ToolRepetitionDetector } from "../../tools/ToolRepetitionDetector"
import { subagents } from "../../subagents/manager"
import { DispatchState } from "../../task/dispatchState"
import type { Task } from "../../task/Task"
import { presentAssistantMessage } from "../presentAssistantMessage"

vi.mock("../../task/Task")
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: { instance: { captureToolUsage: vi.fn(), captureConsecutiveMistakeError: vi.fn() } },
}))

/** Returns the text of the approval card for one tool call. The user rejects the call. */
async function card(name: string, args: object): Promise<ClineSayTool> {
	const ask = vi.fn(async (_type: string, _text: string) => ({ response: "noButtonClicked" }))
	const state = { mode: "architect", customModes: [], experiments: { subagents: true } }
	const task = {
		taskId: "parent",
		cwd: process.cwd(),
		taskMode: "architect",
		dispatchState: DispatchState.IDLE,
		pendingWork: null,
		currentStreamingContentIndex: 0,
		assistantMessageContent: [{ type: "tool_use", id: "call", name, params: {}, nativeArgs: args, partial: false }],
		userMessageContent: [],
		didCompleteReadingStream: true,
		activeToolContexts: new Map(),
		consecutiveMistakeCount: 0,
		clineMessages: [],
		getTaskMode: async () => "architect",
		api: { getModel: () => ({ id: "model", info: {} }) },
		recordToolUsage: vi.fn(),
		recordToolError: vi.fn(),
		toolRepetitionDetector: new ToolRepetitionDetector(),
		providerRef: { deref: () => ({ getState: async () => state }) },
		say: vi.fn(),
		ask,
		pushToolResultToUserContent: vi.fn(() => true),
	}
	await presentAssistantMessage(task as unknown as Task, {
		disabledTools: [],
		customModes: [],
		experiments: state.experiments,
	})
	expect(ask).toHaveBeenCalledOnce()
	return JSON.parse(ask.mock.calls[0][1])
}

describe("approval cards for agents", () => {
	afterEach(() => vi.restoreAllMocks())
	const selected = { tool: "spawnAgent", agentMode: "💻 Code", modeSlug: "code" }

	it("names the selected mode of a new agent", async () => {
		const start = { message: "Fix it", edit: true }
		expect(await card("spawn_agent", { ...start, mode: "code" })).toMatchObject({ ...selected, agentEdits: true })
		expect(await card("spawn_agent", start)).not.toHaveProperty("modeSlug")
	})

	it("names the selected mode again for a follow-up message", async () => {
		const details = vi.spyOn(subagents, "messageDetails").mockReturnValue({ title: "Fix", mode: "code" })
		const args = { id: crypto.randomUUID(), message: "Continue" }
		expect(await card("message_agent", args)).toMatchObject({ ...selected, agentTitle: "Fix" })
		details.mockReturnValue({ title: "Read", mode: undefined })
		expect(await card("message_agent", args)).not.toHaveProperty("modeSlug")
	})
})
