import * as vscode from "vscode"
import { SUBAGENT_SILENCE_MINUTES } from "@roo-code/types"
import { Package } from "../../../shared/package"

const DEFAULT_TIMEOUT_SECONDS = 600
const MIN_TIMEOUT_SECONDS = 1
const MAX_TIMEOUT_SECONDS = 3600
const NO_TIMEOUT_SILENCE_MINUTES = 60

function isValidTimeout(value: unknown): value is number {
	return typeof value === "number" && !isNaN(value) && value >= MIN_TIMEOUT_SECONDS && value <= MAX_TIMEOUT_SECONDS
}

export function getApiRequestTimeout(): number {
	const configTimeout = vscode.workspace
		.getConfiguration(Package.name)
		.get<number>("apiRequestTimeout", DEFAULT_TIMEOUT_SECONDS)

	const seconds = isValidTimeout(configTimeout) ? configTimeout : DEFAULT_TIMEOUT_SECONDS
	return Math.round(seconds * 1000)
}

/** The silence that ends a subagent run. It is not shorter than the time that one request can take. */
export function getSubagentSilenceMinutes(): number {
	const timeout = vscode.workspace
		.getConfiguration(Package.name)
		.get<number>("apiRequestTimeout", DEFAULT_TIMEOUT_SECONDS)
	// 0 is no timeout.
	if (timeout === 0) return NO_TIMEOUT_SILENCE_MINUTES
	return Math.max(SUBAGENT_SILENCE_MINUTES, Math.ceil(getApiRequestTimeout() / 60_000))
}
