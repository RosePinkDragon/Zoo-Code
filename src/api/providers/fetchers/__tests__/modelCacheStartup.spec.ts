import { providerIdentifiers } from "@roo-code/types"

import type { RouterName } from "../../../../shared/api"
import type { ApiHandler } from "../../../index"
import { initializeModelCacheRefresh } from "../modelCache"

vi.mock("../../../../core/config/ContextProxy", () => ({ ContextProxy: {} }))

/** Returns the providers that the startup refresh contacted. */
async function refreshed(listProfiles: () => Promise<{ apiProvider?: string }[]>) {
	const contacted: RouterName[] = []
	const build = (provider: RouterName) =>
		({
			getModelCacheScope: () => ({ urlScoped: false, keyScoped: false, authScoped: false }),
			fetchModels: async () => {
				contacted.push(provider)
				return {}
			},
		}) as unknown as ApiHandler
	await initializeModelCacheRefresh(build, listProfiles)
	await vi.runAllTimersAsync()
	return contacted
}

describe("initializeModelCacheRefresh", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.spyOn(console, "error").mockImplementation(() => {})
	})
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it("contacts nobody when only a self-hosted provider is saved", async () => {
		expect(await refreshed(async () => [{ apiProvider: providerIdentifiers.openai }, {}])).toEqual([])
	})

	it("refreshes the list of a saved provider", async () => {
		expect(
			await refreshed(async () => [
				{ apiProvider: providerIdentifiers.ollama },
				{ apiProvider: providerIdentifiers.openrouter },
			]),
		).toEqual([providerIdentifiers.openrouter])
	})

	it("contacts nobody when the profiles cannot be read", async () => {
		expect(
			await refreshed(async () => {
				throw new Error("locked")
			}),
		).toEqual([])
	})
})
