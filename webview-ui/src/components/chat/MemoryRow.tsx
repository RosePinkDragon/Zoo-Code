import { Brain } from "lucide-react"
import type { ClineSayTool } from "@roo-code/types"
import { Button } from "@src/components/ui"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"

interface MemoryRowProps {
	ts: number
	memory: NonNullable<ClineSayTool["memory"]>
}

const Text = ({ old, children }: { old?: boolean; children: string }) =>
	old ? <del className="block text-vscode-descriptionForeground">{children}</del> : <div>{children}</div>

/** Shows one change of the saved memories, with a button to reverse it. */
export const MemoryRow = ({ ts, memory: { scope, added, removed, undone } }: MemoryRowProps) => {
	const { t } = useAppTranslation()
	const change = added === undefined ? "forgotten" : removed === undefined ? "saved" : "changed"

	return (
		<div className="flex flex-col gap-1">
			<div className="flex flex-wrap items-center gap-2">
				<Brain className="size-4 shrink-0" aria-hidden />
				<span className="font-bold">{t(`chat:memory.${undone ? "undone" : change}`)}</span>
				<span className="text-vscode-descriptionForeground">{t(`chat:memory.${scope}`)}</span>
				<span className="ml-auto flex gap-1">
					{!undone && (
						<Button
							variant="secondary"
							size="sm"
							onClick={() => vscode.postMessage({ type: "undoMemory", messageTs: ts })}>
							{t("chat:memory.undo")}
						</Button>
					)}
					<Button
						variant="ghost"
						size="sm"
						onClick={() => vscode.postMessage({ type: "openMemoryFile", text: scope })}>
						{t("chat:memory.open")}
					</Button>
				</span>
			</div>
			<div className="pl-6 break-words">
				{removed !== undefined && <Text old={!undone}>{removed}</Text>}
				{added !== undefined && <Text old={undone}>{added}</Text>}
			</div>
		</div>
	)
}
