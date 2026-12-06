/**
 * The replies offered above the input after an answer: a fast model reads the
 * user's message and the answer, and returns up to three short replies the
 * user can tap, or none. They stream on the answer's own stream after its
 * `finish` and after its thread lock is released, as the transient
 * `data-reply-suggestions` part, sent again each time the list grows. A
 * failed or slow call offers nothing and never fails the turn.
 */

import { Agent } from '@mastra/core/agent'
import type { Mastra } from '@mastra/core/mastra'
import { RequestContext } from '@mastra/core/request-context'
import type { LanguageModel, UIMessageChunk } from 'ai'
import { z } from 'zod'
import { timeoutSignal } from 'hanzio'

import {
	REPLY_SUGGESTIONS_MAX,
	REPLY_SUGGESTIONS_PART,
	toReplySuggestions
} from '../protocol/index.js'
import { asAgentModel } from './agent.js'

/** One id, so each new list replaces the one before it in the client. */
const REPLY_SUGGESTIONS_PART_ID = 'reply-suggestions'
const DEFAULT_MAX_QUESTION_CHARS = 2_000
const DEFAULT_MAX_ANSWER_CHARS = 4_000
/** How long the replies may take before none are offered. */
const TIMEOUT_MS = 6_000
/** The least time between two updates of a list that did not grow. */
const EMIT_INTERVAL_MS = 120

export const replySuggestionsSchema = z.object({
	suggestions: z.array(z.string()).max(REPLY_SUGGESTIONS_MAX)
})

function clipText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

/**
 * The agent that writes the replies: no memory, no tools. `instructions` say
 * who the user talks to and what a useful reply is; the model is built per
 * call, so an environment without its key still starts.
 */
export function createReplySuggestionsAgent(input: {
	readonly id: string
	/** The agent's name in Studio and traces. Default the id. */
	readonly name?: string
	readonly instructions: string
	readonly model: () => LanguageModel
}): Agent {
	return new Agent({
		id: input.id,
		name: input.name ?? input.id,
		instructions: input.instructions,
		model: () => asAgentModel(input.model()),
		maxRetries: 0
	})
}

/** The one message the replies are written from, clipped to bound token cost. */
export function toReplySuggestionsMessage(
	question: string,
	answer: string,
	options: {
		readonly maxQuestionChars?: number
		readonly maxAnswerChars?: number
	} = {}
): string {
	const clippedQuestion = clipText(
		question,
		options.maxQuestionChars ?? DEFAULT_MAX_QUESTION_CHARS
	)
	const clippedAnswer = clipText(
		answer,
		options.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS
	)
	return `User: ${clippedQuestion}\nAssistant: ${clippedAnswer}`
}

/**
 * Streams the replies into `send`, each chunk the whole list so far: at once
 * when the list grows, otherwise at most every 120 ms, and the final list at
 * the end. Sends nothing when the model offers none, fails or runs out of time.
 */
export async function sendReplySuggestions(input: {
	readonly mastra: Mastra
	readonly agentId: string
	readonly question: string
	readonly answer: string
	/** Values the cost reports read, such as the user id. */
	readonly requestContext?: RequestContext
	/** The turn's signal: the client stopping ends the call. */
	readonly signal: AbortSignal
	readonly send: (chunk: UIMessageChunk) => void
	readonly onError: (error: unknown) => void
}): Promise<void> {
	const abortSignal = timeoutSignal(TIMEOUT_MS, input.signal)

	try {
		const stream = await input.mastra.getAgentById(input.agentId).stream(
			[
				{
					role: 'user',
					content: toReplySuggestionsMessage(input.question, input.answer)
				}
			],
			{
				structuredOutput: { schema: replySuggestionsSchema },
				requestContext: input.requestContext ?? new RequestContext(),
				abortSignal,
				tracingOptions: { tags: ['surface:reply-suggestions'] }
			}
		)
		let sent: readonly string[] = []
		let latest: readonly string[] = []
		let lastEmitAt = 0
		const emit = () => {
			sent = latest
			lastEmitAt = Date.now()
			input.send({
				type: REPLY_SUGGESTIONS_PART,
				id: REPLY_SUGGESTIONS_PART_ID,
				data: { suggestions: latest },
				transient: true
			})
		}
		const isSent = () => JSON.stringify(latest) === JSON.stringify(sent)

		for await (const partial of stream.objectStream) {
			const replies = toReplySuggestions(partial.suggestions ?? [])
			if (replies.length === 0) continue

			latest = replies
			if (isSent()) continue
			if (
				replies.length > sent.length ||
				Date.now() - lastEmitAt >= EMIT_INTERVAL_MS
			) {
				emit()
			}
		}

		if (latest.length > 0 && !isSent()) emit()

		// A failed model call ends the stream rather than throwing.
		if (stream.error) throw stream.error
	} catch (error) {
		if (!abortSignal.aborted) input.onError(error)
	}
}
