import { randomUUID } from "node:crypto"
import {
	DEFAULT_SUBAGENT_CONCURRENCY,
	DEFAULT_SUBAGENT_REQUEST_LIMIT,
	subagentConcurrencySchema,
	type ClineMessage,
	type FinishedSubagent,
	type SubagentSnapshot,
	type SubagentStep,
} from "@roo-code/types"
import { getSubagentSilenceMinutes } from "../../api/providers/utils/timeout-config"
import type { ApiMessage } from "../task-persistence/apiMessages"
import { readFinishedSubagents } from "./history"

type State = SubagentSnapshot["state"]
type Owner = { readonly taskId: string; persistSubagentResult?: (approval: ClineMessage) => Promise<void> }
export type SubagentChange = Partial<
	Pick<
		SubagentSnapshot,
		"activity" | "output" | "tokens" | "phase" | "request" | "changes" | "live" | "unfinished"
	> & {
		step: Omit<SubagentStep, "id">
	}
>
const MAX_STEPS = 300
const MAX_MESSAGES = 8
const MAX_OUTPUT = 12000
const MAX_STEP_TEXT = 2000
export type SubagentWorker = (
	signal: AbortSignal,
	report: (change: SubagentChange) => void,
	id: string,
	takeMessages: () => string[],
) => Promise<string>
/** The user's queued messages. A new message ends a wait early, so that the parent can answer it. */
export interface UserMessages {
	waiting: () => boolean
	subscribe: (listener: () => void) => () => void
}
// The parent model does not need the times of the open request. Only the monitor shows them.
function forModel(snapshot: SubagentSnapshot): SubagentSnapshot {
	const copy = { ...snapshot }
	delete copy.live
	if (copy.unfinished && copy.ended !== undefined)
		copy.unfinished += " message_agent can continue this agent with its history and its copy."
	return copy
}
interface Run {
	owner: Owner
	callId: string
	snapshot: SubagentSnapshot
	controller: AbortController
	worker: SubagentWorker
	/** Follow-up messages that the worker has not read yet. */
	inbox: string[]
	/** An answer that the parent has not read yet. A follow-up must not replace it. */
	earlier?: string
	unread?: boolean
	approval?: ClineMessage
	/** The approvals of the follow-up messages. */
	followUps: ClineMessage[]
	saving?: Promise<void>
	/** Runs after the task released the run and its worker ended. */
	cleanUp?: () => Promise<void>
}

export function nextAgentState(state: State, event: "start" | "stop" | "success" | "failure"): State {
	if (state === "queued") return event === "start" ? "running" : event === "stop" ? "cancelled" : state
	if (state === "running") {
		if (event === "stop") return "stopping"
		if (event === "success") return "succeeded"
		if (event === "failure") return "failed"
	}
	if (state === "stopping" && (event === "success" || event === "failure")) return "cancelled"
	return state
}

/** The agent gave its answer, but the run did not do its work. */
export class UnfinishedError extends Error {}

export class SubagentManager {
	private pendingWrites = new Map<Promise<void>, Owner>()
	private runs = new Map<string, Run>()
	// The workers that did not end yet, also of released runs, with the ID of their task.
	private working = new Map<Promise<void>, string>()
	// History is display-only. It cannot hold a worker slot or keep a closed task alive.
	private history = new WeakMap<Owner, Map<string, FinishedSubagent>>()
	// Steps stay out of the snapshot because tool results copy the snapshot into the context of the parent.
	private stepLog = new WeakMap<Owner, Map<string, SubagentStep[]>>()
	private reminded = new WeakSet<object>()
	private listeners = new Set<() => void>()
	private limit = DEFAULT_SUBAGENT_CONCURRENCY
	private enabled = false
	private disposed = false
	private active = 0

	configure(enabled: boolean, limit?: number) {
		if (this.disposed) return
		this.limit = subagentConcurrencySchema.catch(DEFAULT_SUBAGENT_CONCURRENCY).parse(limit)
		this.enabled = enabled
		if (!enabled) for (const run of this.runs.values()) this.cancel(run, "disabled")
		this.pump()
	}

	subscribe(listener: () => void) {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}
	private notify() {
		for (const listener of this.listeners) listener()
	}

