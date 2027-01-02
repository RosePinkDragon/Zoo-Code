/**
 * General error handler for API provider errors
 * Transforms technical errors into user-friendly messages while preserving metadata
 *
 * This utility ensures consistent error handling across all API providers:
 * - Preserves HTTP status codes for UI-aware error display
 * - Maintains error details for retry logic (e.g., RetryInfo for 429 errors)
 * - Provides consistent error message formatting
 * - Enables telemetry and debugging with complete error context
 */

import i18n from "../../../i18n/setup"
import { isRequestAborted } from "./abort-signal"

/**
 * Handles API provider errors and transforms them into user-friendly messages
 * while preserving important metadata for retry logic and UI display.
 *
 * @param error - The error to handle
 * @param providerName - The name of the provider for context in error messages
 * @param options - Optional configuration for error handling
 * @returns A wrapped Error with preserved metadata (status, errorDetails, code)
 *
 * @example
 * // Basic usage
 * try {
 *   await apiClient.createMessage(...)
 * } catch (error) {
 *   throw handleProviderError(error, "OpenAI")
 * }
 *
 * @example
 * // With custom message prefix
 * catch (error) {
 *   throw handleProviderError(error, "Anthropic", { messagePrefix: "streaming" })
 * }
 */
/**
 * Whether the error carries a numeric HTTP status (SDK APIs expose it as
 * `status` or, for the AI SDK, `statusCode`).
 *
 * Use before classifying a failure purely by cancellation state: a terminal
 * API failure (401/429/5xx) can land in the same tick as an abort, and it must
 * keep its own identity so retry, backoff and the UI still see the provider
 * error instead of a cancellation.
 */
export function hasNumericHttpStatus(error: unknown): boolean {
	if (!error || typeof error !== "object") return false
	const candidate = error as { status?: unknown; statusCode?: unknown }
	for (const status of [candidate.status, candidate.statusCode]) {
		// Number.isFinite does not coerce, so it already rejects every non-number;
		// a separate typeof check would be dead weight (and an equivalent mutant).
		if (Number.isFinite(status)) return true
	}
	return false
}

/**
 * The numeric HTTP status carried by an error, or `undefined` when it carries none.
 * Same field order as hasNumericHttpStatus — `status` (most SDKs expose it that way)
 * before `statusCode` (the AI SDK's APICallError shape) — and only finite numbers,
 * so a null or stringy status never becomes a retry header or a telemetry property.
 */
export function getNumericHttpStatus(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined
	const candidate = error as { status?: unknown; statusCode?: unknown }
	// Number.isFinite does not coerce, so the value it accepted has to be handed back
	// with a cast: there is no narrower form for an already-validated unknown number.
	if (Number.isFinite(candidate.status)) return candidate.status as number
	return Number.isFinite(candidate.statusCode) ? (candidate.statusCode as number) : undefined
}

