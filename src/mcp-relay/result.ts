import type { CallToolResult } from '@modelcontextprotocol/client'

export type McpResultTextOptions = {
	/** The line a `resource_link` becomes, such as one that shows a file. Default `[link <uri>: <title>]`. */
	link?: (uri: string) => string
	/** Cuts the text to this many characters, with a note that it was cut. */
	maxChars?: number
}

/**
 * The text an agent reads for a tool result: each text block as it is, an
 * embedded text resource's text, a line per link, and a placeholder for an
 * image, audio or binary resource, which no block reaches the model as.
 * A result with no content gives its `structuredContent` as JSON, or a 2024
 * remote's `toolResult` (a string as it is, else as JSON). It does not look at
 * `isError`: the caller decides what an error result means.
 */
export function mcpResultText(
	result: CallToolResult,
	options: McpResultTextOptions = {}
): string {
	// A 2024 remote may answer `{ toolResult }` with no content.
	const content = result.content ?? []
	const legacy = (result as { toolResult?: unknown }).toolResult
	const text =
		content.length === 0 && result.structuredContent !== undefined
			? JSON.stringify(result.structuredContent)
			: content.length === 0 && legacy !== undefined
				? typeof legacy === 'string'
					? legacy
					: JSON.stringify(legacy)
				: content
						.map((block) => {
							switch (block.type) {
								case 'text':
									return block.text
								case 'resource':
									return 'text' in block.resource &&
										typeof block.resource.text === 'string'
										? block.resource.text
										: `[resource ${block.resource.uri}]`
								case 'resource_link':
									return options.link
										? options.link(block.uri)
										: `[link ${block.uri}${block.title ? `: ${block.title}` : ''}]`
								default:
									return `[${block.type} omitted]`
							}
						})
						.join('\n')
						.trim()
	const { maxChars } = options
	if (maxChars === undefined || maxChars <= 0 || text.length <= maxChars) {
		return text
	}
	return `${text.slice(0, maxChars)}\n[Truncated ${text.length - maxChars} characters.]`
}
