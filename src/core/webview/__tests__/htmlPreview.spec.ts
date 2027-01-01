import fs from "fs"
import path from "path"
import * as vscode from "vscode"

import { buildInteractiveDocument, showHtmlPreview } from "../htmlPreview"

vi.mock("vscode", () => ({ window: { createWebviewPanel: vi.fn() }, ViewColumn: { Beside: -2 } }))
vi.mock("../../../i18n", () => ({ t: (key: string) => key }))

describe("HTML preview panel", () => {
	it("blocks the network before any page content", () => {
		const page = buildInteractiveDocument("<p>Hi</p>")
		expect(page).toContain("default-src 'none'")
		expect(page).not.toMatch(/connect-src|https:/)
		expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<p>Hi</p>"))
		expect(page.indexOf("delete window.RTCPeerConnection")).toBeGreaterThan(0)
		expect(page.indexOf("delete window.RTCPeerConnection")).toBeLessThan(page.indexOf("<p>Hi</p>"))
	})

	it("uses the same chart colors as the chat", () => {
		const css = fs.readFileSync(path.resolve(__dirname, "../../../../webview-ui/src/index.css"), "utf8")
		const inChat = [...css.matchAll(/--zoo-chart-\d: (#\w+)/g)].map((match) => match[1])
		const inPanel = [...buildInteractiveDocument("").matchAll(/--zoo-chart-\d:(#\w+)/g)].map((match) => match[1])
		expect(inPanel).toHaveLength(16)
		expect(inPanel).toEqual(inChat)
	})

	it("gives the page no files, commands or messages, and reuses the panel until it closes", () => {
		let close = () => {}
		const create = vi.mocked(vscode.window.createWebviewPanel).mockImplementation(
			() =>
				({
					webview: { html: "" },
					reveal: vi.fn(),
					onDidDispose: (listener: () => void) => {
						close = listener
					},
				}) as unknown as vscode.WebviewPanel,
		)
		showHtmlPreview("<p>1</p>")
		showHtmlPreview("<p>2</p>")
		expect(create).toHaveBeenCalledTimes(1)
		expect(create.mock.calls[0][3]).toMatchObject({ localResourceRoots: [], enableCommandUris: false })
		const shown = create.mock.results[0].value as vscode.WebviewPanel
		expect(shown.webview.html).toContain("<p>2</p>")
		close()
		showHtmlPreview("<p>3</p>")
		expect(create).toHaveBeenCalledTimes(2)
	})
})
