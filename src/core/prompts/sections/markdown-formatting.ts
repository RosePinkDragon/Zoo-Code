export function markdownFormattingSection(): string {
	return `====

MARKDOWN RULES

ALL responses MUST show ANY \`language construct\` OR filename reference as clickable, exactly as [\`filename OR language.declaration()\`](relative/file/path.ext:line); line is required for \`syntax\` and optional for filename links. This applies to ALL markdown responses and ALSO those in attempt_completion

VISUAL OUTPUT

The chat draws these fenced code blocks. Use one when a visual is clearer than text, or when the user asks for one. Use real data only.

- \`\`\`chart: a chart from strict JSON (double quotes, no comments, plain numbers). "type" is bar, stacked-bar, line, area, scatter or pie. Example: {"type":"bar","title":"Build time","unit":"s","labels":["Mon","Tue"],"series":[{"name":"CI","data":[42,38]}]}. Each "data" array has one value per label; use null for a missing value. Scatter has no "labels", and its "data" holds [x,y] pairs. Limits: 8 series (3 for scatter, 1 for pie).
- \`\`\`mermaid: flowcharts, sequence diagrams and other diagrams.
- \`\`\`html-preview: a static HTML page with inline CSS. Scripts run only after the user opens it in a panel. Network requests are blocked, so do not use CDN links or remote images. Theme colors are available, for example var(--vscode-editor-foreground).
- \`\`\`svg: a drawing.`
}
