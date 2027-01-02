import type { ClineMessage } from "@roo-code/types"
import { SubagentManager, nextAgentState, type SubagentWorker } from "../manager"

const owner = { taskId: "parent" }
function setup(limit = 2) {
	const manager = new SubagentManager()
	manager.configure(true, limit)
	return manager
}

describe("SubagentManager", () => {
	it("makes room for new runs by dropping the oldest finished run", async () => {
		const manager = setup(8)
		const first = manager.spawn(owner, "0", "first", async () => "done")
		for (let i = 1; i < 64; i++) manager.spawn(owner, String(i), "run", () => new Promise(() => {}))
		await vi.waitFor(() => expect(manager.status(owner, [first])[0].state).toBe("succeeded"))
		const next = manager.spawn(owner, "64", "next", async () => "done", undefined, 30)
		expect(manager.snapshots(owner).find(({ id }) => id === next)?.requestLimit).toBe(30)
		expect(manager["runs"].has(first)).toBe(false)
		// The result stays visible in its task.
		expect(manager.snapshots(owner).find(({ id }) => id === first)?.output).toBe("done")
		expect(() => manager.spawn(owner, "65", "too many", async () => "")).toThrow("Too many subagents")
		manager.dispose()
	})

	it("stops the agents of a deleted task and waits for their workers", async () => {
		const manager = setup(2)
		let end = () => {}
		let signal: AbortSignal | undefined
		manager.spawn(owner, "a", "deleted", (given) => {
			signal = given
			return new Promise<string>((resolve) => (end = () => resolve("")))
		})
		const other = { taskId: "other" }
		const kept = manager.spawn(other, "b", "kept", () => new Promise(() => {}))
		let ended = false
		const released = manager.releaseTasks([owner.taskId]).then(() => (ended = true))
		expect(signal?.aborted).toBe(true)
		await Promise.resolve()
		expect(ended).toBe(false)
		end()
		await released
		expect(manager.status(other, [kept])[0].state).toBe("running")
		manager.dispose()
	})

	it("ends a wait on shutdown while the result of a queued run is still being saved", async () => {
		const manager = setup(1)
		const task = { ...owner, persistSubagentResult: () => new Promise<void>(() => {}) }
		manager.spawn(task, "a", "busy", () => new Promise(() => {}))
		const queued = manager.spawn(task, "b", "queued", async () => "", { type: "ask", ask: "tool", ts: 1 })
		const waiting = manager.wait(task, [queued], "all", 60_000)
		manager.dispose()
		expect((await waiting).agents[0].state).toBe("cancelled")
	})

	it("logs the steps of a run without adding them to the tool results", async () => {
		const manager = setup(1)
		const id = manager.spawn(owner, "a", "steps", async (_signal, report) => {
			report({ step: { kind: "task", text: "the task" } })
			for (let i = 0; i < 400; i++) report({ step: { kind: "tool", text: `read_file ${i}` } })
			report({ step: { kind: "note", text: "x".repeat(5000) } })
			return "done"
		})
		const { agents } = await manager.wait(owner, [id], "all", 1000)
		const steps = manager.steps(id, owner)!
		expect(steps).toHaveLength(300)
		expect(steps[0]).toEqual({ id: 0, kind: "task", text: "the task" })
		expect(steps.at(-1)!.id).toBe(401)
		expect(steps.at(-1)!.text).toHaveLength(2000)
		expect(agents[0]).not.toHaveProperty("steps")
		expect(agents[0]).not.toHaveProperty("step")
		manager.release(owner)
		expect(manager.steps(id, owner)).toHaveLength(300)
		expect(manager.steps(id, { taskId: "other" })).toBeUndefined()
		manager.dispose()
	})

	describe("follow-up messages", () => {
		// Answers with the messages that it took. Each call waits for release().
		const echo = () => {
			const gates: (() => void)[] = []
			const worker = vi.fn<SubagentWorker>(async (signal, _report, _id, take) => {
				const taken = take()
				await new Promise<void>((resolve) => {
					gates.push(resolve)
					signal.addEventListener("abort", () => resolve())
				})
				return `answer ${taken.join()}`
			})
			return { worker, release: () => vi.waitFor(() => gates.pop()!()) }
		}
		const wait = async (manager: SubagentManager, id: string) =>
			(await manager.wait(owner, [id], "all", 1000)).agents[0]

		it("starts a finished run again and reports each unread result once", async () => {
			const manager = setup(1)
			const { worker, release } = echo()
			const approval: ClineMessage = { type: "ask", ask: "tool", ts: 1 }
			const id = manager.spawn(owner, "a", "work", worker, approval)
			expect(manager.unread(owner)).toEqual([])
			await release()
			await vi.waitFor(() => expect(manager.unread(owner)).toHaveLength(1))
			expect((await wait(manager, id)).output).toBe("answer ")
			expect(manager.unread(owner)).toEqual([])

			expect(manager.message(owner, id, "fix it").state).toBe("running")
			expect(manager.pendingIds(owner)).toEqual([id])
			await release()
			expect(await wait(manager, id)).toMatchObject({ state: "succeeded", output: "answer fix it" })
			expect(approval.subagentResult?.output).toBe("answer fix it")
			expect(manager.steps(id, owner)).toMatchObject([
				{ kind: "answer", text: "answer" },
				{ kind: "message", text: "fix it" },
			])
			manager.dispose()
		})

		it("keeps an answer that the parent has not read", async () => {
			const manager = setup(1)
			const { worker, release } = echo()
			const id = manager.spawn(owner, "a", "work", worker)
			// The worker has already taken its messages, so this one arrives too late for the first answer.
			manager.message(owner, id, "also this")
			await release()
			await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(2))
			expect(manager.unread(owner)).toEqual([])
			await release()
			expect((await wait(manager, id)).output).toBe("answer \n\nanswer also this")
			manager.dispose()
		})

		it("continues a stopped run and does not announce a run that the parent stopped", async () => {
			const manager = setup(1)
			const { worker, release } = echo()
			const id = manager.spawn(owner, "a", "work", worker)
			manager.stop(id, owner)
			expect(() => manager.message(owner, id, "x")).toThrow("stopping")
			expect((await wait(manager, id)).state).toBe("cancelled")
			expect(manager.unread(owner)).toEqual([])
			manager.message(owner, id, "go on")
			await release()
			const agent = await wait(manager, id)
			expect(agent).toMatchObject({ state: "succeeded", output: "answer go on" })
			expect(agent.stopReason).toBeUndefined()
			manager.dispose()
		})

		it("drops a run when a rewind removes its follow-up", async () => {
			const manager = setup(1)
			const { worker, release } = echo()
			const approval: ClineMessage = { type: "ask", ask: "tool", ts: 1, messageId: "spawn" }
			const followUp: ClineMessage = { type: "ask", ask: "tool", ts: 2, messageId: "message" }
			const id = manager.spawn(owner, "a", "work", worker, approval)
			await release()
			await wait(manager, id)
			manager.message(owner, id, "fix it", followUp)
			await release()
			await wait(manager, id)
			manager.restore(owner, [{ ...approval }, { ...followUp }], [])
			expect(manager.messageDetails(owner, id)).toEqual({ title: "work", mode: undefined })
			const kept = { ...approval }
			manager.restore(owner, [kept], [])
			expect(kept.subagentResult).toBeUndefined()
			expect(() => manager.message(owner, id, "again")).toThrow("Unknown subagent ID")
			manager.dispose()
		})

		it("waits for a free slot and limits the number of unread messages", async () => {
			const manager = setup(1)
			const { worker, release } = echo()
			const id = manager.spawn(owner, "a", "work", worker)
			await release()
			await wait(manager, id)
			manager.spawn(owner, "b", "busy", echo().worker)
			for (let i = 0; i < 8; i++) expect(manager.message(owner, id, "m").state).toBe("queued")
			expect(() => manager.message(owner, id, "m")).toThrow("too many unread")
			expect(worker).toHaveBeenCalledTimes(1)
			manager.stop(id, owner)
			expect(manager.message(owner, id, "after a stop").state).toBe("queued")
			expect(() => manager.message({ taskId: "other" }, id, "m")).toThrow("Unknown subagent ID")
			manager.release(owner)
			expect(() => manager.message(owner, id, "m")).toThrow("no longer available")
			expect(() => manager.messageDetails(owner, id)).toThrow("no longer available")
			manager.dispose()
		})
	})

	it("still answers for a finished run that another task pushed out", async () => {
		const manager = setup(8)
		const first = manager.spawn(owner, "a", "first", async () => "done")
		const slow = manager.spawn(owner, "b", "slow", () => new Promise(() => {}))
		await vi.waitFor(() => expect(manager.status(owner, [first])[0].state).toBe("succeeded"))
		const waiting = manager.wait(owner, [first, slow], "all", 50)
		const ended = vi.fn()
		void waiting.then(ended)
		const other = { taskId: "other" }
		for (let i = 0; i < 63; i++) manager.spawn(other, String(i), "run", () => new Promise(() => {}))
		expect(manager["runs"].has(first)).toBe(false)
		await Promise.resolve()
		expect(ended).not.toHaveBeenCalled()
		expect(manager.status(owner, [first])[0].output).toBe("done")
		expect((await waiting).agents[0].output).toBe("done")
		expect(() => manager.status(other, [first])).toThrow("Unknown subagent ID")
		manager.dispose()
	})

	it("bounds shutdown without cancelling a delayed write or reopening the manager", async () => {
		vi.useFakeTimers()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		let finish!: () => void
		const write = new Promise<void>((resolve) => {
			finish = resolve
		})
		try {
			const manager = setup()
			const task = { ...owner, persistSubagentResult: () => write }
			manager.spawn(task, "a", "first", async () => "late", { type: "ask", ask: "tool", ts: 1 })
			const closed = vi.fn()
			const shutdown = manager.shutdown().then(closed)
			await vi.advanceTimersByTimeAsync(1999)
			expect(closed).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1)
			await shutdown
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("pending"), 1)
			expect(manager["pendingWrites"].size).toBe(1)
			manager.dispose()
			manager.configure(true)
			expect(() => manager.spawn(task, "b", "second", async () => "blocked")).toThrow("shutting down")
			finish()
			await manager.flushResults()
			expect(manager["pendingWrites"].size).toBe(0)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			finish()
			warn.mockRestore()
			vi.useRealTimers()
		}
	})

	it("retains partial output and reports failures separately", async () => {
		const manager = setup()
		const id = manager.spawn(owner, "a", "first", async (_, report) => {
			report({ output: "partial" })
			throw new Error("failed")
		})
		const result = await manager.wait(owner, [id], "all", 100)
		expect(result.agents[0]).toMatchObject({ state: "failed", error: "failed", output: "partial" })
	})
	it("identifies the run timeout separately from a user stop", async () => {
		vi.useFakeTimers()
		try {
			const manager = setup()
			const id = manager.spawn(
				owner,
				"a",
				"first",
				(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("late"))),
			)
			await vi.advanceTimersByTimeAsync(600000)
			expect(manager.status(owner, [id])[0]).toMatchObject({ state: "cancelled", stopReason: "timeout" })
		} finally {
			vi.useRealTimers()
		}
	})

	it("shares capacity between parents and waits for cleanup before admitting a queued run", async () => {
		const manager = setup()
		const other = { ...owner }
		let finish!: (answer: string) => void
		const first = manager.spawn(
			owner,
			"a",
			"first",
			() =>
				new Promise((resolve) => {
					finish = resolve
				}),
		)
		const second = manager.spawn(other, "b", "second", async () => "second")
		const third = manager.spawn(owner, "c", "third", async () => "third")
		expect(manager.snapshots().map((run) => run.state)).toEqual(["running", "running", "queued"])
		expect(manager.stop(first, owner).state).toBe("stopping")
		expect(manager.status(owner, [third])[0].state).toBe("queued")
		expect(() => manager.stop(second, owner)).toThrow()
		await expect(manager.wait(owner, [second], "all", 10)).rejects.toThrow()
		const waiting = manager.wait(owner, [first, third], "all", 1000)
		finish("late answer")
		const { agents, timedOut } = await waiting
		expect(timedOut).toBe(false)
		expect(agents.map((run) => [run.state, run.output])).toEqual([
			["cancelled", ""],
			["succeeded", "third"],
		])
	})
	it("keeps work alive after a timeout and cancels a queued run without starting it", async () => {
		const manager = setup(1)
		const first = manager.spawn(
			owner,
			"a",
			"first",
			(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("late"))),
		)
		const worker = vi.fn(async () => "never")
		const second = manager.spawn(owner, "b", "second", worker)
		expect(manager.spawn(owner, "b", "again", worker)).toBe(second)
		expect((await manager.wait(owner, [first], "any", 1)).timedOut).toBe(true)
		manager.stop(second, owner)
		expect((await manager.wait(owner, [first, second], "any", 10)).timedOut).toBe(false)
		manager.configure(false)
		expect((await manager.wait(owner, [first], "all", 100)).agents[0].state).toBe("cancelled")
		expect(worker).not.toHaveBeenCalled()
		expect(() => manager.spawn(owner, "c", "disabled", worker)).toThrow()
	})
	it("keeps active runs after a limit reduction and cancels only the released owner", async () => {
		const manager = setup()
		const other = { ...owner }
		const worker = (signal: AbortSignal) =>
			new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("cancelled")))
		const a = manager.spawn(owner, "a", "a", worker)
		const b = manager.spawn(other, "b", "b", worker)
		const start = vi.fn(async () => "answer")
		const c = manager.spawn(other, "c", "c", start)
		manager.configure(true, 1)
		const waiting = manager.wait(owner, [a], "all", 10000)
		manager.release(owner)
		await waiting
		expect(manager.status(other, [b])[0].state).toBe("running")
		expect(start).not.toHaveBeenCalled()
		manager.stop(b, other)
		const result = await manager.wait(other, [b, c], "all", 1000)
		expect(result.agents.map((run) => run.state)).toEqual(["cancelled", "succeeded"])
	})

	it("drains on a limit increase and releases capacity on failure", async () => {
		const manager = setup(1)
		const a = manager.spawn(owner, "a", "first", async () => {
			throw new Error("failed")
		})
		const b = manager.spawn(owner, "b", "second", async () => "ok")
		manager.configure(true, 2)
		expect(manager.status(owner, [b])[0].state).toBe("running")
		expect((await manager.wait(owner, [a, b], "all", 100)).agents.map((run) => run.state)).toEqual([
			"failed",
			"succeeded",
		])
		manager.release(owner)
		expect(manager.status(owner)).toEqual([])
	})
	it("lists only the caller's valid IDs when a model sends an unknown ID", async () => {
		const manager = new SubagentManager()
		manager.configure(true, 2)
		const owner = { taskId: "parent" }
		const other = { taskId: "other" }
		const own = manager.spawn(owner, "a", "a", async () => "done")
		const foreign = manager.spawn(other, "b", "b", async () => "done")
		await expect(manager.wait(owner, [own, "parent"], "all", 100)).rejects.toThrow(`Valid IDs: ${own}.`)
		expect(() => manager.status(owner, [foreign])).toThrow(`Valid IDs: ${own}.`)
		manager.dispose()
	})
	it("keeps terminal states stable across all short stop and completion races", () => {
		const events = ["start", "stop", "success", "failure"] as const
		const seen = new Set<string>()
		function explore(state: ReturnType<typeof nextAgentState>, depth: number) {
			seen.add(state)
			if (!depth) return
			for (const event of events) {
				const next = nextAgentState(state, event)
				if (["succeeded", "failed", "cancelled"].includes(state)) expect(next).toBe(state)
				if (state === "stopping") expect(["stopping", "cancelled"]).toContain(next)
				explore(next, depth - 1)
			}
		}
		explore("queued", 4)
		expect(seen.size).toBe(6)
	})
})
