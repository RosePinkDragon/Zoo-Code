import delay from "delay"
import type { ProviderSettings } from "@roo-code/types"

// One wait is at most 2 minutes. The random spread adds up to a quarter.
const MAX_WAIT_MS = 120_000
const SPREAD = 0.25
const limits = new Map<string, { end: number; length: number }>()

/** The provider and its address. It holds no API key, also not one that is part of a URL. */
export function rateLimitKey(config: ProviderSettings) {
	const address = Object.entries(config).flatMap(([name, value]) =>
		/(BaseUrl|Endpoint|Region|ApiLine)$/i.test(name) && typeof value === "string" && value
			? [value.replace(/\/\/[^/]*@/, "//").split(/[?#]/)[0]]
			: [],
	)
	return [config.apiProvider, ...address.sort()].join("|")
}

/** All requests with this key wait. A shorter wait does not replace a longer one. */
export function limitRequests(key: string, ms: number) {
	const length = Math.min(ms, MAX_WAIT_MS / (1 + SPREAD))
	const end = Date.now() + length
	if (end > (limits.get(key)?.end ?? 0)) limits.set(key, { end, length })
}

export async function waitForRateLimit(key: string, signal: AbortSignal, onWait: (ms: number) => void) {
	// Another request can make the wait longer in the meantime.
	for (let limit = limits.get(key); limit && limit.end > Date.now(); limit = limits.get(key)) {
		const ms = limit.end - Date.now() + Math.random() * SPREAD * limit.length
		onWait(ms)
		await delay(ms, { signal })
	}
}
