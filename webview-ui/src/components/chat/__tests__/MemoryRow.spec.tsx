import { fireEvent, render, screen } from "@testing-library/react"

import { vscode } from "@src/utils/vscode"

import { MemoryRow } from "../MemoryRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

describe("MemoryRow", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it.each([
		["saved", { added: "new" }],
		["changed", { added: "new", removed: "old" }],
		["forgotten", { removed: "old" }],
	])("shows a %s memory with both buttons", (state, change) => {
		render(<MemoryRow ts={7} memory={{ scope: "project", ...change }} />)

		expect(screen.getByText(`chat:memory.${state}`)).toBeInTheDocument()
		for (const text of Object.values(change)) {
			expect(screen.getByText(text)).toBeInTheDocument()
		}

		fireEvent.click(screen.getByText("chat:memory.undo"))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "undoMemory", messageTs: 7 })
		fireEvent.click(screen.getByText("chat:memory.open"))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "openMemoryFile", text: "project" })
	})

	it("labels the old and the new text for screen readers, only when both show", () => {
		const { rerender } = render(<MemoryRow ts={7} memory={{ scope: "project", added: "new", removed: "old" }} />)

		for (const key of ["old", "new"]) {
			expect(screen.getByText(`chat:memory.${key}`)).toHaveClass("sr-only")
		}

		rerender(<MemoryRow ts={7} memory={{ scope: "project", added: "new" }} />)
		expect(screen.queryByText("chat:memory.new")).not.toBeInTheDocument()
	})

	it("offers no undo for an undone change", () => {
		render(<MemoryRow ts={7} memory={{ scope: "general", added: "new", undone: true }} />)

		expect(screen.getByText("chat:memory.undone")).toBeInTheDocument()
		expect(screen.queryByText("chat:memory.undo")).not.toBeInTheDocument()
		expect(screen.getByText("chat:memory.open")).toBeInTheDocument()
	})
})
