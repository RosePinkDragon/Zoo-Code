/** The reviewer's answer for one exact command in one exact directory. */
export interface CommandReview {
	command: string
	cwd: string
	decision: "allow" | "ask"
	reason: string
}

/** What the reviewer model must check. The user can replace this text in the settings. */
export const DEFAULT_REVIEW_INSTRUCTIONS = `Answer "safe" only if ALL of these are true:
- You are sure what the command does.
- It only reads or lists files, or creates a folder inside the workspace folder, or runs the project's own build, test, lint or format tools. It may read files outside the workspace folder, but it must not change them.
- It does not delete or overwrite work that is hard to get back.
- It does not download or install packages.
- It does not send data to another computer, or change system settings.
- It fits the task.
In every other case, or if you have any doubt, answer "ask".`
