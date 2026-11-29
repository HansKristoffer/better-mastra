/**
 * Message helpers every client shares: which messages one request sends,
 * which parts reach the user, the stored thread merged with the live one,
 * tool calls a request left without a result, and the reply suggestions an
 * answer offers.
 */

import {
	type FileUIPart,
	getToolName,
	isFileUIPart,
	isReasoningUIPart,
	isTextUIPart,
	isToolUIPart,
	type UIMessage
} from 'ai'
import { typedSwitch, typedSwitchGroup } from 'hanzio'

import {
	ANSWER_COMPLETE_PART,
	isUserFacingPart,
	REPLY_SUGGESTION_MAX_LENGTH,
	REPLY_SUGGESTIONS_MAX,
	REPLY_SUGGESTIONS_PART,
	TRIPWIRE_PART,
	toReplySuggestions,
	toUserFacingMessage,
	USER_MESSAGE_PART
} from '../protocol/index.js'
import { readSuspendedRun } from './pending.js'
import type { ChangeMark } from './turn.js'

export {
	ANSWER_COMPLETE_PART,
	isUserFacingPart,
	REPLY_SUGGESTION_MAX_LENGTH,
	REPLY_SUGGESTIONS_MAX,
	REPLY_SUGGESTIONS_PART,
	toReplySuggestions,
	toUserFacingMessage,
	USER_MESSAGE_PART
}

// TYPES

type MessagePart = UIMessage['parts'][number]

/** A tool call in a message, from a typed tool or a dynamic one. */
export type ToolPart = Extract<MessagePart, { readonly toolCallId: string }>

/** One block a message draws, in the order of its parts. */
export type MessageBlock =
	| {
			readonly kind: 'text'
			readonly key: string
			readonly text: string
			/** The AI SDK is still writing this text. */
			readonly streaming: boolean
	  }
	/** Neighbouring tool parts: the cards of one step sit in one place between the texts. */
	| {
			readonly kind: 'tools'
			readonly key: string
			readonly parts: readonly ToolPart[]
	  }

/** Extended block union when `includeReasoning` or `includeFiles` is enabled on `toMessageBlocks`. */
export type RichMessageBlock =
	| MessageBlock
	| {
			readonly kind: 'reasoning'
			readonly key: string
			readonly text: string
			readonly streaming: boolean
	  }
	| {
			readonly kind: 'file'
			readonly key: string
			readonly part: FileUIPart
	  }

/** What a tool card says about its call. */
export type ToolPartStatus =
	'running' | 'waiting' | 'done' | 'failed' | 'declined'

export interface ToolPartStatusOptions {
	/**
	 * The turn is busy (`isChatTurnBusy`, or the turn view's `busy`): a call
	 * without a result may still run. It speaks for the newest answer, not the
	 * whole thread: pass `messageId` so an older answer's calls ignore it.
	 */
	readonly busy: boolean
	/**
	 * The turn waits for the user (the turn view's `waiting`): a call without a
	 * result runs once they answer, such as a suspended run or a call queued
	 * behind an approval. Like `busy`, it speaks for the newest answer.
	 */
	readonly waiting?: boolean
	/**
	 * The message the part is in. With `latestAssistantId`, a part of another
	 * message ignores `busy` and `waiting`: a call it left without a result was
	 * cut off, so it is `failed` while a new answer streams.
	 */
	readonly messageId?: string | undefined
	/** The newest assistant message (the turn view's `latestAssistantId`): `busy` and `waiting` speak for it alone. */
	readonly latestAssistantId?: string | undefined
	/**
	 * What became of each change that stopped waiting without an answer, by
	 * tool call id (the session's `changeMarks`, or the turn view's): an
	 * approval the server no longer has reads `failed`, one the user moved on
	 * from `declined`, instead of `waiting` for ever.
	 */
	readonly changeMarks?: ReadonlyMap<string, ChangeMark>
}

export interface ToMessageBlocksOptions {
	/** Include reasoning blocks (`kind: 'reasoning'`). Default `false`. */
	readonly includeReasoning?: boolean
	/** Include file attachment blocks (`kind: 'file'`). Default `false`. */
	readonly includeFiles?: boolean
	/** Merge adjacent text parts into a single text block. Default `false`. */
	readonly mergeText?: boolean
}

export interface RequestMessageOptions {
	/** Whether a tool part holds a result the client produced: a client action's result, or an error it posted. */
	readonly isClientResult?: (part: ToolPart) => boolean
}

