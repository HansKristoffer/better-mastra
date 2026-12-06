/**
 * Doubles for the client and binding tests: a chat response from a list of
 * chunks, a short text answer, a streaming turn and a wait for a settled turn.
 */

import {
	createUIMessageStreamResponse,
	simulateReadableStream,
	type UIMessageChunk
} from 'ai'

import type { ChatSession } from './session'
import type { ChatTurnState, ChatUserTurn } from './turn'

/** A chat response that streams the chunks, then ends. */
export function chunkResponse(chunks: readonly UIMessageChunk[]): Response {
	return createUIMessageStreamResponse({
		stream: simulateReadableStream({
			chunks: [...chunks],
			initialDelayInMs: null,
			chunkDelayInMs: null
		})
	})
}

/** The chunks of an answer that is one text part. */
export function textAnswer(
	text: string,
	messageId = 'answer-1'
): UIMessageChunk[] {
	return [
		{ type: 'start', messageId },
		{ type: 'text-start', id: 't1' },
		{ type: 'text-delta', id: 't1', delta: text },
		{ type: 'text-end', id: 't1' },
		{ type: 'finish' }
	]
}

/** Waits until the turn is one of the kinds and no request runs. */
export async function settled(
	chat: ChatSession,
	kinds: readonly string[] = ['idle', 'failed', 'waiting']
) {
	for (let tick = 0; tick < 200; tick += 1) {
		await new Promise((resolve) => setTimeout(resolve, 1))

		if (
			kinds.includes(chat.getSnapshot().turn.kind) &&
			chat.chat.status !== 'submitted' &&
			chat.chat.status !== 'streaming'
		) {
			return
		}
	}

	throw new Error(`Turn did not settle: ${chat.getSnapshot().turn.kind}`)
}

/** A user turn as a new message starts it. */
export const userTurn = (queued?: string): ChatUserTurn => ({
	queued,
	retried: false,
	followUps: 0,
	answering: [],
	resumedRunIds: [],
	resume: undefined,
	watching: false
})

export const streamingTurn: ChatTurnState = {
	kind: 'streaming',
	userTurn: userTurn()
}
