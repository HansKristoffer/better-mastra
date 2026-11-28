/**
 * The changes waiting for the user in a thread, and how a loaded thread shows
 * them again: a waiting approval on its tool part, a suspended run as the
 * tool's suspended part, both as the live stream showed them, so their cards
 * redraw and can still be answered after a restart.
 */

import { getToolName, isToolUIPart, type UIMessage } from 'ai'
import { isRecord, typedSwitch } from 'hanzio'

import { APPROVAL_ID_SEPARATOR } from '../protocol/index.js'

export { APPROVAL_ID_SEPARATOR }

// TYPES

/** A change waiting for the user in the thread, as the server lists it (Mastra's `listSuspendedRuns`). */
export type PendingChange =
	| {
			readonly kind: 'approval'
			readonly runId: string
			readonly toolCallId: string
			readonly toolName: string
			/** The approval id the app answers with `answerApproval`. */
			readonly approvalId: string
			/** What the tool is about to be called with: confirming a change you cannot see is not consent. */
			readonly input?: unknown
	  }
	| {
			readonly kind: 'suspended'
			readonly runId: string
			readonly toolCallId: string
			readonly toolName: string
			/** The tool's `suspendPayload`: what its card shows while it waits. */
			readonly payload: unknown
	  }

/** A waiting approval with the input its tool would run with: what an approval prompt shows. */
export type PendingApproval = Extract<PendingChange, { kind: 'approval' }> & {
	readonly input: unknown
}

type MessagePart = UIMessage['parts'][number]

type ToolPart = Extract<MessagePart, { readonly toolCallId: string }>

// CONSTANTS

/** The part `@mastra/ai-sdk` streams, and stores, for a tool that suspended its run. */
export const SUSPENDED_PART_TYPE = 'data-tool-call-suspended'

// FUNCTIONS

/**
 * The suspended run a message part shows while it waits; undefined for every
 * other part, and for a run the stream already marked `resumed`.
 */
export function readSuspendedRun(
	part: MessagePart
): Extract<PendingChange, { kind: 'suspended' }> | undefined {
	if (part.type !== SUSPENDED_PART_TYPE || !('data' in part)) {
		return undefined
	}

	const { data } = part

	if (
		!isRecord(data) ||
		typeof data.runId !== 'string' ||
		typeof data.toolCallId !== 'string' ||
		typeof data.toolName !== 'string' ||
		data.resumed === true
	) {
		return undefined
	}

	return {
		kind: 'suspended',
		runId: data.runId,
		toolCallId: data.toolCallId,
		toolName: data.toolName,
		payload: data.suspendPayload
	}
}

/**
 * The changes a message leaves waiting for the user, as the turn reducer's
 * `changes-waiting` event takes them: each approval it asks for and each run
 * it shows suspended.
 */
export function readWaitingChanges(message: UIMessage): PendingChange[] {
	return message.parts.flatMap((part): PendingChange[] => {
		const run = readSuspendedRun(part)

		if (run !== undefined) {
			return [run]
		}

		return isToolUIPart(part) && part.state === 'approval-requested'
			? toWaitingApproval(part)
			: []
	})
}

/**
 * Whether the user answered the approvals of the newest answer's latest step:
 * at least one answered, none still asking. A call left `input-available`
 * beside them is one Mastra dropped from the step when the first approval
 * suspended the run; the resumed run runs it or asks about it, so unlike the
 * AI SDK's `lastAssistantMessageIsCompleteWithApprovalResponses` it does not
 * hold the answers back.
 */
export function isApprovalStepAnswered(
	messages: readonly UIMessage[]
): boolean {
	const last = messages.at(-1)

	if (last?.role !== 'assistant') {
		return false
	}

	// The tsconfig lib predates `findLastIndex`.
	const stepStart = last.parts
		.map((part) => part.type)
		.lastIndexOf('step-start')
	const step = last.parts.slice(stepStart + 1).filter(isToolUIPart)

	return (
		step.some((part) => part.state === 'approval-responded') &&
		!step.some((part) => part.state === 'approval-requested')
	)
}

/**
 * The stored messages with each pending change put back as the live stream
 * showed it: a waiting approval on its tool part with its approval id, a
 * suspended run as the tool's suspended part. Cards then redraw, and can be
 * answered, after a restart. A tool call that waited once but is not pending
 * any more is left as stored.
 */
export function rebuildPendingApprovals(
	messages: readonly UIMessage[],
	pendingChanges: readonly PendingChange[]
): UIMessage[] {
	return messages.map((message) =>
		message.role === 'assistant'
			? { ...message, parts: restoreParts(message.parts, pendingChanges) }
			: message
	)
}

/**
 * The tool calls stored messages show waiting that the pending changes do not
 * list: the server cleaned them up, or a deploy broke them. Their cards say
 * so instead of waiting for ever.
 */