	restore(owner: Owner, messages: ClineMessage[], apiHistory: ApiMessage[]) {
		const approvals = new Set(messages)
		const byId = new Map(messages.filter((m) => m.messageId).map((m) => [m.messageId, m]))
		for (const [id, run] of this.runs) {
			if (run.owner !== owner || !run.approval) continue
			const find = (message: ClineMessage) =>
				approvals.has(message) ? message : message.messageId ? byId.get(message.messageId) : undefined
			const retained = find(run.approval)
			const followUps = run.followUps.map(find).filter((message) => message !== undefined)
			if (retained) run.approval = retained
			if (retained && followUps.length === run.followUps.length) {
				run.followUps = followUps
				continue
			}
			this.cancel(run)
			// This result can come from a follow-up that is no longer in the chat.
			if (retained) delete retained.subagentResult
			this.runs.delete(id)
			this.stepLog.get(owner)?.delete(id)
		}
		this.history.set(owner, readFinishedSubagents(owner.taskId, messages, apiHistory))
		this.notify()
	}

	// Keep live runs visible across chats. Finished results belong to the selected task.
	snapshots(owner?: Owner) {
		const agents = new Map<string, SubagentSnapshot>()
		for (const { snapshot, owner: parent } of this.runs.values()) {
			if (parent === owner || snapshot.ended === undefined) agents.set(snapshot.id, { ...snapshot })
		}
		if (owner) {
			for (const [id, result] of this.history.get(owner) ?? []) {
				if (!agents.has(id)) agents.set(id, { ...result })
			}
		}
		return [...agents.values()]
	}

	steps(id: string, owner?: Owner) {
		const parent = this.runs.get(id)?.owner ?? owner
		return parent && this.stepLog.get(parent)?.get(id)?.slice()
	}

	private addStep({ owner, snapshot }: Run, step: Omit<SubagentStep, "id">) {
		const log = this.stepLog.get(owner) ?? new Map<string, SubagentStep[]>()
		this.stepLog.set(owner, log)
		const steps = log.get(snapshot.id) ?? []
		log.set(snapshot.id, steps)
		const limit = step.kind === "answer" ? MAX_OUTPUT : MAX_STEP_TEXT
		steps.push({ ...step, id: (steps.at(-1)?.id ?? -1) + 1, text: step.text.trim().slice(0, limit) })
		// Keep the first step because it holds the task.
		if (steps.length > MAX_STEPS) steps.splice(1, 1)
	}

	private recordResult(run: Run) {
		const { snapshot, owner, approval } = run
		const state = snapshot.state === "stopping" ? "cancelled" : snapshot.state
		if (state === "running" || state === "queued") return
		const result = { ...snapshot, state, ended: snapshot.ended ?? Date.now() } satisfies FinishedSubagent
		if (approval) {
			approval.subagentResult = result
			if (owner.persistSubagentResult) {
				const saving = owner
					.persistSubagentResult(approval)
					.catch(() => {
						// Keep the in-memory result for the next normal parent save.
						console.error("Failed to persist a subagent result for task", owner.taskId)
					})
					.finally(() => {
						this.pendingWrites.delete(saving)
						if (run.saving === saving) {
							delete run.saving
							this.notify()
						}
					})
				run.saving = saving
				this.pendingWrites.set(saving, owner)
			}
		}
		const history = this.history.get(owner) ?? new Map<string, FinishedSubagent>()
		history.set(result.id, result)
		this.history.set(owner, history)
	}