// CONSTANTS

/**
 * What the model reads for a server tool call a request left without a
 * result: Mastra drops a server result when a client action shares its step.
 */
export const STRANDED_TOOL_ERROR =
	'This tool call was interrupted because it ran in the same step as a client action. Call the tool again on its own to get the result.'

// FUNCTIONS

/**
 * The blocks one message draws: its non-blank texts and its runs of tool
 * parts (plus optional `reasoning` and `file` blocks when requested). Every
 * observational memory part draws nothing here.
 */
export function toMessageBlocks(message: UIMessage): MessageBlock[]
export function toMessageBlocks(
	message: UIMessage,
	options: ToMessageBlocksOptions & {
		readonly includeReasoning?: false
		readonly includeFiles?: false
	}
): MessageBlock[]
export function toMessageBlocks(
	message: UIMessage,
	options: ToMessageBlocksOptions
): RichMessageBlock[]
export function toMessageBlocks(
	message: UIMessage,
	options: ToMessageBlocksOptions = {}
): RichMessageBlock[] {
	const blocks: (
		| { kind: 'text'; key: string; text: string; streaming: boolean }
		| { kind: 'tools'; key: string; parts: ToolPart[] }
		| { kind: 'reasoning'; key: string; text: string; streaming: boolean }
		| { kind: 'file'; key: string; part: FileUIPart }
	)[] = []

	for (const [index, part] of message.parts.entries()) {
		if (!isUserFacingPart(part)) {
			continue
		}

		const key = `${message.id}:${index}`
		const previous = blocks.at(-1)

		if (isTextUIPart(part) && /\S/.test(part.text)) {
			if (options.mergeText && previous?.kind === 'text') {
				previous.text += part.text
				previous.streaming = previous.streaming || part.state === 'streaming'
			} else {
				blocks.push({
					kind: 'text',
					key,
					text: part.text,
					streaming: part.state === 'streaming'
				})
			}
		} else if (isToolUIPart(part)) {
			if (previous?.kind === 'tools') {
				previous.parts.push(part)
			} else {
				blocks.push({ kind: 'tools', key, parts: [part] })
			}
		} else if (
			options.includeReasoning &&
			isReasoningUIPart(part) &&
			/\S/.test(part.text)
		) {
			if (previous?.kind === 'reasoning') {
				previous.text += part.text
				previous.streaming = previous.streaming || part.state === 'streaming'
			} else {
				blocks.push({
					kind: 'reasoning',
					key,
					text: part.text,
					streaming: part.state === 'streaming'
				})
			}
		} else if (options.includeFiles && isFileUIPart(part)) {
			blocks.push({ kind: 'file', key, part })
		}
	}

	return blocks
}

/**
 * What a tool part's card says: `running` without a result while the turn is
 * busy, `waiting` for the user's approval (or, with `waiting`, for their
 * answer), `done`, `declined`, or `failed`. A call still without a result once
 * the turn has ended never ran, as when the answer was cut off at the
 * output-token limit, so it is `failed` rather than a spinner that turns for
 * ever. A change the session marked (`changeMarks`) reads `failed` when it
 * expired and `declined` when the user moved on. Pass the turn view and the
 * part's message: `toolPartStatus(part, { ...view, messageId: message.id })`.
 * The turn's `busy` and `waiting` are about the newest answer, so without
 * `messageId` a call cut off in an older answer reads `running` while a new
 * one streams.
 */
export function toolPartStatus(
	part: ToolPart,
	options: ToolPartStatusOptions
): ToolPartStatus {
	const mark = options.changeMarks?.get(part.toolCallId)

	if (mark !== undefined && !isFinishedState(part.state)) {
		return mark === 'movedOn' ? 'declined' : 'failed'
	}

	return typedSwitch(part.state, {
		'output-available': () => 'done' as const,
		'output-error': () => 'failed' as const,
		'output-denied': () => 'declined' as const,
		'approval-requested': () => 'waiting' as const,
		...typedSwitchGroup(
			part.state,
			['input-streaming', 'input-available', 'approval-responded'],
			(): ToolPartStatus => {
				if (!isTurnMessage(options)) return 'failed'
				return options.busy ? 'running' : options.waiting ? 'waiting' : 'failed'
			}
		)
	})
}

