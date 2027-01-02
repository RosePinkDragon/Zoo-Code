const NEEDED = ["spawn_agent", "wait_agent", "message_agent", "apply_agent_changes"]

/** How to work with agents. Small models need short and direct sentences. */
export function getAgentsSection({ tools }: { tools: ReadonlySet<string> }) {
	if (!NEEDED.every((tool) => tools.has(tool))) return ""
	return `====

AGENTS

- Do small and simple work yourself.
- Use agents for parts that are independent, large, or can run at the same time.
- An agent sees only your message, not this chat. Give it the goal, where to start, the facts that you know, and the exact answer that you want.
- Set edit to true if the agent must change files. Give a mode only if your mode cannot edit those files.

Follow this order:
1. Start the agents.
2. Do other work, or use wait_agent. Do not check the status again and again.
3. For important changes, you can start a reviewer with review_id. Send its findings to the first agent with message_agent.
4. If an agent changed files, use apply_agent_changes.
5. Then run the build or the tests yourself, if your mode can run commands.

If an agent did not finish, continue it with message_agent. Do not start a new agent for it.
Do not ask the user in the chat between these steps.`
}
