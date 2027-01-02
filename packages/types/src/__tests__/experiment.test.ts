import { subagentRequestLimitSchema } from "../experiment.js"
import { experimentIds, experimentIdsSchema, experimentsSchema } from "../experiment.js"
import { globalSettingsSchema } from "../global-settings.js"

describe("dynamicThinkingEffort experiment", () => {
	it("is part of the experiment id enum", () => {
		expect(experimentIds).toContain("dynamicThinkingEffort")
		expect(experimentIdsSchema.safeParse("dynamicThinkingEffort").success).toBe(true)
	})

	it("parses enabled and disabled states", () => {
		expect(experimentsSchema.parse({ dynamicThinkingEffort: true })).toEqual({ dynamicThinkingEffort: true })
		expect(experimentsSchema.parse({ dynamicThinkingEffort: false })).toEqual({ dynamicThinkingEffort: false })
		expect(experimentsSchema.parse({})).toEqual({})
	})

	it("rejects non-boolean values", () => {
		expect(experimentsSchema.safeParse({ dynamicThinkingEffort: "yes" }).success).toBe(false)
		expect(experimentIdsSchema.safeParse("dynamic-thinking-effort").success).toBe(false)
	})
})

// Settings saved before the custom tools removal must still load.
describe("removed customTools experiment", () => {
	it("drops a saved customTools flag and keeps the other settings", () => {
		const saved = {
			experiments: { customTools: true, imageGeneration: true },
			disabledTools: ["custom_tool", "read_file"],
		}

		const result = globalSettingsSchema.safeParse(saved)

		expect(result.success).toBe(true)
		expect(result.data?.experiments).toEqual({ imageGeneration: true })
		expect(result.data?.disabledTools).toEqual(["custom_tool", "read_file"])
	})
})

describe("subagent request limit", () => {
	it("accepts no limit and the numbers that a user saved before", () => {
		for (const limit of [0, 2, 6, 12, 50, 200]) expect(subagentRequestLimitSchema.parse(limit)).toBe(limit)
		for (const limit of [-1, 1, 201, 2.5]) expect(subagentRequestLimitSchema.safeParse(limit).success).toBe(false)
	})
})
