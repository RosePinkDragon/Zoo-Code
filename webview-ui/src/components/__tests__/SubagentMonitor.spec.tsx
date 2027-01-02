import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18next from "../../i18n/setup"
import { vscode } from "../../utils/vscode"
import { SubagentMonitor } from "../SubagentMonitor"

vi.mock("../../utils/vscode", () => ({ vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() } }))

beforeEach(async () => {
	vi.clearAllMocks()
	document.documentElement.lang = ""
	await i18next.changeLanguage("en")
})

it("requests snapshots on reopen and stops the selected live agent", () => {
	const first = render(<SubagentMonitor />)
	const update = (state: string) =>
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "subagentSnapshot",
						agents: [
							{
								id: "target",
								parent: "owner",
								state,
								title: "Review",
								activity: "read_file",
								tokens: 10,
								output: "<b>plain</b>",
							},
						],
					},
				}),
			)
		})
	update("queued")
	first.unmount()
	expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "stopSubagent" }))
	render(<SubagentMonitor />)
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "subagentMonitorReady" })
	expect(vscode.postMessage).toHaveBeenCalledTimes(3)
	update("running")
	expect(screen.getByText("<b>plain</b>")).toBeInTheDocument()
	fireEvent.click(screen.getByRole("button", { name: "Stop" }))
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "stopSubagent", text: "target" })
	update("stopping")
	expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
	update("cancelled")
	expect(screen.getByRole("status")).toHaveTextContent("Cancelled")
})

it("follows a queued run when output starts until the user scrolls up", () => {
	render(<SubagentMonitor />)
	const update = (state: string, output: string) =>
		act(() => {
			const agents = [{ id: "one", parent: "parent", title: "Review", state, output, activity: "", tokens: 0 }]
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	update("queued", "")
	const panel = screen.getByText("Waiting for an available slot.").parentElement!
	Object.defineProperties(panel, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } })
	panel.scrollTop = 0
	update("running", "first")
	expect(panel.scrollTop).toBe(500)
	panel.scrollTop = 100
	fireEvent.scroll(panel)
	update("running", "second")
	expect(panel.scrollTop).toBe(100)
	fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }))
	expect(panel.scrollTop).toBe(500)
})

it("shows only one answer and keeps the selected run across updates", () => {
	render(<SubagentMonitor />)
	const update = (secondState: string) =>
		act(() => {
			const agents = [
				{ id: "one", title: "Alpha", output: "First answer", state: "running" },
				{ id: "two", title: "Beta", output: "Second answer", state: secondState },
				{ id: "three", title: "Gamma", output: "Third answer", state: "queued" },
			].map((agent) => ({ ...agent, parent: "parent", activity: "", tokens: 0 }))
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	update("running")
	expect(screen.getByText("First answer")).toBeInTheDocument()
	expect(screen.queryByText("Second answer")).toBeNull()
	fireEvent.click(screen.getByRole("button", { name: /Beta/ }))
	fireEvent.click(screen.getByRole("button", { name: "Stop" }))
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "stopSubagent", text: "two" })
	update("succeeded")
	expect(screen.getByText("Second answer")).toBeInTheDocument()
	expect(vscode.setState).toHaveBeenLastCalledWith("two")
	expect(screen.queryByText("First answer")).toBeNull()
	fireEvent.click(screen.getByRole("button", { name: "Active 2" }))
	expect(screen.queryByText("Beta")).toBeNull()
	expect(screen.getByText("First answer")).toBeInTheDocument()
	fireEvent.click(screen.getByRole("button", { name: "Finished 1" }))
	expect(screen.getByText("Second answer")).toBeInTheDocument()
})

