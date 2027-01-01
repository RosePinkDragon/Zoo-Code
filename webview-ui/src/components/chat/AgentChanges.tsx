import { useState } from "react"
import { FileDiff } from "lucide-react"
import type { ClineSayTool, SubagentSnapshot } from "@roo-code/types"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import { Button } from "@src/components/ui"
import CodeAccordion from "../common/CodeAccordion"

const CHANGE_MARKS = { added: "A", modified: "M", deleted: "D" }

export function AgentChangeList({ changes }: { changes: NonNullable<SubagentSnapshot["changes"]> }) {
	const { t } = useAppTranslation()
	const labels = {
		added: t("common:subagents.changes.added"),
		modified: t("common:subagents.changes.modified"),
		deleted: t("common:subagents.changes.deleted"),
	}
	return (
		<div className="mb-4">
			<h3 className="m-0 mb-2 text-xs font-medium text-vscode-descriptionForeground">
				{t("common:subagents.changes.title")} ({changes.length})
			</h3>
			<ul className="m-0 list-none p-0 text-sm">
				{changes.map(({ path, status }) => (
					<li key={path} className="flex gap-2 font-mono">
						<span title={labels[status]} aria-label={labels[status]}>
							{CHANGE_MARKS[status]}
						</span>
						<span className="min-w-0 [overflow-wrap:anywhere]">{path}</span>
					</li>
				))}
			</ul>
		</div>
	)
}

/** Asks the user before the changes of an agent go into the project, or are lost. */
export function AgentChangesCard({ tool }: { tool: ClineSayTool }) {
	const { t } = useAppTranslation()
	const [isExpanded, setIsExpanded] = useState(false)
	const values = { title: tool.agentTitle }
	return (
		<div>
			<div className="mb-2 flex items-center gap-2 font-bold">
				<FileDiff className="w-4 shrink-0" />
				<span className="min-w-0 [overflow-wrap:anywhere]">
					{tool.agentDiscards
						? t("common:subagents.changes.wantsToDiscard", values)
						: t("common:subagents.changes.wantsToApply", values)}
				</span>
			</div>
			{tool.agentDiscards && (
				<div className="mb-2 text-vscode-editorWarning-foreground">
					{t("common:subagents.changes.discardWarning")}
				</div>
			)}
			<AgentChangeList changes={tool.agentChanges ?? []} />
			{tool.agentDiffFile && (
				<div className="mb-2">
					<div className="mb-1 text-vscode-editorWarning-foreground">
						{t("common:subagents.changes.diffCut")}
					</div>
					<Button
						variant="secondary"
						className="border border-[var(--vscode-button-border,var(--vscode-contrastBorder,transparent))]"
						onClick={() => vscode.postMessage({ type: "openFile", text: tool.agentDiffFile })}>
						{t("common:subagents.changes.openDiff")}
					</Button>
				</div>
			)}
			{tool.diff && (
				<CodeAccordion
					code={tool.diff}
					language="diff"
					header={t("common:subagents.changes.showDiff")}
					isExpanded={isExpanded}
					onToggleExpand={() => setIsExpanded((value) => !value)}
				/>
			)}
		</div>
	)
}
