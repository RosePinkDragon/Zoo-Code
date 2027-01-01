import { act, fireEvent, render, screen } from "@/utils/test-utils"
import { vscode } from "@src/utils/vscode"

import MarkdownBlock from "../../MarkdownBlock"
import { buildStaticDocument } from "../HtmlPreview"
import { VisualBoundary } from "../VisualBoundary"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/context/ExtensionStateContext", () => ({ useExtensionState: () => ({ theme: "dark" }) }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("../../CodeBlock", () => ({ default: ({ source }: { source: string }) => <pre>{source}</pre> }))

const block = (language: string, code: string) => <MarkdownBlock markdown={`\`\`\`${language}\n${code}\n\`\`\``} />
const spec = (type: string, extra = {}) =>
	JSON.stringify({ type, labels: ["Mon", "Tue"], series: [{ name: "CI", data: [42, 38] }], ...extra })

describe("chart blocks", () => {
	it.each(["bar", "stacked-bar", "line", "area", "pie"])("draws a %s chart without invalid geometry", (type) => {
		const { container } = render(block("chart", spec(type, { title: "Build time" })))
		expect(screen.getByRole("img", { name: "Build time" })).toBeInTheDocument()
		expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/)
	})

	it("draws scatter points and bars with long names", () => {
		const { container, rerender } = render(
			block("chart", JSON.stringify({ type: "scatter", series: [{ name: "a", data: [[1, 2]] }] })),
		)
		expect(container.querySelectorAll("circle")).toHaveLength(1)
		rerender(block("chart", spec("bar", { labels: ["a".repeat(60), "b".repeat(60)] })))
		expect(container.querySelectorAll("path").length).toBeGreaterThanOrEqual(2)
		expect(container.innerHTML).not.toMatch(/NaN|Infinity/)
	})

	it("keeps the file name when a path is too long", () => {
		render(
			block("chart", spec("bar", { labels: ["src/core/webview/webviewMessageHandler.ts", "src/core/Task.ts"] })),
		)
		expect(screen.getByText(/^….*Handler\.ts$/)).toBeInTheDocument()
	})

	it("shows values from the keyboard and in the table", () => {
		render(block("chart", spec("line", { unit: "s" })))
		fireEvent.keyDown(screen.getByRole("img"), { key: "ArrowRight" })
		expect(screen.getByRole("status")).toHaveTextContent("42 s")
		fireEvent.click(screen.getByRole("button", { name: "common:chart.table" }))
		expect(screen.getByRole("table")).toHaveTextContent("Tue38 s")
	})

	it("shows unfinished JSON as code, and the error only when the text stops changing", () => {
		vi.useFakeTimers()
		try {
			render(block("chart", '{"type":"bar"'))
			expect(screen.queryByRole("alert")).not.toBeInTheDocument()
			act(() => vi.advanceTimersByTime(1500))
			expect(screen.getByRole("alert")).toBeInTheDocument()
			expect(screen.getByText('{"type":"bar"')).toBeInTheDocument()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("VisualBoundary", () => {
	it("shows the code when a visual fails, and tries again with new code", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {})
		const Broken = ({ code }: { code: string }) => {
			if (code.startsWith("bad")) throw new Error("cannot draw")
			return <b>drawn</b>
		}
		const view = (code: string) => (
			<VisualBoundary code={code} language="json">
				<Broken code={code} />
			</VisualBoundary>
		)
		const { rerender } = render(view("bad"))
		expect(screen.getByText("bad")).toBeInTheDocument()
		rerender(view("good"))
		expect(screen.getByText("drawn")).toBeInTheDocument()
		for (const code of ["bad again", "bad once more"]) {
			rerender(view(code))
			expect(screen.getByText(code)).toBeInTheDocument()
		}
		log.mockRestore()
	})
})

describe("HTML blocks", () => {
	it("never lets the inline preview run scripts", () => {
		render(block("html-preview", "<script>alert(1)</script><b>Hi</b>"))
		expect(screen.getByTitle("common:html.preview")).toHaveAttribute("sandbox", "allow-same-origin")
		const page = buildStaticDocument("<b>Hi</b>", "")
		expect(page).toContain("default-src 'none'")
		expect(page).not.toContain("script-src")
		expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<b>Hi</b>"))
	})

	it("starts a plain html block as code and opens the panel on request", () => {
		render(block("html", "<b>Hi</b>"))
		expect(screen.queryByTitle("common:html.preview")).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "common:html.run" }))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "openHtmlPreview",
			text: expect.stringContaining("<b>Hi</b>"),
		})
	})

	it("leaves other languages as code", () => {
		const { container } = render(block("json", "{}"))
		expect(container.querySelector("iframe")).toBeNull()
		expect(screen.queryByRole("button")).not.toBeInTheDocument()
	})
})
