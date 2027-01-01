import type { ReactNode } from "react"

import { cn } from "@src/lib/utils"

export interface PreviewTab {
	id: string
	label: string
}

interface PreviewFrameProps {
	tabs: PreviewTab[]
	active: string
	onSelect: (id: string) => void
	actions?: ReactNode
	children: ReactNode
}

/** The shared card around visual output in the chat: a row of view buttons above the content. */
export function PreviewFrame({ tabs, active, onSelect, actions, children }: PreviewFrameProps) {
	return (
		<div className="overflow-hidden rounded-md border border-vscode-panel-border bg-vscode-editor-background">
			<div className="flex flex-wrap items-center gap-1 border-b border-vscode-panel-border px-2 py-1">
				{tabs.map(({ id, label }) => (
					<button
						key={id}
						type="button"
						aria-pressed={active === id}
						onClick={() => onSelect(id)}
						className={cn(
							"cursor-pointer rounded-sm border-none bg-transparent px-2 py-0.5 text-xs text-vscode-descriptionForeground hover:text-vscode-foreground",
							active === id && "bg-vscode-list-hoverBackground text-vscode-foreground",
						)}>
						{label}
					</button>
				))}
				{actions && <div className="ml-auto">{actions}</div>}
			</div>
			{children}
		</div>
	)
}
