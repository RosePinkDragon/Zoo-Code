import type OpenAI from "openai"

const DESCRIPTION = `Create a Word (.docx), PowerPoint (.pptx) or Excel (.xlsx) file from Markdown. Use this tool when the user asks for a document, a presentation or a spreadsheet. Do not write a script for this.

The file name extension selects the format:
- .docx: headings, lists, tables, code and quotes keep their form. A chart becomes a table of its values.
- .pptx: each "#" or "##" heading starts a slide, and "#" with a short text is a title slide. Write short bullet points, not long paragraphs. Long content continues on the next slide.
- .xlsx: each table becomes a sheet with the name of the heading before it. Other text is left out. Write plain numbers. Simple formulas such as =SUM(B2:B5) work. The header is row 1.

For a chart, use a code block with the language "chart" and JSON, for example:
\`\`\`chart
{"type":"bar","title":"Cost","unit":"%","labels":["Q1","Q2"],"series":[{"name":"Card","data":[3.1,1.4]}]}
\`\`\`
The types are bar, stacked-bar, line, area, scatter (data has [x, y] pairs, and no labels) and pie.

The tool replaces a file that has the same path. It cannot change a part of a file.`

export default {
	type: "function",
	function: {
		name: "create_document",
		description: DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "The file path, relative to the workspace. It must end in .docx, .pptx or .xlsx.",
				},
				content: { type: "string", description: "The full content of the document in Markdown." },
			},
			required: ["path", "content"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
