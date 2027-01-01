import { Component, type ReactNode } from "react"

import CodeBlock from "../CodeBlock"

interface Props {
	code: string
	language: string
	children: ReactNode
}

/** Shows the code when a visual cannot be drawn, so that one bad block does not remove the chat. */
export class VisualBoundary extends Component<Props, { hasError: boolean }> {
	override state = { hasError: false }

	static getDerivedStateFromError() {
		return { hasError: true }
	}

	// The code changes while the answer streams in. Try again with the new code.
	override componentDidUpdate(previous: Props) {
		if (this.state.hasError && previous.code !== this.props.code) this.setState({ hasError: false })
	}

	override render() {
		const { code, language, children } = this.props
		return this.state.hasError ? <CodeBlock source={code} language={language} /> : children
	}
}