	spawn(
		owner: Owner,
		callId: string,
		title: string,
		worker: SubagentWorker,
		approval?: ClineMessage,
		requestLimit = DEFAULT_SUBAGENT_REQUEST_LIMIT,
		cleanUp?: () => Promise<void>,
		mode?: string,
	) {
		if (this.disposed) throw new Error("Subagents are shutting down.")
		if (!this.enabled) throw new Error("Subagents are disabled.")
		const duplicate = Array.from(this.runs.values()).find((run) => run.owner === owner && run.callId === callId)
		if (duplicate) return duplicate.snapshot.id
		if (this.runs.size >= 64) {
			// The saved result of a finished run stays visible in its task.
			const oldest = Array.from(this.runs.values()).find((run) => run.snapshot.ended && !run.saving)
			if (!oldest) throw new Error("Too many subagents are waiting. Wait for some of them to finish.")
			this.runs.delete(oldest.snapshot.id)
			this.cleanUp(oldest)
		}
		const id = randomUUID()
		this.runs.set(id, {
			owner,
			callId,
			controller: new AbortController(),
			worker,
			inbox: [],
			followUps: [],
			approval,
			cleanUp,
			snapshot: {
				id,
				parent: owner.taskId,
				title: title.slice(0, 120),
				...(mode && { mode }),
				state: "queued",
				activity: "",
				output: "",
				tokens: 0,
				requestLimit,
			},
		})
		this.pump()
		return id
	}

	/** Sends a follow-up. An active run reads it before its next request. A finished run starts again. */
	message(owner: Owner, id: string, text: string, approval?: ClineMessage) {
		const run = this.messageTarget(owner, id)
		if (run.snapshot.ended !== undefined) this.requeue(run, run.unread)
		this.addStep(run, { kind: "message", text })
		run.inbox.push(text)
		if (approval) run.followUps.push(approval)
		this.pump()
		return forModel(run.snapshot)
	}

	private messageTarget(owner: Owner, id: string) {
		if (this.disposed || !this.enabled) throw new Error("Subagents are disabled.")
		const run = this.runs.get(id)
		if (!run || run.owner !== owner) {
			this.select(owner, [id])
			throw new Error("This agent is no longer available. Start a new agent and include the earlier result.")
		}
		if (run.snapshot.state === "stopping") throw new Error("This agent is stopping. Wait for it, then try again.")
		if (run.snapshot.ended === undefined && run.inbox.length >= MAX_MESSAGES)
			throw new Error("This agent has too many unread messages. Wait for its result first.")
		return run
	}

	private requeue(run: Run, keepAnswer = false) {
		const { snapshot } = run
		if (snapshot.output) this.addStep(run, { kind: "answer", text: snapshot.output })
		if (keepAnswer) run.earlier = snapshot.output
		run.unread = false
		run.controller = new AbortController()
		Object.assign(snapshot, { state: "queued", output: "", activity: "" })
		for (const key of [
			"started",
			"ended",
			"error",
			"stopReason",
			"unfinished",
			"silenceMinutes",
			"request",
			"phase",
			"live",
		] as const)
			delete snapshot[key]
	}

	private finish(run: Run) {
		const { snapshot } = run
		delete snapshot.live
		if (run.earlier) {
			// The new answer is complete. The earlier answer gets the space that remains.
			const space = MAX_OUTPUT - snapshot.output.length - 2
			const earlier = run.earlier.slice(0, Math.max(0, space))
			snapshot.output = [earlier, snapshot.output].filter(Boolean).join("\n\n")
			delete run.earlier
		}
		run.unread = true
	}

	/** Finished runs whose result the parent model has not read. */
	unread(owner: Owner) {
		return this.select(owner)
			.filter((run) => run.unread && run.snapshot.ended !== undefined)
			.map(({ snapshot }) => snapshot)
	}

	/** Throws if the run cannot get a message, so that the user does not approve one that fails. */
	messageDetails(owner: Owner, id: string) {
		const { title, mode } = this.messageTarget(owner, id).snapshot
		return { title, mode }
	}

	// Call this when a result goes to the parent model.
	private read(runs: Pick<Run, "snapshot" | "unread">[]) {
		for (const run of runs) if (run.snapshot.ended !== undefined) run.unread = false
		return runs.map(({ snapshot }) => forModel(snapshot))
	}

	private pump() {
		for (const run of this.runs.values()) {
			if (!this.enabled || this.active >= this.limit) break
			if (run.snapshot.state !== "queued") continue
			this.active++
			run.snapshot.state = nextAgentState(run.snapshot.state, "start")
			run.snapshot.started = Date.now()
			const work = this.execute(run)
			this.working.set(work, run.owner.taskId)
			void work.finally(() => this.working.delete(work))
		}
		this.notify()
	}

