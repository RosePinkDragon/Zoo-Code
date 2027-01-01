import * as vscode from "vscode"

import { openMention } from ".."

describe("openMention terminal", () => {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!

	afterEach(() => {
		Object.defineProperty(process, "platform", descriptor)
	})

	// Without an open terminal, the focus command starts the default shell.
	it.each([
		["win32", 0, 0],
		["win32", 1, 1],
		["linux", 0, 1],
	])("on %s with %i terminals runs the focus command %i times", async (platform, count, calls) => {
		Object.defineProperty(process, "platform", { value: platform })
		Object.assign(vscode.window, { terminals: Array.from({ length: count }, () => ({})) })
		const execute = vi.spyOn(vscode.commands, "executeCommand")
		execute.mockClear()

		await openMention("/workspace", "terminal")

		expect(execute).toHaveBeenCalledTimes(calls)
	})
})
