import { useEffect, useRef, useState } from "react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"

import CodeBlock from "../CodeBlock"
import { useMermaidTheme } from "../mermaidTheme"
import { PreviewFrame } from "./PreviewFrame"

const MIN_HEIGHT = 60
const MAX_HEIGHT = 600

// The frame cannot read the variables of this page, so the host theme is copied into it.
const THEME_VARIABLES = [
	"--vscode-editor-background",
	"--vscode-editor-foreground",
	"--vscode-descriptionForeground",
	"--vscode-textLink-foreground",
	"--vscode-panel-border",
	"--vscode-font-family",
	...Array.from({ length: 8 }, (_, i) => `--zoo-chart-${i + 1}`),
]

/** The policy allows inline styles and embedded images. Scripts and every network request stay blocked. */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"

export function buildStaticDocument(html: string, theme: string): string {
	return (
		`<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">` +
		`<style>${theme}</style></head><body>${html}</body></html>`
	)
}

/** Theme values come from CSS. Drop any character that could close the style element. */
export function readThemeStyle(): string {
	const styles = getComputedStyle(document.body)
	const variables = THEME_VARIABLES.map((name) => `${name}:${styles.getPropertyValue(name).replace(/[<>{};]/g, "")}`)
	return (
		`:root{${variables.join(";")}}` +
		"body{margin:12px;background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);" +
		"font-family:var(--vscode-font-family);font-size:13px}a{color:var(--vscode-textLink-foreground)}"
	)
}

function StaticFrame({ code, title }: { code: string; title: string }) {
	const frame = useRef<HTMLIFrameElement>(null)
	const { signature } = useMermaidTheme()
	const [content, setContent] = useState(() => buildStaticDocument(code, readThemeStyle()))
	const [height, setHeight] = useState(MIN_HEIGHT)

	// Streaming changes the code many times per second. Reload the frame only after a pause.
	useEffect(() => {
		const timer = setTimeout(() => setContent(buildStaticDocument(code, readThemeStyle())), 300)
		return () => clearTimeout(timer)
	}, [code, signature])

	const measure = () => {
		const body = frame.current?.contentDocument?.body
		if (body) setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, body.scrollHeight + 24)))
	}

	// allow-same-origin only lets this page measure the content. Never add allow-scripts here:
	// both flags together would give the content full access to this page.
	return (
		<iframe
			ref={frame}
			title={title}
			sandbox="allow-same-origin"
			srcDoc={content}
			onLoad={measure}
			className="block w-full border-none"
			style={{ height }}
		/>
	)
}

interface HtmlPreviewProps {
	code: string
	language: "html" | "svg"
	/** A plain html block is often an example, so it starts as code. */
	startWithPreview: boolean
}

export default function HtmlPreview({ code, language, startWithPreview }: HtmlPreviewProps) {
	const { t } = useAppTranslation()
	const [tab, setTab] = useState(startWithPreview ? "preview" : "code")
	return (
		<PreviewFrame
			tabs={[
				{ id: "preview", label: t("common:html.preview") },
				{ id: "code", label: t("common:mermaid.tabs.code") },
			]}
			active={tab}
			onSelect={setTab}
			actions={
				language === "html" && (
					<button
						type="button"
						title={t("common:html.runHint")}
						onClick={() => vscode.postMessage({ type: "openHtmlPreview", text: code })}
						className="cursor-pointer rounded-sm border-none bg-transparent px-2 py-0.5 text-xs text-vscode-textLink-foreground hover:underline">
						{t("common:html.run")}
					</button>
				)
			}>
			{tab === "preview" ? (
				<StaticFrame code={code} title={t("common:html.preview")} />
			) : (
				<CodeBlock source={code} language={language === "svg" ? "xml" : "html"} />
			)}
		</PreviewFrame>
	)
}
