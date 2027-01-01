import type { ClineMessage, ClineSayTool } from "@roo-code/types"
import { safeJsonParse } from "./core"

const readTool = ({ say, text }: ClineMessage) => (say === "tool" ? safeJsonParse<ClineSayTool>(text) : undefined)

/** A line that shows a memory change. It does not tell where the chat stopped. */
export const isMemoryLine = (message: ClineMessage) => readTool(message)?.tool === "updateMemory"

/** Removes the messages from `index`. A change that the user can still undo stays, because its file stays. */
export const rewindMessages = (messages: ClineMessage[], index: number) => [
	...messages.slice(0, index),
	...messages.slice(index).filter((message) => isMemoryLine(message) && !readTool(message)?.memory?.undone),
]
