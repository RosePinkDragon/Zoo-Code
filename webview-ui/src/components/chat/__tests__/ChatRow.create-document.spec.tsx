import { screen } from "@testing-library/react"
import { renderWithExtensionState } from "@/utils/test-utils"
import { ChatRowContent } from "../ChatRow"

vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("../../common/CodeBlock", () => ({ default: ({ source }: { source?: string }) => <pre>{source}</pre> }))

const show = (tool: object) =>
	renderWithExtensionState(
		<ChatRowContent
			message={{
				type: "ask",
				ask: "tool",
				ts: 1,
				text: JSON.stringify({ tool: "createDocument", path: "a.docx", content: "# Plan", ...tool }),
			}}
			isExpanded
			isLast={false}
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={vi.fn()}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={vi.fn()}
			isFollowUpAnswered={false}
		/>,
	)

describe("ChatRow - create_document", () => {
	it("shows the content, and no warning for a new file in the workspace", () => {
		show({})
		expect(screen.getByText("chat:createDocument.wants")).toBeInTheDocument()
		expect(screen.getByText("# Plan")).toBeInTheDocument()
		expect(screen.queryByText("chat:createDocument.replaces")).not.toBeInTheDocument()
	})

	it("shows each warning", () => {
		show({ replacesFile: true, isOutsideWorkspace: true, isProtected: true })
		for (const name of ["replaces", "outside", "protected"])
			expect(screen.getByText(`chat:createDocument.${name}`)).toBeInTheDocument()
	})
})