it("renders translated UI, accessible labels, and plurals for an additional locale while preserving model text", async () => {
	document.documentElement.lang = "ja"
	render(<SubagentMonitor />)

	await waitFor(() => {
		expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("サブエージェント")
	})
	expect(screen.getByText("実行履歴はありません。")).toBeInTheDocument()
	expect(screen.getByRole("group", { name: "実行フィルター" })).toBeInTheDocument()

	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "subagentSnapshot",
					agents: [
						{
							id: "abc12345",
							parent: "parent-task-1",
							state: "running",
							phase: "reading",
							title: "Inspect src/auth.ts",
							activity: "read_file src/auth.ts",
							tokens: 1,
							output: "Checking **token** parsing",
						},
					],
				},
			}),
		)
	})

	expect(screen.getByRole("navigation", { name: "実行一覧" })).toBeInTheDocument()
	expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument()
	expect(screen.getByRole("status")).toHaveTextContent("実行中")
	expect(screen.getByText("1 トークン")).toBeInTheDocument()
	expect(screen.getByText("親タスク parent-t")).toBeInTheDocument()
	expect(screen.getByText("ファイルを確認中")).toBeInTheDocument()
	expect(screen.getByText("リアルタイム応答")).toBeInTheDocument()
	expect(screen.getByRole("heading", { level: 2, name: "Inspect src/auth.ts" })).toBeInTheDocument()
	expect(screen.getByText("read_file src/auth.ts")).toBeInTheDocument()
})

it("preserves Korean translations, empty states, stop reasons, and plural token formatting", async () => {
	document.documentElement.lang = "ko"
	render(<SubagentMonitor />)

	await waitFor(() => {
		expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("서브 에이전트")
	})
	expect(screen.getByText("실행 기록이 없습니다.")).toBeInTheDocument()

	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "subagentSnapshot",
					agents: [
						{
							id: "run-1111",
							parent: "parent-1234",
							state: "failed",
							stopReason: "timeout",
							title: "Timeout run",
							activity: "",
							tokens: 1200,
							output: "Partial output",
						},
						{
							id: "run-2222",
							parent: "parent-1234",
							state: "queued",
							title: "Queued run",
							activity: "",
							tokens: 0,
							output: "",
						},
					],
				},
			}),
		)
	})

	expect(screen.getByText("10분 동안 아무 일도 없어 실행이 중지되었습니다.")).toBeInTheDocument()
	expect(screen.getByText("마지막 응답")).toBeInTheDocument()
	expect(screen.getByText("1,200 토큰")).toBeInTheDocument()

	fireEvent.click(screen.getByRole("button", { name: /Queued run/ }))
	expect(screen.getByText("실행 순서를 기다리고 있습니다.")).toBeInTheDocument()

	fireEvent.click(screen.getByRole("button", { name: "종료 1" }))
	expect(screen.getByRole("status")).toHaveTextContent("실패")
})

it("handles plural token counts, unsupported locale fallback, and live language changes while open", async () => {
	document.documentElement.lang = "xx-unsupported"
	render(<SubagentMonitor />)

	await waitFor(() => {
		expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Subagents")
	})

	const dispatchTokens = (tokens: number) =>
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "subagentSnapshot",
						agents: [
							{
								id: "tok-1111",
								parent: "parent",
								state: "succeeded",
								stopReason: "disabled",
								title: "Model summary",
								activity: "",
								tokens,
								output: "Model answer",
							},
						],
					},
				}),
			)
		})

	dispatchTokens(1)
	expect(screen.getByText("1 token")).toBeInTheDocument()
	expect(screen.getByText("Subagents were disabled in Experimental settings.")).toBeInTheDocument()
	expect(screen.getByText("Result")).toBeInTheDocument()

	dispatchTokens(2)
	expect(screen.getByText("2 tokens")).toBeInTheDocument()

	// Empty filter view in English before switching
	fireEvent.click(screen.getByRole("button", { name: "Active 0" }))
	expect(screen.getByText("No runs in this view.")).toBeInTheDocument()

	// Switch to Korean while open without losing active filter or agents
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentLanguage", language: "ko" } }))
	})
	await waitFor(() => {
		expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("서브 에이전트")
	})
	expect(document.documentElement.lang).toBe("ko")
	expect(screen.getByText("이 상태의 작업이 없습니다.")).toBeInTheDocument()

	// Switch to Japanese while open
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentLanguage", language: "ja" } }))
	})
	await waitFor(() => {
		expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("サブエージェント")
	})
	expect(document.documentElement.lang).toBe("ja")
	expect(screen.getByText("この表示に実行はありません。")).toBeInTheDocument()

	// Switch to All filter and back to English
	fireEvent.click(screen.getByRole("button", { name: "すべて 1" }))
	expect(screen.getByText("Model answer")).toBeInTheDocument()
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentLanguage", language: "en" } }))
	})
	await waitFor(() => {
		expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Subagents")
	})
	expect(document.documentElement.lang).toBe("en")
	expect(screen.getByText("2 tokens")).toBeInTheDocument()
})

