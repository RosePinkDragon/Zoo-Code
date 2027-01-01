import { Split } from "lucide-react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"

function MonitorButton({ className }: { className: string }) {
	const { t } = useAppTranslation()
	return (
		<button className={className} onClick={() => vscode.postMessage({ type: "showSubagents" })}>
			{t("settings:experimental.SUBAGENTS.show")}
		</button>
	)
}

export function SubagentShortcut({ enabled }: { enabled?: boolean }) {
	return enabled ? (
		<MonitorButton className="mx-4 mb-1 self-start text-vscode-textLink-foreground hover:underline" />
	) : null
}

export function SubagentCard({
	content,
	agentTitle,
	agentEdits,
	agentMode,
}: {
	content?: string
	agentTitle?: string
	agentEdits?: boolean
	agentMode?: string
}) {
	const { t } = useAppTranslation()
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-center gap-2 font-semibold">
				<Split className="size-4" />
				{agentTitle
					? `${t("common:subagents.steps.message")}: ${agentTitle}`
					: t("settings:experimental.SUBAGENTS.name")}
			</div>
			{agentEdits && (
				<div className="text-vscode-descriptionForeground">{t("common:subagents.changes.ownCopy")}</div>
			)}
			{agentMode && <div>{t("common:subagents.changes.mode", { mode: agentMode })}</div>}
			<div className="whitespace-pre-wrap break-words">{content}</div>
			<MonitorButton className="self-start text-vscode-textLink-foreground hover:underline" />
		</div>
	)
}