	private async execute(run: Run) {
		let answered = false
		const { snapshot, controller } = run
		let timer: ReturnType<typeof setTimeout> | undefined
		const silence = getSubagentSilenceMinutes()
		// Each report shows that the run is not silent.
		const restartTimer = () => {
			clearTimeout(timer)
			timer = setTimeout(() => this.cancel(run, "timeout", silence), silence * 60_000)
		}
		restartTimer()
		try {
			const result = await run.worker(
				controller.signal,
				({ step, ...change }) => {
					if (change.changes && snapshot.state !== "running") {
						// The last edit ended after a stop. The copy contains it, so the result must list it.
						snapshot.changes = change.changes
						if (this.runs.has(snapshot.id)) this.recordResult(run)
						this.notify()
					}
					if (snapshot.state !== "running") return
					restartTimer()
					if (step) this.addStep(run, step)
					Object.assign(snapshot, change)
					this.notify()
				},
				snapshot.id,
				() => run.inbox.splice(0),
			)
			snapshot.state = nextAgentState(snapshot.state, "success")
			if (snapshot.state === "succeeded") snapshot.output = result.slice(0, MAX_OUTPUT)
			answered = snapshot.state === "succeeded"
		} catch (error) {
			snapshot.state = nextAgentState(snapshot.state, "failure")
			// Other failures do not start again here, because they could fail again without end.
			answered = snapshot.state === "failed" && error instanceof UnfinishedError
			if (snapshot.state === "failed")
				snapshot.error = error instanceof Error ? error.message.slice(0, 500) : "Subagent failed."
		} finally {
			clearTimeout(timer)
			if (answered && run.inbox.length && this.runs.has(snapshot.id)) {
				// A message arrived during the last request. Answer it before the parent gets the result.
				if (snapshot.error)
					snapshot.output = `${snapshot.output.slice(0, MAX_OUTPUT - snapshot.error.length - 2)}\n\n${snapshot.error}`
				this.finish(run)
				this.requeue(run, true)
			} else {
				snapshot.ended = Date.now()
				// cancel() already recorded a cancelled run.
				if (snapshot.state !== "cancelled") {
					this.finish(run)
					if (this.runs.has(snapshot.id)) this.recordResult(run)
				}
			}
			if (!this.runs.has(snapshot.id)) this.cleanUp(run)
			this.active--
			this.pump()
		}
	}

	private cancel(run: Run, reason: SubagentSnapshot["stopReason"] = "user", silence?: number) {
		const { snapshot } = run
		const next = nextAgentState(snapshot.state, "stop")
		if (next === snapshot.state) return
		snapshot.state = next
		snapshot.stopReason = reason
		if (silence) {
			snapshot.silenceMinutes = silence
			snapshot.unfinished = `The run was silent for ${silence} minutes.`
		}
		if (next === "cancelled") {
			snapshot.ended = Date.now()
		}
		this.finish(run)
		// A parent can finish before an aborted worker unwinds.
		this.recordResult(run)
		run.controller.abort()
		this.notify()
	}

	stop(id: string, owner?: Owner) {
		const run = this.runs.get(id)
		if (!run || (owner && run.owner !== owner)) throw new Error("Unknown subagent ID.")
		this.cancel(run)
		// Do not announce a run that the parent stopped.
		if (owner) run.unread = false
		return { ...run.snapshot }
	}

	release(owner: Owner) {
		for (const [id, run] of this.runs) {
			if (run.owner !== owner) continue
			this.cancel(run)
			this.runs.delete(id)
			if (run.snapshot.ended !== undefined) this.cleanUp(run)
		}
		this.notify()
	}

	/** Stops the agents of these tasks and waits until their workers end. */
	async releaseTasks(taskIds: string[]) {
		for (const { owner } of this.runs.values()) if (taskIds.includes(owner.taskId)) this.release(owner)
		await Promise.all([...this.working].filter(([, id]) => taskIds.includes(id)).map(([work]) => work))
	}

	private cleanUp(run: Run) {
		run.cleanUp?.().catch((error) => console.error("Failed to clean up a subagent:", error))
	}

