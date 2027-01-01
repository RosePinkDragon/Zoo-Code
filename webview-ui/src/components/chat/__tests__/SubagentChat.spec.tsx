import { fireEvent, render, screen } from "@testing-library/react"
import { vscode } from "@src/utils/vscode"
import { TooltipProvider } from "@src/components/ui/tooltip"
import { AgentChangesCard } from "../AgentChanges"
import { SubagentCard, SubagentShortcut } from "../SubagentChat"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))

it.each([true, false, undefined])("gates the chat shortcut when enabled is %s", (enabled) => {
	render(<SubagentShortcut enabled={enabled} />)
	const link = screen.queryByRole("button")
	if (!enabled) {
		expect(link).toBeNull()
		return
	}
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledWith({ type: "showSubagents" })
})

it("opens the monitor from a saved approval card", () => {
	vi.clearAllMocks()
	render(<SubagentCard content="Inspect the router" />)
	expect(screen.getByText("Inspect the router")).toBeVisible()
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledWith({ type: "showSubagents" })
})

it("names the agent that gets a follow-up message", () => {
	render(<SubagentCard content="Fix the tests" agentTitle="Login tests" />)
	expect(screen.getByText(/: Login tests$/)).toBeInTheDocument()
	expect(screen.getByText("Fix the tests")).toBeInTheDocument()
})

it("says before approval that an agent edits files in its own copy", () => {
	const { rerender } = render(<SubagentCard content="Fix it" agentEdits agentMode="Code" />)
	expect(screen.getByText(/changes\.mode|Mode: Code/)).toBeInTheDocument()
	expect(screen.getByText(/ownCopy|own copy of the project/)).toBeInTheDocument()
	rerender(<SubagentCard content="Fix it" />)
	expect(screen.queryByText(/ownCopy|own copy of the project/)).toBeNull()
})

it("shows the files of an agent before they go into the project", () => {
	const agentChanges = [{ path: "src/a.ts", status: "modified" as const }]
	const tool = { tool: "applyAgentChanges" as const, agentTitle: "Fix", agentChanges, diff: "+new" }
	const { rerender } = render(<AgentChangesCard tool={tool} />, { wrapper: TooltipProvider })
	expect(screen.getByText("src/a.ts")).toBeInTheDocument()
	expect(screen.getByText(/wantsToApply/)).toBeInTheDocument()
	expect(screen.queryByText(/discardWarning/)).toBeNull()
	rerender(<AgentChangesCard tool={{ ...tool, agentDiscards: true }} />)
	expect(screen.getByText(/wantsToDiscard/)).toBeInTheDocument()
	expect(screen.getByText(/discardWarning/)).toBeInTheDocument()
	expect(screen.queryByText(/diffCut/)).toBeNull()
	rerender(<AgentChangesCard tool={{ ...tool, agentDiffFile: "/wt/a.diff" }} />)
	fireEvent.click(screen.getByText(/openDiff/))
	expect(vscode.postMessage).toHaveBeenCalledWith({ type: "openFile", text: "/wt/a.diff" })
})
