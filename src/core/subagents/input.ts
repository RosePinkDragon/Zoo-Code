import { z } from "zod"

// Self-hosted models often send the text "null", an empty text or an ID of zeros for an optional argument.
const EMPTY = /^\s*(?:null|none|nil|undefined|n\/a|[0-]{36})?\s*$/i
export const optional = <T extends z.ZodType>(schema: T) =>
	z.preprocess((value) => (typeof value === "string" && EMPTY.test(value) ? undefined : value), schema.nullish())

// They also send true and false as text.
const flag = z.union(
	[
		z.boolean(),
		z
			.string()
			.trim()
			.toLowerCase()
			.pipe(z.enum(["true", "false"]))
			.transform((value) => value === "true"),
	],
	"Use true, false or null.",
)
const runId = z.string().trim().uuid("Use the full ID that spawn_agent returned.")
// Some models send the list as JSON text, or send one ID without a list.
const runIds = z.preprocess((value) => {
	if (typeof value !== "string") return value
	try {
		const parsed: unknown = JSON.parse(value)
		return Array.isArray(parsed) ? parsed : [value]
	} catch {
		return [value]
	}
}, z.array(runId).max(8))
const message = z.string().trim().min(1).max(16000)

export const startInput = z
	.object({
		message,
		title: optional(z.string().trim().max(120)),
		edit: optional(flag),
		mode: optional(z.string().trim().max(200)),
		review_id: optional(
			z.string().trim().uuid("Use null to start a normal agent. To review an agent, use its full ID."),
		),
	})
	.strict()
export const messageInput = z.object({ id: runId, message }).strict()
export const applyInput = z.object({ id: runId, discard: optional(flag) }).strict()
export const stopInput = z.object({ id: runId })
export const statusInput = z.object({ ids: optional(runIds) })
export const waitInput = z.object({
	ids: runIds.refine((ids) => ids.length > 0, "Supply 1 to 8 IDs."),
	mode: optional(z.enum(["all", "any"])),
	timeout_ms: optional(z.coerce.number().int().min(1).max(120000)),
})

/** Checks the arguments of a tool call. The error is short, so that the model can correct its call. */
export function readInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
	const parsed = schema.safeParse(input)
	if (parsed.success) return parsed.data
	const problems = parsed.error.issues.map(({ path, message }) =>
		[path.join("."), message].filter(Boolean).join(": "),
	)
	throw new Error(`The arguments are not valid. ${problems.join(" ")}`)
}