/** The seconds from a Google RetryInfo entry in `errorDetails`. */
export function getRetryInfoSeconds(errorDetails: unknown): number | undefined {
	if (!Array.isArray(errorDetails)) return undefined
	const info = errorDetails.find((detail) => detail?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo")
	const match = info?.retryDelay?.match?.(/^(\d+)s$/)
	return match ? Number(match[1]) : undefined
}

/** The wait time that the server asks for, from the error or one of its causes. */
export function getRetryAfterMs(error: unknown, depth = 0): number | undefined {
	if (!error || typeof error !== "object" || depth > MAX_CAUSE_DEPTH) return undefined
	const source = error as {
		retryAfterMs?: number
		headers?: unknown
		responseHeaders?: unknown
		errorDetails?: unknown
		cause?: unknown
	}
	if (source.retryAfterMs !== undefined) return source.retryAfterMs
	// SDKs give a Headers object or a plain object.
	const headers = (source.headers ?? source.responseHeaders) as
		{ get?: (name: string) => string | null; "retry-after"?: string } | undefined
	const header = headers?.get ? headers.get("retry-after") : headers?.["retry-after"]
	if (typeof header === "string" && header) {
		// The header holds seconds or a date.
		const seconds = Number(header)
		const ms = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1000
		if (Number.isFinite(ms)) return Math.max(0, ms)
	}
	const seconds = getRetryInfoSeconds(source.errorDetails)
	return seconds === undefined ? getRetryAfterMs(source.cause, depth + 1) : seconds * 1000
}

// Only known diagnostics are safe to copy into user-visible messages and history.
const transportMessages = new Set(["other side closed", "socket reset"])
const transportCodes = new Set([
	"ECONNABORTED",
	"ECONNRESET",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
])

function getTransportCauseDetails(cause: unknown): string[] {
	if (!cause || typeof cause !== "object") return []

	const details: string[] = []
	if ("message" in cause && typeof cause.message === "string" && transportMessages.has(cause.message)) {
		details.push(`cause: ${cause.message}`)
	}
	if ("code" in cause && typeof cause.code === "string" && transportCodes.has(cause.code)) {
		details.push(`code: ${cause.code}`)
	}
	return details
}

// Node and OpenSSL error codes, by the explanation that the user gets.
const connectionCodes = {
	untrustedCertificate: [
		"SELF_SIGNED_CERT_IN_CHAIN",
		"DEPTH_ZERO_SELF_SIGNED_CERT",
		"UNABLE_TO_GET_ISSUER_CERT",
		"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
		"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	],
	expiredCertificate: ["CERT_HAS_EXPIRED"],
	wrongCertificateName: ["ERR_TLS_CERT_ALTNAME_INVALID"],
	hostNotFound: ["ENOTFOUND", "EAI_AGAIN"],
	refused: ["ECONNREFUSED"],
	noAnswer: ["ETIMEDOUT", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"],
	notHttps: ["EPROTO", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_PACKET_LENGTH_TOO_LONG"],
}
const connectionGroups = new Map<unknown, string>(
	Object.entries(connectionCodes).flatMap(([group, codes]) => codes.map((code) => [code, group])),
)
const MAX_CAUSE_DEPTH = 8

/** Looks for a known code in the error, its causes and the errors of an AggregateError. */
function findConnectionCode(error: unknown, seen = new Set<unknown>(), depth = 0): string | undefined {
	if (!error || typeof error !== "object" || depth > MAX_CAUSE_DEPTH || seen.has(error)) return undefined
	seen.add(error)
	const { code, cause, errors } = error as { code?: unknown; cause?: unknown; errors?: unknown }
	if (typeof code === "string" && connectionGroups.has(code)) return code
	for (const next of [cause, ...(Array.isArray(errors) ? errors : [])]) {
		const found = findConnectionCode(next, seen, depth + 1)
		if (found) return found
	}
	return undefined
}

/**
 * Says why a request got no HTTP response, or returns `undefined`. The text holds only our own words
 * and a known code, because a cause can contain a proxy password or a private server name.
 */
export function explainConnectionError(error: unknown, signal?: AbortSignal): string | undefined {
	if (hasNumericHttpStatus(error) || isRequestAborted(error, signal)) return undefined
	if (error instanceof Error && error.message === "terminated") return undefined
	const code = findConnectionCode(error)
	return code && `${i18n.t(`common:errors.api.connection.${connectionGroups.get(code)}`)} (${code})`
}

/** Adds the explanation to the message. The error keeps its class, cause and other properties. */
export function addConnectionExplanation<T>(error: T, signal?: AbortSignal): T {
	const explanation = explainConnectionError(error, signal)
	if (explanation && error instanceof Error) error.message += ` ${explanation}`
	return error
}

export function handleProviderError(
	error: unknown,
	providerName: string,
	options?: {
		/** Custom message prefix (default: "completion") */
		messagePrefix?: string
		/** Custom message transformer */
		messageTransformer?: (msg: string) => string
	},
): Error {
	return wrapProviderError(error, providerName, options, true)
}

function wrapProviderError(
	error: unknown,
	providerName: string,
	options: Parameters<typeof handleProviderError>[2],
	logError: boolean,
): Error {
	const messagePrefix = options?.messagePrefix || "completion"

	if (error instanceof Error) {
		const anyErr = error as any
		const msg = anyErr?.error?.metadata?.raw || error.message || ""
		const details = msg === "terminated" ? getTransportCauseDetails(error.cause) : []
		const causeDetail = details.length ? ` (response stream ended unexpectedly; ${details.join("; ")})` : ""
		const explanation = explainConnectionError(error)
		// An error can pass this handler twice. Do not add the explanation again.
		const detail = explanation && !msg.includes(explanation) ? ` ${explanation}` : ""
		const displayMessage = msg + causeDetail + detail

		const transformedMessage = options?.messageTransformer?.(displayMessage)

		if (logError) {
			// A transformer can redact credentials. Never log the original stack or cause in that case.
			console.error(`[${providerName}] API error:`, {
				message: transformedMessage ?? msg,
				name: error.name,
				...(!options?.messageTransformer ? { stack: error.stack } : {}),
				status: anyErr.status,
				statusCode: anyErr.statusCode,
			})
		}

		let wrapped: Error

		// Special case: Invalid character/ByteString conversion error in API key
		// This is specific to OpenAI-compatible SDKs
		if (msg.includes("Cannot convert argument to a ByteString")) {
			wrapped = new Error(i18n.t("common:errors.api.invalidKeyInvalidChars"))
		} else {
			const finalMessage = transformedMessage ?? `${providerName} ${messagePrefix} error: ${displayMessage}`
			wrapped = new Error(finalMessage, options?.messageTransformer ? undefined : { cause: error })
		}

		// Preserve HTTP status and structured details for retry/backoff + UI
		// These fields are used by Task.backoffAndAnnounce() and ChatRow/ErrorRow
		// to provide status-aware error messages and handling. AI SDK errors (e.g.,
		// APICallError) expose the HTTP status as `statusCode` instead of `status`,
		// so fall back to it: a real 429 must reach Task.backoffAndAnnounce's .status check.
		// Only a numeric status can drive backoff: a null or nonnumeric status
		// would be echoed straight into the retry header, so take a numeric status
		// first and fall back to a numeric statusCode.
		const numericStatus = typeof anyErr.status === "number" ? anyErr.status : undefined
		const numericStatusCode = typeof anyErr.statusCode === "number" ? anyErr.statusCode : undefined
		const preservedStatus = numericStatus !== undefined ? numericStatus : numericStatusCode
		if (preservedStatus !== undefined) {
			;(wrapped as any).status = preservedStatus
		}
		if (anyErr.errorDetails !== undefined) {
			;(wrapped as any).errorDetails = anyErr.errorDetails
		}
		if (anyErr.code !== undefined) {
			;(wrapped as any).code = anyErr.code
		}
		// Keep only the wait time of the headers. A transformed error has no cause.
		const retryAfterMs = getRetryAfterMs(error)
		if (retryAfterMs !== undefined) {
			;(wrapped as Error & { retryAfterMs?: number }).retryAfterMs = retryAfterMs
		}
		// Preserve AWS-specific metadata if present (for Bedrock)
		if (anyErr.$metadata !== undefined) {
			;(wrapped as any).$metadata = anyErr.$metadata
		}

		return wrapped
	}

	// Non-Error: wrap with provider-specific prefix
	console.error(`[${providerName}] Non-Error exception:`, error)
	const wrapped = new Error(`${providerName} ${messagePrefix} error: ${String(error)}`)

	// Also try to preserve status for non-Error exceptions (e.g., plain objects with
	// status or statusCode, matching the AI SDK APICallError shape)
	const anyErr = error as any
	const plainStatus =
		typeof anyErr?.status === "number"
			? anyErr.status
			: typeof anyErr?.statusCode === "number"
				? anyErr.statusCode
				: undefined
	if (plainStatus !== undefined) {
		;(wrapped as any).status = plainStatus
	}

	return wrapped
}

/**
 * Specialized handler for OpenAI-compatible providers
 * Re-exports with OpenAI-specific defaults for backward compatibility
 */
export function handleOpenAIError(error: unknown, providerName: string): Error {
	return handleProviderError(error, providerName, { messagePrefix: "completion" })
}

/** Normalize transport termination raised while reading an SDK stream. Preserve all other errors as-is. */
export async function* describeOpenAIStreamErrors<T>(
	stream: AsyncIterable<T>,
	providerName: string,
): AsyncGenerator<T> {
	try {
		yield* stream
	} catch (error) {
		if (error instanceof Error && error.message === "terminated" && getTransportCauseDetails(error.cause).length) {
			// Task owns stream diagnostics and can suppress them after cancellation.
			throw wrapProviderError(error, providerName, undefined, false)
		}
		throw error
	}
}