/** Whether the turn's `busy` and `waiting` speak for the part's message: only the newest answer runs. */
function isTurnMessage(
	options: Pick<ToolPartStatusOptions, 'messageId' | 'latestAssistantId'>
): boolean {
	return (
		options.messageId === undefined ||
		options.latestAssistantId === undefined ||
		options.messageId === options.latestAssistantId
	)
}

function isFinishedState(state: ToolPart['state']): boolean {
	return (
		state === 'output-available' ||
		state === 'output-error' ||
		state === 'output-denied'
	)
}

/**
 * The messages one request sends. Observational memory supplies the thread's
 * history, so a new user turn sends only the user's new message. When the
 * trailing assistant message carries results the client produced (client
 * action results, approval answers), the messages of the current user turn,
 * ending with that message. To resume a suspended run, the trailing assistant
 * message alone: Mastra resumes the run from its snapshot.
 */
export function selectRequestMessages(
	messages: readonly UIMessage[],
	options: RequestMessageOptions = {}
): UIMessage[] {
	const lastMessage = messages.at(-1)

	if (lastMessage === undefined) {
		return []
	}

	return typedSwitch(lastMessage.role, {
		user: () => [lastMessage],
		assistant: () => {
			if (
				lastMessage.parts.some((part) => readSuspendedRun(part) !== undefined)
			) {
				return [lastMessage]
			}

			return carriesClientResults(lastMessage, options)
				? currentUserTurn(messages)
				: lastUserMessage(messages)
		},
		system: () => lastUserMessage(messages)
	})
}

/** From the last user message to the end; the trailing message alone when there is no user message. */
export function currentUserTurn(messages: readonly UIMessage[]): UIMessage[] {
	const lastUserIndex = lastIndexOfUser(messages)

	if (lastUserIndex !== -1) {
		return messages.slice(lastUserIndex)
	}

	const trailing = messages.at(-1)

	return trailing === undefined ? [] : [trailing]
}

/** Which parts an answer resumes after: Mastra stores the continuation as a message of its own. */
export type ResumePointOptions = {
	/** Default `isToolResultPart`: after any tool's result. */
	readonly isResumePoint?: (part: MessagePart) => boolean
}

/** A tool call with its output or error, the default resume point. */
export function isToolResultPart(part: MessagePart): boolean {
	return (
		isToolUIPart(part) &&
		(part.state === 'output-available' || part.state === 'output-error')
	)
}

/**
 * Joins an assistant message into the assistant message before it when that
 * one ends at a resume point. Mastra stores the text a run wrote after
 * resuming from a client tool's result as a new message, while the client
 * streamed it into the message that holds the call; joining keeps that
 * message and its id.
 */
export function joinResumedAnswers<M extends UIMessage>(
	messages: readonly M[],
	options: ResumePointOptions = {}
): M[] {
	const isResumePoint = options.isResumePoint ?? isToolResultPart

	return messages.reduce<M[]>((joined, message) => {
		const previous = joined.at(-1)
		const lastPart = previous?.parts.at(-1)
		const resumesPrevious =
			message.role === 'assistant' &&
			previous?.role === 'assistant' &&
			lastPart !== undefined &&
			isResumePoint(lastPart)

		if (previous !== undefined && resumesPrevious) {
			joined[joined.length - 1] = {
				...previous,
				parts: [...previous.parts, ...message.parts]
			}
		} else {
			joined.push(message)
		}

		return joined
	}, [])
}

/**
 * The stored messages, oldest first, then the live ones. A message in both
 * shows once, as the live copy, which is the one still changing. An answer
 * resumed after a client action's result shows as one answer (see
 * `joinResumedAnswers`).
 */
export function mergeThreadMessages<M extends UIMessage>(
	stored: readonly M[],
	live: readonly M[],
	options: ResumePointOptions = {}
): M[] {
	const liveIds = new Set(live.map((message) => message.id))

	return joinResumedAnswers(
		[...stored.filter((message) => !liveIds.has(message.id)), ...live],
		options
	)
}

/**
 * Server tool calls a request left at `input-available`: Mastra drops a
 * server result when a client action shares its step. The session answers
 * them with `STRANDED_TOOL_ERROR`, so the follow-up goes on instead of
 * hanging.
 */