	/** Returns a finished run that has changes in its copy. Also finds runs from before a restart. */
	changedRun(owner: Owner, id: string) {
		const { snapshot } = this.select(owner, [id])[0]
		if (snapshot.ended === undefined) throw new Error("This agent is still active. Wait for its result first.")
		if (!snapshot.changes?.length) throw new Error("This agent has no changes that are still to apply.")
		return { ...snapshot }
	}

	/** Records that the changes of a run went into the project, or are discarded. */
	clearChanges(owner: Owner, id: string) {
		const { snapshot } = this.select(owner, [id])[0]
		snapshot.changes = []
		const run = this.runs.get(id)
		if (run) this.recordResult(run)
		this.notify()
	}

	/** Returns each finished run with open changes one time, so that a refused request cannot block the task. */
	takeUnapplied(owner: Owner) {
		return this.snapshots(owner).filter(({ parent, ended, changes }) => {
			if (parent !== owner.taskId || ended === undefined || !changes?.length || this.reminded.has(changes))
				return false
			this.reminded.add(changes)
			return true
		})
	}

	private select(owner: Owner, ids?: string[]): Pick<Run, "snapshot" | "saving" | "unread">[] {
		if (!ids) return Array.from(this.runs.values()).filter((run) => run.owner === owner)
		return ids.map((id) => {
			const run = this.runs.get(id)
			if (!run || run.owner !== owner) {
				// spawn() can drop a finished run to make room. Its result stays in the history.
				const finished = this.history.get(owner)?.get(id)
				if (finished) return { snapshot: finished }
				// Models can confuse the parent ID with a run ID. List the valid IDs so that they can recover.
				const known = this.select(owner)
					.slice(-8)
					.map(({ snapshot }) => snapshot.id)
				throw new Error(`Unknown subagent ID. Valid IDs: ${known.join(", ") || "none"}.`)
			}
			return run
		})
	}

	pendingIds(owner: Owner) {
		return this.select(owner)
			.filter(({ snapshot }) => snapshot.state === "queued" || snapshot.state === "running")
			.map(({ snapshot }) => snapshot.id)
	}

	status(owner: Owner, ids?: string[]) {
		const runs = this.select(owner, ids)
		if (ids) return this.read(runs)
		return runs.map(({ snapshot }) => ({ ...forModel(snapshot), output: snapshot.output.slice(0, 256) }))
	}

	async wait(owner: Owner, ids: string[], mode: "any" | "all", timeout: number, user?: UserMessages) {
		const runs = this.select(owner, ids)
		const settled = () =>
			runs[mode === "any" ? "some" : "every"]((run) => run.snapshot.ended !== undefined && !run.saving)
		if (!settled() && !user?.waiting())
			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer)
					unsubscribe()
					unsubscribeUser?.()
					resolve()
				}
				const timer = setTimeout(finish, timeout)
				const unsubscribeUser = user?.subscribe(() => {
					if (user.waiting()) finish()
				})
				const unsubscribe = this.subscribe(() => {
					if (
						this.disposed ||
						settled() ||
						runs.some(({ snapshot }) => !snapshot.ended && !this.runs.has(snapshot.id))
					)
						finish()
				})
			})
		return { timedOut: !settled(), agents: this.read(runs) }
	}

	// release() removes runs synchronously. Keep their writes until task or host cleanup can await them.
	async flushResults(owner?: Owner) {
		await Promise.all(
			[...this.pendingWrites].filter(([, task]) => !owner || task === owner).map(([write]) => write),
		)
	}

	// Do not let a stalled disk write block cleanup of other extension resources.
	// The timeout only stops waiting. It does not cancel the underlying writes.
	async shutdown() {
		this.dispose()
		if (!this.pendingWrites.size) return
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				this.flushResults(),
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						console.warn("Subagent result writes still pending at shutdown:", this.pendingWrites.size)
						resolve()
					}, 2000)
				}),
			])
		} finally {
			clearTimeout(timer)
		}
	}

	dispose() {
		if (this.disposed) return
		// Reject new work before firing abort handlers or notifying listeners.
		this.disposed = true
		this.enabled = false
		for (const run of this.runs.values()) this.cancel(run, "disabled")
		this.runs.clear()
		this.notify()
		this.listeners.clear()
	}
}

export const subagents = new SubagentManager()
