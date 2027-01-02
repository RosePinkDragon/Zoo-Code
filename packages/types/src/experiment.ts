import { z } from "zod"

import type { Keys, Equals, AssertEqual } from "./type-fu.js"

/**
 * ExperimentId
 */

export const experimentIds = [
	"preventFocusDisruption",
	"imageGeneration",
	"runSlashCommand",
	"parallelToolExecution",
	"dynamicThinkingEffort",
	"subagents",
	"memory",
] as const

export const experimentIdsSchema = z.enum(experimentIds)

export type ExperimentId = z.infer<typeof experimentIdsSchema>

/**
 * Experiments
 */

export const experimentsSchema = z.object({
	preventFocusDisruption: z.boolean().optional(),
	imageGeneration: z.boolean().optional(),
	runSlashCommand: z.boolean().optional(),
	parallelToolExecution: z.boolean().optional(),
	dynamicThinkingEffort: z.boolean().optional(),
	subagents: z.boolean().optional(),
	memory: z.boolean().optional(),
})

export type Experiments = z.infer<typeof experimentsSchema>

type _AssertExperiments = AssertEqual<Equals<ExperimentId, Keys<Experiments>>>

export const DEFAULT_SUBAGENT_CONCURRENCY = 2
export const MAX_SUBAGENT_CONCURRENCY = 8
export const subagentConcurrencySchema = z.number().int().min(1).max(MAX_SUBAGENT_CONCURRENCY)

/** The number of model requests that one subagent can make. The last one is for its summary. 0 is no limit. */
export const DEFAULT_SUBAGENT_REQUEST_LIMIT = 0
export const SUBAGENT_REQUEST_LIMITS = [0, 20, 50, 100, 200] as const
export const subagentRequestLimitSchema = z.union([z.literal(0), z.number().int().min(2).max(200)])

/** A run stops after this time without data or a finished tool. A longer API request timeout replaces it. */
export const SUBAGENT_SILENCE_MINUTES = 10

export const subagentChangeSchema = z.object({
	path: z.string().max(4096),
	status: z.enum(["added", "modified", "deleted"]),
})
export const MAX_SUBAGENT_CHANGES = 200

export const finishedSubagentSchema = z.object({
	id: z.string().uuid(),
	parent: z.string(),
	title: z.string().max(120),
	/** The mode of an editing agent, if the parent selected one. */
	mode: z.string().optional(),
	state: z.enum(["cancelled", "failed", "succeeded"]),
	activity: z.string().max(512),
	output: z.string().max(12000),
	tokens: z.number(),
	started: z.number().optional(),
	ended: z.number(),
	request: z.number().optional(),
	requestLimit: z.number().optional(),
	phase: z.enum(["request", "reading", "retry", "summary"]).optional(),
	stopReason: z.enum(["user", "timeout", "disabled"]).optional(),
	/** The silence that ended a run with the stop reason "timeout". */
	silenceMinutes: z.number().optional(),
	error: z.string().max(500).optional(),
	/** The files that an editing run changed in its own copy of the project. Read-only runs have no list. */
	changes: z.array(subagentChangeSchema).max(MAX_SUBAGENT_CHANGES).optional(),
})

export type FinishedSubagent = z.infer<typeof finishedSubagentSchema>

/** One entry in the activity log of a run. Only the monitor shows it. It is not saved or sent to the parent model. */
export interface SubagentStep {
	/** Increases by one for each step, also after old steps are dropped. */
	id: number
	kind: "task" | "message" | "answer" | "note" | "tool" | "correction" | "retry"
	text: string
	failed?: boolean
	/** The seconds that a retry waits because the server limits requests. */
	wait?: number
}

export interface SubagentSnapshot extends Omit<FinishedSubagent, "state" | "ended"> {
	state: "queued" | "running" | "stopping" | FinishedSubagent["state"]
	ended?: number
	/** Why the run ended before its task was complete. Only the parent model reads it. */
	unfinished?: string
	/** The open model request. Only a running agent has it. `received` is the time of the last data. */
	live?: { since: number; received?: number; thinking?: boolean }
	/** The monitor receives the steps of the selected run only. */
	steps?: SubagentStep[]
}
