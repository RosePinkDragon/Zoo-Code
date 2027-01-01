import { applyInput, readInput, startInput, statusInput, waitInput } from "../input"

const id = "11111111-1111-4111-8111-111111111111"

describe("subagent tool arguments", () => {
	it.each(["null", "", " ", "None", "undefined", "N/A", "00000000-0000-0000-0000-000000000000", null, undefined])(
		"reads %j as an empty argument",
		(empty) => {
			expect(readInput(startInput, { message: "Fix it", title: empty, edit: empty, review_id: empty })).toEqual({
				message: "Fix it",
				title: empty === null ? null : undefined,
				edit: empty === null ? null : undefined,
				review_id: empty === null ? null : undefined,
			})
			expect(readInput(applyInput, { id, discard: empty }).discard ?? undefined).toBeUndefined()
			expect(readInput(statusInput, { ids: empty }).ids ?? undefined).toBeUndefined()
		},
	)

	it("reads values that a model sends as text", () => {
		expect(readInput(startInput, { message: "a", edit: "True", review_id: ` ${id} ` })).toMatchObject({
			edit: true,
			review_id: id,
		})
		expect(readInput(applyInput, { id, discard: "false" }).discard).toBe(false)
		expect(readInput(waitInput, { ids: JSON.stringify([id]), mode: "null", timeout_ms: "5000" })).toMatchObject({
			ids: [id],
			timeout_ms: 5000,
		})
		expect(readInput(waitInput, { ids: id }).ids).toEqual([id])
	})

	it("explains a wrong value in one short sentence", () => {
		const read = (input: object) => () => readInput(startInput, { message: "a", ...input })
		expect(read({ review_id: "Agent A" })).toThrow(
			"The arguments are not valid. review_id: Use null to start a normal agent. To review an agent, use its full ID.",
		)
		expect(read({ edit: "maybe" })).toThrow("edit: Use true, false or null.")
		expect(() => readInput(waitInput, { ids: [] })).toThrow("Supply 1 to 8 IDs.")
		expect(() => readInput(applyInput, { id: "A", discard: "yes" })).toThrow("full ID that spawn_agent returned")
	})
})
