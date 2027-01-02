import { providerIdentifiers } from "@roo-code/types"
import { asyncStreamFrom } from "../../../test-utils/stream"
import { handleProviderError } from "../../../api/providers/utils/error-handler"
import { rateLimitKey } from "../rate-limit"
import { runAgent } from "../runner"

const limited = (headers?: Record<string, string>) =>
	Object.assign(new Error("private response"), { status: 429, headers: new Headers(headers) })

/** A run that gets the errors first and then an answer. `sent` holds the time of each request. */
function run(key: string, errors: unknown[] = [], more: Partial<Parameters<typeof runAgent>[0]> = {}) {
	const controller = new AbortController()
	const sent: number[] = []
	const start = Date.now()
	const report = vi.fn()
	const result = runAgent({
		id: key,
		rateLimitKey: key,
		signal: controller.signal,
		message: "find",
		rules: "",
		allowed: [],
		reserve: vi.fn(),
		charge: vi.fn(),
		inspect: vi.fn(),
		report,
		canRetry: () => true,
		retryDelayMs: 1000,
		api: {
			createMessage: () => {
				sent.push(Date.now() - start)
				const error = errors[sent.length - 1]
				if (!error) return asyncStreamFrom([{ type: "text", text: "found" }])
				return (async function* () {
					yield* []
					throw error
				})()
			},
		},
		...more,
	})
	const outcome = result.catch((error: Error) => error.message)
	return { outcome, sent, report, controller }
}

describe("subagent rate limit", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: new Date("2030-01-01T00:00:00Z") })
		vi.spyOn(Math, "random").mockReturnValue(0)
	})
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it("lets all runs on the same server wait, but no other run", async () => {
		const first = run("same", [limited({ "retry-after": "20" })])
		await vi.advanceTimersByTimeAsync(0)
		const second = run("same")
		const other = run("other")
		await vi.advanceTimersByTimeAsync(19_999)
		expect(second.sent).toEqual([])
		expect(other.sent).toEqual([0])
		await vi.advanceTimersByTimeAsync(1)
		expect([await first.outcome, await second.outcome]).toEqual(["found", "found"])
		expect([first.sent, second.sent]).toEqual([[0, 20_000], [20_000]])
		expect(second.report).toHaveBeenCalledWith({
			phase: "retry",
			live: undefined,
			step: { kind: "retry", text: expect.any(String), wait: 20 },
		})
	})

	it.each([
		["seconds", limited({ "retry-after": "7" }), 7000],
		["a date", limited({ "retry-after": "Tue, 01 Jan 2030 00:00:30 GMT" }), 30_000],
		[
			"a wrapped error",
			handleProviderError(limited({ "retry-after": "9" }), "Test", { messageTransformer: String }),
			9000,
		],
		[
			"RetryInfo",
			Object.assign(limited(), {
				errorDetails: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "11s" }],
			}),
			11_000,
		],
		["no server value", limited(), 1000],
	])("uses the wait time from %s", async (name, error, wait) => {
		const request = run(name, [error])
		await vi.advanceTimersByTimeAsync(wait)
		expect(request.sent).toEqual([0, wait])
	})

	it.each([
		[0, 96_000],
		[1, 120_000],
	])("limits a wait to 2 minutes with the random value %d", async (random, wait) => {
		vi.mocked(Math.random).mockReturnValue(random)
		const request = run("long" + random, [limited({ "retry-after": "3600" })])
		await vi.advanceTimersByTimeAsync(wait)
		expect(request.sent).toEqual([0, wait])
	})

	it("adds a random spread", async () => {
		vi.mocked(Math.random).mockReturnValue(0.5)
		const request = run("spread", [limited({ "retry-after": "40" })])
		await vi.advanceTimersByTimeAsync(45_000)
		expect(request.sent).toEqual([0, 45_000])
	})

	it("ends a wait at once when the run is stopped", async () => {
		const request = run("stop", [limited({ "retry-after": "60" })])
		await vi.advanceTimersByTimeAsync(10)
		request.controller.abort()
		expect(await request.outcome).toContain("abort")
		expect(request.sent).toEqual([0])
	})

	it("tries five times again and then fails", async () => {
		const request = run("five", Array(9).fill(limited()))
		await vi.advanceTimersByTimeAsync(600_000)
		expect(await request.outcome).toBe("The model server is still busy after 5 retries (HTTP 429).")
		expect(request.sent).toHaveLength(6)
	})

	it("keeps two retries for other errors", async () => {
		const request = run("other-error", Array(9).fill({ status: 503 }))
		await vi.advanceTimersByTimeAsync(600_000)
		expect(await request.outcome).toContain("HTTP 503")
		expect(request.sent).toHaveLength(3)
	})

	it("does not use up the request limit", async () => {
		const request = run("limit", [limited(), limited(), limited()], { requestLimit: 1 })
		await vi.advanceTimersByTimeAsync(600_000)
		expect(await request.outcome).toBe("found")
		expect(request.sent).toHaveLength(4)
	})

	it("marks only the resend after a rate limit", async () => {
		const reserve = vi.fn()
		const request = run("resend", [limited(), { status: 503 }], { reserve })
		await vi.advanceTimersByTimeAsync(600_000)
		expect(await request.outcome).toBe("found")
		expect(reserve.mock.calls).toEqual([[false], [true], [false]])
	})

	it("does not retry without auto-approval", async () => {
		const request = run("manual", [limited()], { canRetry: () => false })
		expect(await request.outcome).toContain("HTTP 429")
		expect(request.sent).toHaveLength(1)
	})

	it("makes a key without secrets", () => {
		const key = rateLimitKey({
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://user:secret@host/v1?key=secret",
			openAiApiKey: "secret",
		})
		expect(key).toBe("openai|https://host/v1")
	})
})
