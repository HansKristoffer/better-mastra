/** Message parts and the tool-part rules the message, pending and action helpers share. */

import type { UIMessage } from 'ai'

export type MessagePart = UIMessage['parts'][number]

/** A tool call in a message, from a typed tool or a dynamic one. */
export type ToolPart = Extract<MessagePart, { readonly toolCallId: string }>

/** The call has its result: an output, an error, or the user's refusal. */
export function isFinishedState(state: ToolPart['state']): boolean {
	return (
		state === 'output-available' ||
		state === 'output-error' ||
		state === 'output-denied'
	)
}

/** A tool call the run has not finished: waiting for its input to run, or for an approval. */
export function isWaitingState(state: ToolPart['state']): boolean {
	return state === 'input-available' || state === 'approval-requested'
}

/** The parts of the model step that holds `parts[at]`: after the `step-start` at or before it, up to the next one. */
export function stepAround(
	parts: readonly MessagePart[],
	at: number
): MessagePart[] {
	// The tsconfig lib predates `findLastIndex`.
	const start = parts
		.slice(0, at + 1)
		.map((part) => part.type)
		.lastIndexOf('step-start')
	const end = parts.findIndex(
		(part, index) => index > at && part.type === 'step-start'
	)

	return parts.slice(start + 1, end === -1 ? undefined : end)
}
