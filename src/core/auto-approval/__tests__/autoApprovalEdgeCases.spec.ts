import type { ExtensionState } from "@roo-code/types"
import { checkAutoApproval, type AutoApprovalState, type AutoApprovalStateOptions } from ".."
import { getCommandDecisionDetailed } from "../commands"

type State = Pick<ExtensionState, AutoApprovalState | AutoApprovalStateOptions>

it.each([
	{ autoApprovalEnabled: true, alwaysAllowSubtasks: true, decision: "approve" },
	{ autoApprovalEnabled: true, alwaysAllowSubtasks: false, decision: "ask" },
	{ autoApprovalEnabled: true, alwaysAllowSubtasks: undefined, decision: "ask" },
	{ autoApprovalEnabled: false, alwaysAllowSubtasks: true, decision: "ask" },
])(
	"returns $decision for spawnAgent with auto approval $autoApprovalEnabled and subtasks $alwaysAllowSubtasks",
	async ({ decision, ...state }) => {
		expect(
			await checkAutoApproval({
				state,
				ask: "tool",
				text: JSON.stringify({ tool: "spawnAgent", content: "Review code" }),
			}),
		).toEqual({ decision })
	},
)

it.each([
	["code", true, "approve"],
	["code", false, "ask"],
	["architect", false, "approve"],
])(
	"decides about an agent in the mode %s with mode switches %s: %s",
	async (modeSlug, alwaysAllowModeSwitch, decision) => {
		const state = { autoApprovalEnabled: true, alwaysAllowSubtasks: true, alwaysAllowModeSwitch }
		const text = JSON.stringify({ tool: "spawnAgent", content: "Fix it", modeSlug })
		expect(await checkAutoApproval({ state, ask: "tool", text, currentMode: "architect" })).toEqual({ decision })
	},
)

it.each([
	["the option", {}, {}, "approve"],
	["the option off", { alwaysAllowWriteAgentChanges: false }, {}, "ask"],
	["Write off", { alwaysAllowWrite: false }, {}, "ask"],
	["Auto-Approve off", { autoApprovalEnabled: false }, {}, "ask"],
	["a discard", {}, { agentDiscards: true }, "ask"],
	["a folder outside the workspace", {}, { isOutsideWorkspace: true }, "ask"],
])("decides about the changes of an agent with %s", async (_name, settings, message, decision) => {
	const state = {
		autoApprovalEnabled: true,
		alwaysAllowWrite: true,
		alwaysAllowWriteAgentChanges: true,
		...settings,
	}
	const text = JSON.stringify({ tool: "applyAgentChanges", ...message })
	expect(await checkAutoApproval({ state, ask: "tool", text })).toEqual({ decision })
})

it("asks before the changes of an agent go into the project without the option", async () => {
	const state = {
		autoApprovalEnabled: true,
		alwaysAllowSubtasks: true,
		alwaysAllowReadOnly: true,
		alwaysAllowReadOnlyOutsideWorkspace: true,
		alwaysAllowWrite: true,
		alwaysAllowWriteOutsideWorkspace: true,
		alwaysAllowWriteProtected: true,
	}
	const text = JSON.stringify({ tool: "applyAgentChanges", agentChanges: [{ path: "a.ts", status: "modified" }] })
	expect(await checkAutoApproval({ state, ask: "tool", text })).toEqual({ decision: "ask" })
})

// Edge cases around the command auto-approval path that the blanket-deny
// matrix does not cover: command lists absent from state entirely, a
// DCG-enabled ask arriving without a verdict, and the original-cased denied
// pattern reported back for the model-facing denial detail.
describe("command auto-approval edge cases", () => {
	const stateWithoutCommandLists: State = {
		autoApprovalEnabled: true,
		alwaysAllowExecute: true,
	}

	it("asks for an unlisted command when the state omits both command lists", async () => {
		expect(await checkAutoApproval({ state: stateWithoutCommandLists, ask: "command", text: "some-tool" })).toEqual(
			{ decision: "ask" },
		)
	})

	it("auto-denies an unlisted command with blanket on when the state omits both command lists", async () => {
		expect(
			await checkAutoApproval({
				state: { ...stateWithoutCommandLists, alwaysDenyUnapprovedCommands: true },
				ask: "command",
				text: "some-tool",
			}),
		).toEqual({ decision: "deny", autoDeny: { kind: "not_allowlisted", command: "some-tool" } })
	})

	it("denies a DCG-enabled command ask that carries no verdict with a retryable guard-state detail", async () => {
		expect(
			await checkAutoApproval({
				state: { ...stateWithoutCommandLists, destructiveCommandGuardEnabled: true },
				ask: "command",
				text: "rm file",
			}),
		).toEqual({ decision: "deny", autoDeny: { kind: "guard_unavailable", command: "rm file" } })
	})

	it("reports the denied prefix in its original casing", () => {
		expect(getCommandDecisionDetailed("rm x", ["git"], ["RM"])).toEqual({
			decision: "auto_deny",
			offendingCommand: "rm x",
			matchedPattern: "RM",
		})
	})
})
