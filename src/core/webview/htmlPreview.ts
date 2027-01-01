import * as vscode from "vscode"

import { t } from "../../i18n"
import { Package } from "../../shared/package"

/**
 * Scripts in the page can run, but the policy blocks requests such as fetch, images and sockets.
 * The panel has no local resource roots and no message handler, so the page cannot reach files,
 * settings or keys.
 */
const POLICY =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'"

// Keep these in step with the chart colors in webview-ui/src/index.css.
const DARK_COLORS = "#338ced #e76624 #00a888 #d28e05 #e24d8b #0aac23 #9887ef #eb6263".split(" ")
const LIGHT_COLORS = "#257de0 #f47230 #00b894 #f2a600 #ee7fac #008a17 #6a4ce2 #ec4647".split(" ")
const colors = (values: string[]) => values.map((value, i) => `--zoo-chart-${i + 1}:${value}`).join(";")
const STYLE =
	`body{padding:12px;${colors(DARK_COLORS)}}` +
	`body.vscode-light,body.vscode-high-contrast-light{${colors(LIGHT_COLORS)}}`

/**
 * Chromium has no policy for WebRTC, so remove it before the page runs. This is not a full block:
 * a script can get a new copy from a frame. The page holds only what the model wrote into it.
 */
const NO_WEBRTC = "<script>delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection</script>"

export function buildInteractiveDocument(html: string): string {
	return (
		`<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">` +
		`<style>${STYLE}</style>${NO_WEBRTC}</head><body>${html}</body></html>`
	)
}

let panel: vscode.WebviewPanel | undefined

/** Opens model-written HTML beside the editor. Later calls reuse the same panel. */
export function showHtmlPreview(html: string) {
	if (!panel) {
		const created = vscode.window.createWebviewPanel(
			`${Package.name}.htmlPreview`,
			t("common:htmlPreview.title"),
			vscode.ViewColumn.Beside,
			{ enableScripts: true, enableCommandUris: false, enableForms: false, localResourceRoots: [] },
		)
		created.onDidDispose(() => {
			if (panel === created) panel = undefined
		})
		panel = created
	} else {
		panel.reveal(undefined, true)
	}
	panel.webview.html = buildInteractiveDocument(html)
}
