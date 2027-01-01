/** The reviewer's answer for one exact command in one exact directory. */
export interface CommandReview {
	command: string
	cwd: string
	decision: "allow" | "ask"
	reason: string
}
