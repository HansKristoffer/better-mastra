/**
 * The turn view: what a chat panel draws from a session besides its
 * messages, read in one place so every client agrees on it. Whether the turn
 * is busy, the message it holds, why it ended without its answer, whether a
 * "Thinking…" row has to cover the gap, the approval it waits for, and which
 * answer is the newest. The app keeps only the sentences it shows.
 */

import { APICallError, type UIMessage } from 'ai'
import { typedSwitch } from 'hanzio'

import type { ChatSnapshot } from './chat.js'
import { isShowingProgress, readStopReason } from './messages.js'
import { type PendingApproval, pendingApproval } from './pending.js'
import type { ChatSessionSnapshot } from './session.js'
import {
	type ChangeMark,
	canTryAgain,
	type ChatTurnFailure,
	isChatTurnBusy
} from './turn.js'

// TYPES

/**
 * Why the turn shows no answer: a failed turn's failure, or an answer the
 * server stopped early. `canRetry` is whether Try again is offered. Switch
 * over `kind` for the sentence; over `code` for a refusal and `reason` for a
 * stop, with a default for the codes the app does not name.
 */
export type TurnProblem =
	| { readonly kind: 'connection-lost'; readonly canRetry: boolean }
	| { readonly kind: 'follow-up-budget-exhausted'; readonly canRetry: boolean }
	/** The model reached its output-token limit: Try again writes the answer again. */
	| { readonly kind: 'truncated'; readonly canRetry: boolean }
	| {
			readonly kind: 'server-error'
			readonly status: number
			/**
			 * The sentence the server's stream ended with, such as its one
			 * localized error message, to show as it is; undefined when the
			 * failure did not come from the stream.
			 */
			readonly message: string | undefined
			/** The error the request failed with, for logs: a transport error's text is not for the user. */
			readonly error: Error | undefined
			readonly canRetry: boolean
	  }
	| {
			readonly kind: 'refused'
			/** The refusal code, such as `usage_limited`, `message_too_long` or `turn_in_progress`. */
			readonly code: string
			/** When the server said to try again, such as a usage limit's reset. */
			readonly retryAfterSeconds: number | undefined
			readonly canRetry: boolean
	  }
	| {
			/** The answer ended, but the server stopped it early. */
			readonly kind: 'stopped'
			/** `readStopReason`, such as `tool_call_budget` (`TOOL_CALL_BUDGET_STOP_REASON`). */
			readonly reason: string
			readonly canRetry: false
	  }

/** The status a chat list draws from, such as Nuxt UI's `UChatMessages`: `submitted` shows its "Thinking…" row. */
export type TurnListStatus = 'ready' | 'submitted' | 'streaming'

export interface TurnView {
	/** A user turn runs: Stop is offered and a new message queues (`isChatTurnBusy`). */
	readonly busy: boolean
	/** The turn waits for the user to answer an approval or apply a suspended run. */
	readonly waiting: boolean
	/** The message the user sent while the turn runs; it goes out when the turn ends. */
	readonly queued: string | undefined
	/** Why the turn ended without its answer, or null. */
	readonly problem: TurnProblem | null
	/** `submitted` while the thread loads or `thinking`, `streaming` while the answer shows the work, otherwise `ready`. */
	readonly listStatus: TurnListStatus
	/** The turn is busy and nothing on screen shows the work: a "Thinking…" row covers the gap. */
	readonly thinking: boolean
	/** The first approval the turn waits for, with the input its tool would run with; null when none waits. */
	readonly pendingApproval: PendingApproval | null
	/** The newest assistant message: it stays open while `busy`. */
	readonly latestAssistantId: string | undefined
	/** What became of each change that stopped waiting without an answer, so `toolPartStatus(part, view)` reads it. */
	readonly changeMarks: ReadonlyMap<string, ChangeMark>
}

export interface TurnViewOptions {
	/** The app shows streaming reasoning, so it counts as progress. */
	readonly reasoningVisible?: boolean
	/** Whether the newest answer draws other progress, such as an activity list with a "Working on it" header. */
	readonly showsProgress?: (message: UIMessage) => boolean
	/** The thread's stored page is loading. */
	readonly loading?: boolean
}

// CONSTANTS

const NO_CHANGE_MARKS: ReadonlyMap<string, ChangeMark> = new Map()

// FUNCTIONS

/**
 * The turn view of a session: pass `session.getSnapshot()` and
 * `session.chat.getSnapshot()`, or the framework bindings' state. Pure, so a
 * computed or a memo can hold it.
 */
export function readTurnView(
	snapshot: Pick<ChatSessionSnapshot, 'turn'> &
		Partial<Pick<ChatSessionSnapshot, 'changeMarks'>>,
	chat: Pick<ChatSnapshot, 'messages' | 'error'>,
	options: TurnViewOptions = {}
): TurnView {
	const { turn } = snapshot
	const { messages } = chat
	const busy = isChatTurnBusy(turn)
	const newest = messages.at(-1)
	const thinking =
		busy &&
		!isShowingProgress(messages, {
			reasoningVisible: options.reasoningVisible ?? false
		}) &&
		!(newest?.role === 'assistant' && options.showsProgress?.(newest) === true)

	return {
		busy,
		waiting: turn.kind === 'waiting',
		queued: 'userTurn' in turn ? turn.userTurn.queued : undefined,
		problem:
			turn.kind === 'failed'
				? problemOf(turn.failure, chat.error)
				: turn.kind === 'idle'
					? stoppedProblem(newest)
					: null,
		listStatus:
			options.loading === true || thinking
				? 'submitted'
				: busy
					? 'streaming'
					: 'ready',
		thinking,
		pendingApproval: pendingApproval(turn, messages),
		latestAssistantId: latestAssistantIdOf(messages),
		changeMarks: snapshot.changeMarks ?? NO_CHANGE_MARKS
	}
}

function problemOf(
	failure: ChatTurnFailure,
	error: Error | undefined
): TurnProblem {
	const canRetry = canTryAgain(failure)

	return typedSwitch(failure, 'kind', {
		refused: ({ refusal }): TurnProblem => ({
			kind: 'refused',
			code: refusal.code,
			retryAfterSeconds: refusal.retryAfterSeconds,
			canRetry
		}),
		'server-error': ({ status }): TurnProblem => ({
			kind: 'server-error',
			status,
			message: streamSentenceOf(error),
			error,
			canRetry
		}),
		'connection-lost': (): TurnProblem => ({
			kind: 'connection-lost',
			canRetry
		}),
		'follow-up-budget-exhausted': (): TurnProblem => ({
			kind: 'follow-up-budget-exhausted',
			canRetry
		}),
		truncated: (): TurnProblem => ({ kind: 'truncated', canRetry })
	})
}

/**
 * The text of an error chunk the stream carried: the AI SDK turns it into a
 * plain `Error`. A failed response (`APICallError`), a network error or a
 * client bug carries text nobody wrote for the user.
 */
function streamSentenceOf(error: Error | undefined): string | undefined {
	if (
		error === undefined ||
		APICallError.isInstance(error) ||
		Object.getPrototypeOf(error) !== Error.prototype
	) {
		return undefined
	}

	return error.message.trim() || undefined
}

function stoppedProblem(newest: UIMessage | undefined): TurnProblem | null {
	const reason = readStopReason(newest)

	return reason === undefined
		? null
		: { kind: 'stopped', reason, canRetry: false }
}

function latestAssistantIdOf(
	messages: readonly UIMessage[]
): string | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index]

		if (message?.role === 'assistant') return message.id
	}

	return undefined
}