it("shows the steps of a live run and hides the live text that they repeat", () => {
	render(<SubagentMonitor />)
	const steps = [
		{ kind: "task", text: "Find the login" },
		{ kind: "answer", text: "It is in **a.ts**." },
		{ kind: "message", text: "Check b.ts too" },
		{ kind: "correction", text: "raw correction" },
		{ kind: "note", text: "I will look." },
		{ kind: "tool", text: "read_file src/a.ts" },
		{ kind: "tool", text: "read_file src/b.ts", failed: true },
	].map((step, id) => ({ ...step, id }))
	const update = (change: object) =>
		act(() => {
			const agent = { id: "one", parent: "p", title: "Login", state: "running", activity: "", tokens: 0 }
			const agents = [{ ...agent, output: "I will look.", steps, ...change }]
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	update({})
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "selectSubagent", text: "one" })
	expect(screen.getByText("Find the login")).toBeInTheDocument()
	expect(screen.getByText("Follow-up message")).toBeInTheDocument()
	expect(screen.getByText("a.ts").tagName).toBe("STRONG")
	expect(screen.getByText("Asked the model to repeat an invalid tool call")).toBeInTheDocument()
	expect(screen.getByText("read_file src/b.ts (Failed)")).toBeInTheDocument()
	expect(screen.getAllByText("I will look.")).toHaveLength(1)
	expect(screen.queryByText("Live response")).toBeNull()
	update({ state: "succeeded", output: "It is in src/a.ts.", changes: [{ path: "src/new.ts", status: "added" }] })
	expect(screen.getByText("Changed files (1)")).toBeInTheDocument()
	expect(screen.getByText("src/new.ts")).toBeInTheDocument()
	expect(screen.getByText("It is in src/a.ts.")).toBeInTheDocument()
	fireEvent.click(screen.getByRole("button", { name: "Steps (7)" }))
	expect(screen.queryByText("Find the login")).toBeNull()
})

it("shows the request number with its limit, if one is set, and why a silent run stopped", () => {
	render(<SubagentMonitor />)
	const agent = { id: "one", parent: "p", title: "Slow", activity: "", tokens: 0, output: "" }
	const update = (change: object) =>
		act(() => {
			const agents = [{ ...agent, state: "running", phase: "request", request: 14, ...change }]
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	update({ requestLimit: 0 })
	expect(screen.getByText(/^Model request/)).toHaveTextContent(/^Model request 14$/)
	update({ requestLimit: 20 })
	expect(screen.getByText(/^Model request/)).toHaveTextContent(/^Model request 14\/20$/)
	update({ state: "cancelled", stopReason: "timeout" })
	expect(screen.getByRole("alert")).toHaveTextContent("nothing happened for 10 minutes.")
})

it("shows that the model thinks, and for how long it sent no data", () => {
	render(<SubagentMonitor />)
	const update = (live: object | undefined, state = "running") =>
		act(() => {
			const agent = { id: "one", parent: "parent", title: "Review", output: "", activity: "", tokens: 0 }
			const agents = [{ ...agent, state, phase: "request", request: 2, started: Date.now() - 400_000, live }]
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	const now = Date.now()
	update({ since: now, received: now, thinking: true })
	expect(screen.getByText(/^Thinking/)).toBeInTheDocument()
	expect(screen.queryByText(/No data from the model/)).toBeNull()
	update({ since: now - 65_000 })
	expect(screen.getByText(/No data from the model for 1:0/)).not.toHaveClass("text-vscode-editorWarning-foreground")
	update({ since: now - 300_000, received: now - 185_000, thinking: false })
	expect(screen.getByText(/No data from the model for 3:0/)).toHaveClass("text-vscode-editorWarning-foreground")
	update(undefined)
	expect(screen.queryByText(/No data from the model/)).toBeNull()
})