export function findStrandedToolCalls(
	message: UIMessage | undefined,
	isClientAction: (toolName: string) => boolean
): { readonly toolCallId: string; readonly toolName: string }[] {
	if (message?.role !== 'assistant') {
		return []
	}

	const suspended = new Set(
		message.parts.flatMap((part) => readSuspendedRun(part)?.toolCallId ?? [])
	)

	return message.parts.flatMap((part) => {
		if (
			!isToolUIPart(part) ||
			part.state !== 'input-available' ||
			part.providerExecuted === true ||
			suspended.has(part.toolCallId)
		) {
			return []
		}

		const toolName = getToolName(part)

		return isClientAction(toolName)
			? []
			: [{ toolCallId: part.toolCallId, toolName }]
	})
}

/**
 * Whether the newest answer's latest step puts something on screen: answer
 * text, a running tool card, or shown reasoning. A step with only finished
 * tools or hidden reasoning is the model working out of sight, and a
 * "Thinking…" indicator has to cover that gap.
 */
export function isShowingProgress(
	messages: readonly UIMessage[],
	options: { readonly reasoningVisible?: boolean } = {}
): boolean {
	const newest = messages.at(-1)

	if (newest?.role !== 'assistant') {
		return false
	}

	for (let index = newest.parts.length - 1; index >= 0; index -= 1) {
		const part = newest.parts[index]

		if (part === undefined || part.type === 'step-start') {
			return false
		}

		if (isTextUIPart(part) && part.text.length > 0) {
			return true
		}

		if (isToolUIPart(part)) {
			return (
				part.state === 'input-streaming' || part.state === 'input-available'
			)
		}

		if (
			options.reasoningVisible &&
			isReasoningUIPart(part) &&
			part.state === 'streaming'
		) {
			return true
		}
	}

	return false
}

/**
 * How many parts of an answer are on screen: answer text that is not blank,
 * and every tool part. Reasoning is not shown, and observational memory's
 * parts never are.
 */
export function countShownParts(
	message: UIMessage | undefined,
	isUserFacing: (part: MessagePart) => boolean = isUserFacingPart
): number {
	if (message?.role !== 'assistant') {
		return 0
	}

	let count = 0
	for (const part of message.parts) {
		if (
			isUserFacing(part) &&
			((isTextUIPart(part) && /\S/.test(part.text)) || isToolUIPart(part))
		) {
			count += 1
		}
	}
	return count
}

/** The user message a `data-user-message` part carries, or undefined for any other data. */
export function readUserMessage(data: unknown): UIMessage | undefined {
	const message = (data as { message?: unknown } | null)?.message as
		Partial<UIMessage> | undefined

	return typeof message?.id === 'string' &&
		message.role === 'user' &&
		Array.isArray(message.parts)
		? (message as UIMessage)
		: undefined
}

/**
 * Why the server stopped the answer early, such as `tool_call_budget`
 * (`TOOL_CALL_BUDGET_STOP_REASON`): the `reason` of its tripwire part.
 * Undefined for an answer that ended on its own.
 */
export function readStopReason(
	message: UIMessage | undefined
): string | undefined {
	if (message?.role !== 'assistant') return undefined

	for (const part of message.parts) {
		const reason =
			part.type === TRIPWIRE_PART
				? (part as { data?: { reason?: unknown } }).data?.reason
				: undefined

		if (typeof reason === 'string') return reason
	}

	return undefined
}

/**
 * The replies a reply-suggestions data part carries, trimmed, without empty,
 * too long or repeated ones, at most three; undefined when the data is not a
 * reply list.
 */
export function readReplySuggestions(
	data: unknown
): readonly string[] | undefined {
	const suggestions = (data as { suggestions?: unknown } | null)?.suggestions

	if (!Array.isArray(suggestions)) {
		return undefined
	}

	return toReplySuggestions(
		suggestions.map((suggestion) =>
			typeof suggestion === 'string' ? suggestion : undefined
		)
	)
}

function carriesClientResults(
	message: UIMessage,
	options: RequestMessageOptions
): boolean {
	return message.parts.some(
		(part) =>
			isToolUIPart(part) &&
			(part.state === 'approval-responded' ||
				((part.state === 'output-available' || part.state === 'output-error') &&
					options.isClientResult?.(part) === true))
	)
}

function lastUserMessage(messages: readonly UIMessage[]): UIMessage[] {
	const message = messages[lastIndexOfUser(messages)]

	return message === undefined ? [] : [message]
}

/** `findLastIndex`, which the ES2022 build target lacks. */
function lastIndexOfUser(messages: readonly UIMessage[]): number {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === 'user') {
			return index
		}
	}

	return -1
}