export function expiredChanges(
	messages: readonly UIMessage[],
	pendingChanges: readonly PendingChange[]
): ReadonlyMap<string, 'expired'> {
	const listed = new Set(pendingChanges.map((change) => change.toolCallId))

	return new Map(
		messages
			.flatMap((message) => message.parts.flatMap(waitingCallIdOf))
			.filter((toolCallId) => !listed.has(toolCallId))
			.map((toolCallId) => [toolCallId, 'expired'] as const)
	)
}

function waitingCallIdOf(part: MessagePart): string[] {
	const run = readSuspendedRun(part)

	if (run !== undefined) {
		return [run.toolCallId]
	}

	return isToolUIPart(part) &&
		!part.providerExecuted &&
		(part.state === 'input-available' || part.state === 'approval-requested')
		? [part.toolCallId]
		: []
}

function toWaitingApproval(
	part: Extract<ToolPart, { readonly state: 'approval-requested' }>
): PendingChange[] {
	const approvalId = part.approval.id
	const separator = approvalId.lastIndexOf(APPROVAL_ID_SEPARATOR)

	return [
		{
			kind: 'approval',
			runId: separator > 0 ? approvalId.slice(0, separator) : approvalId,
			toolCallId: part.toolCallId,
			toolName: getToolName(part),
			approvalId,
			input: part.input
		}
	]
}

function restoreParts(
	parts: readonly MessagePart[],
	pendingChanges: readonly PendingChange[]
): MessagePart[] {
	return parts.flatMap((part): MessagePart[] => {
		if (part.type === SUSPENDED_PART_TYPE) {
			// Put back right after its tool part, in the live shape.
			return isPendingRunPart(part, pendingChanges) ? [] : [part]
		}

		if (!isToolUIPart(part) || !isWaitingToolPart(part)) {
			return [part]
		}

		const pending = pendingChanges.find((change) =>
			isPendingChangeOf(change, part)
		)

		return pending === undefined ? [part] : restorePart(part, pending)
	})
}

function restorePart(part: ToolPart, pending: PendingChange): MessagePart[] {
	return typedSwitch(pending, 'kind', {
		approval: (approval) => [
			{
				...part,
				// A stored call without its input gets the one the server listed.
				input: part.input ?? approval.input,
				state: 'approval-requested',
				approval: { id: approval.approvalId }
			} as MessagePart
		],
		suspended: (suspended) => [part, toSuspendedPart(suspended)]
	})
}

/** The part as `@mastra/ai-sdk` streams it while the run waits. */
function toSuspendedPart(
	pending: Extract<PendingChange, { kind: 'suspended' }>
): MessagePart {
	return {
		type: SUSPENDED_PART_TYPE,
		id: pending.toolCallId,
		data: {
			state: SUSPENDED_PART_TYPE,
			runId: pending.runId,
			toolCallId: pending.toolCallId,
			toolName: pending.toolName,
			suspendPayload: pending.payload
		}
	} as MessagePart
}

/** A tool call the run has not finished: waiting for its input, an approval or a resume. */
function isWaitingToolPart(part: ToolPart): boolean {
	return part.state === 'input-available' || part.state === 'approval-requested'
}

function isPendingChangeOf(change: PendingChange, part: ToolPart): boolean {
	if (change.toolCallId !== part.toolCallId) {
		return false
	}

	return typedSwitch(change, 'kind', {
		approval: (approval) =>
			part.approval === undefined || part.approval.id === approval.approvalId,
		suspended: (suspended) => getToolName(part) === suspended.toolName
	})
}

function isPendingRunPart(
	part: MessagePart,
	pendingChanges: readonly PendingChange[]
): boolean {
	const data = 'data' in part ? (part.data as { toolCallId?: unknown }) : {}

	return pendingChanges.some(
		(change) =>
			change.kind === 'suspended' && change.toolCallId === data?.toolCallId
	)
}

/**
 * The approval the user turn waits for, the first one when several do; null
 * when it waits for none. With `messages`, an approval the user already
 * answered is skipped, so the next one of the step shows, and an approval
 * without its `input` gets the input of its tool part, newest message first.
 */
export function pendingApproval(
	turn: {
		readonly kind: string
		readonly changes?: readonly PendingChange[]
	},
	messages?: readonly UIMessage[]
): PendingApproval | null {
	if (turn.kind !== 'waiting') return null

	for (const change of turn.changes ?? []) {
		if (change.kind !== 'approval') continue
		if (messages === undefined) return change as PendingApproval

		const part = toolPartOf(messages, change.toolCallId)

		// Answered: the turn still lists it until the step's answers go out.
		if (part !== undefined && isAnsweredState(part.state)) continue

		return change.input === undefined
			? { ...change, input: part?.input }
			: (change as PendingApproval)
	}

	return null
}

function isAnsweredState(state: ToolPart['state']): boolean {
	return (
		state === 'approval-responded' ||
		state === 'output-available' ||
		state === 'output-error' ||
		state === 'output-denied'
	)
}

function toolPartOf(
	messages: readonly UIMessage[],
	toolCallId: string
): ToolPart | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		for (const part of messages[index]?.parts ?? []) {
			if (isToolUIPart(part) && part.toolCallId === toolCallId) return part
		}
	}

	return undefined
}
