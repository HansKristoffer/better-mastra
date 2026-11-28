import { RequestContext } from '@mastra/core/request-context'
import type { Tool } from '@mastra/core/tools'
import {
	getToolName,
	isTextUIPart,
	isToolUIPart,
	readUIMessageStream,
	type UIMessage,
	type UIMessageChunk
} from 'ai'
import { getErrorMessage, pMap } from 'hanzio'
import { currentUserTurn } from '../client/messages.js'
import {
	caseTurn,
	type EvalCase,
	type EvalToolCall,
	type EvalTrace,
	type EvalTurn
} from './case.js'
import type { LlmUsageTotals } from '../models/pricing.js'
import type { LlmCost } from '../models/route.js'
import { DRY_RUN_KEY, dryRunResult } from '../tools/dryRun.js'
import { type RunUsage, readStreamTextUsage } from '../usage/stream.js'

/**
 * Request-context key an eval run sets: write tools wrapped in
 * `withEvalDryRun`, and tools of `better-mastra/tools` (`isDryRun`), record
 * the call and return a marker instead of writing, so a case can run again
 * and again against the same seeded data. No route sets it.
 */
export const EVAL_DRY_RUN_KEY = DRY_RUN_KEY

/** @deprecated `isDryRun` from `better-mastra/tools`, which reads the same key. */
export function isEvalDryRun(
	requestContext: { get(key: string): unknown } | undefined,
	key = EVAL_DRY_RUN_KEY
) {
	return requestContext?.get(key) === true
}

/**
 * The tool, answering with a dry-run marker inside an eval run instead of
 * writing. A copy of the same class, so a Mastra `Tool` stays one.
 * @deprecated `defineTool` from `better-mastra/tools` honours the dry run itself.
 */
export function withEvalDryRun<T extends Pick<Tool, 'id' | 'execute'>>(
	tool: T,
	key = EVAL_DRY_RUN_KEY
): T {
	const execute = tool.execute
	if (!execute) return tool
	return Object.assign(Object.create(Object.getPrototypeOf(tool)), tool, {
		execute: ((input, context) =>
			isEvalDryRun(context?.requestContext, key)
				? Promise.resolve(dryRunResult(tool.id))
				: execute(input, context)) as typeof execute
	}) as T
}

/** Token usage of one model call or one turn, as the turn reports it. */
export type EvalUsage = {
	inputTokens?: number
	outputTokens?: number
	cacheReadTokens?: number
	cacheWriteTokens?: number
	modelId?: string
	/** The request's steps, for a route that prices a call from them (OpenRouter reports cost per step). */
	steps?: readonly unknown[]
}

/**
 * The turn's usage (a `sinks.usage` event, or a finished turn's `usage`) as
 * `reportUsage` takes it. It names no model, so the call is priced as the
 * model under evaluation: the plan's `modelId` still names the production
 * model when the eval swaps it.
 */
export function toEvalUsage(event: {
	readonly totalUsage?: RunUsage | undefined
	readonly steps?: readonly unknown[] | undefined
}): EvalUsage {
	const usage = readStreamTextUsage(event.totalUsage)
	return {
		...(usage && {
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cacheReadTokens: usage.cacheReadTokens,
			cacheWriteTokens: usage.cacheWriteTokens
		}),
		...(event.steps && { steps: event.steps })
	}
}

/**
 * What `cost` gets: the reported usage, with the fields the registry's
 * `cost({ modelId, steps, usage })` reads, so `cost: llms.cost` prices it as
 * it is.
 */
export type EvalCostInput = Omit<EvalUsage, 'steps'> & {
	/** The reported model, else the model under evaluation. */
	readonly modelId: string
	/** The reported steps, or null when the report has none, as `llms.cost` takes it. */
	readonly steps: readonly unknown[] | null
	readonly usage: LlmUsageTotals
}

/** What a turn that may refuse returns, such as `runChatTurn`'s `ChatTurnResult`. */
export type EvalTurnResult =
	| { readonly kind: 'refused'; readonly code: string }
	| {
			readonly kind: 'stream'
			readonly stream: ReadableStream<UIMessageChunk>
	  }

export type EvalTurnInput<C> = {
	testCase: C
	threadId: string
	/**
	 * A new user turn sends only its message; a resume after client actions
	 * sends the whole thread, as the clients do.
	 */
	messages: UIMessage[]
	resuming: boolean
	page: C extends EvalCase<infer Page> ? Page | undefined : unknown
	/** Holds the dry-run key; pass it (or its entries) to the agent. */
	requestContext: RequestContext
	abortSignal: AbortSignal
	/** Call once per model call or once per turn with the tokens it used. */
	reportUsage: (usage: EvalUsage) => void
}

/**
 * The app's production turn: anything that returns the turn's UI message
 * stream, or a `ChatTurnResult`, whose refusal fails the turn with its code.
 */
export type EvalTurnRunner<C> = (
	input: EvalTurnInput<C>
) =>
	| ReadableStream<UIMessageChunk>
	| EvalTurnResult
	| Promise<ReadableStream<UIMessageChunk> | EvalTurnResult>

export type RunEvalCaseOptions<C extends EvalCase<unknown>> = {
	case: C
	runTurn: EvalTurnRunner<C>
	modelId: string
	/**
	 * Answers a tool call the way the browser or app would (a page action),
	 * or returns `undefined` when the call is not a client action.
	 */
	answerClientAction?: (
		call: { name: string; input: unknown },
		testCase: C
	) => unknown
	dryRunKey?: string
	/** USD for the usage, or null when unknown; the registry's `llms.cost` as it is. */
	cost?: (
		usage: EvalCostInput,
		modelId: string
	) => number | null | LlmCost | Promise<number | null | LlmCost>
	/**
	 * Called after the last turn, e.g. to delete the thread. A memory has its
	 * thread deleted, and a delete that fails is left to the retention sweep.
	 */
	cleanup?:
		| ((threadId: string) => unknown)
		| { deleteThread(threadId: string): Promise<unknown> }
	instructionFacts?: unknown
	/** Client-action round trips one turn may take, like the clients' 8. */
	maxResubmits?: number
	/** A request that has not finished by now is a failure, not a slow pass. */
	timeoutMs?: number
}

type ToolPart = Extract<UIMessage['parts'][number], { toolCallId: string }>

function toolParts(message: UIMessage | undefined): ToolPart[] {
	return (message?.parts ?? []).filter(isToolUIPart) as ToolPart[]
}

function replyText(message: UIMessage | undefined) {
	return (message?.parts ?? [])
		.flatMap((part) => (isTextUIPart(part) ? [part.text] : []))
		.join('')
		.trim()
}

export function toEvalToolCall(part: ToolPart): EvalToolCall {
	return {
		name: getToolName(part),
		state: part.state,
		input: part.input ?? null,
		output: 'output' in part ? (part.output ?? null) : null,
		errorText: 'errorText' in part ? (part.errorText ?? null) : null
	}
}

function userMessage(text: string): UIMessage {
	return {
		id: crypto.randomUUID(),
		role: 'user',
		parts: [{ type: 'text', text }]
	}
}

/** The assistant's latest snapshot as the thread's last message, never twice. */
function keepLatest(transcript: UIMessage[], assistant: UIMessage) {
	if (transcript.at(-1)?.role === 'assistant') transcript.pop()
	transcript.push(assistant)
}

function emptyTurn(userText: string): EvalTurn {
	return {
		userText,
		replyText: '',
		toolCalls: [],
		heldForApproval: [],
		error: null,
		firstTextMs: null,
		durationMs: 0,
		steps: 0,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		costUsd: 0
	}
}

/**
 * Runs one case through the app's production turn on a fresh thread. A stub
 * client answers client actions and resubmits; an approval card ends the turn
 * unanswered. Per turn it records the reply, tool calls, held approvals, time
 * to first text, duration, steps, tokens and cost.
 */
export async function runEvalCase<C extends EvalCase<unknown>>(
	options: RunEvalCaseOptions<C>
): Promise<EvalTrace> {
	const testCase = options.case
	const maxResubmits = options.maxResubmits ?? 8
	const timeoutMs = options.timeoutMs ?? 120_000
	const threadId = crypto.randomUUID()
	const requestContext = new RequestContext()
	requestContext.set(options.dryRunKey ?? EVAL_DRY_RUN_KEY, true)
	const turns: EvalTurn[] = []
	const transcript: UIMessage[] = []

	try {
		for (const raw of testCase.turns) {
			const { text, page } = caseTurn(testCase, raw)
			const turn = emptyTurn(text)
			turns.push(turn)
			transcript.push(userMessage(text))
			let assistant: UIMessage | undefined

			for (let round = 0; round <= maxResubmits; round += 1) {
				const usage: EvalUsage[] = []
				const controller = new AbortController()
				const timer = setTimeout(() => controller.abort(), timeoutMs)
				const abortSignal = controller.signal
				const resuming = round > 0
				const startedAt = performance.now()
				let firstTextAt: number | null = null
				try {
					const result = await options.runTurn({
						testCase,
						threadId,
						messages: resuming
							? currentUserTurn(transcript)
							: transcript.slice(-1),
						resuming,
						page: page as EvalTurnInput<C>['page'],
						requestContext,
						abortSignal,
						reportUsage: (record) => usage.push(record)
					})
					const stream = turnStream(result)
					const observed = stream.pipeThrough(
						new TransformStream<UIMessageChunk, UIMessageChunk>({
							transform(chunk, controller) {
								if (chunk.type === 'start-step') turn.steps += 1
								if (chunk.type === 'text-delta' && firstTextAt === null) {
									firstTextAt = performance.now()
								}
								controller.enqueue(chunk)
							}
						})
					)
					for await (const snapshot of readUIMessageStream({
						stream: observed,
						// Without it an error part, or a stream that fails or times
						// out, only ends the read: the turn would count as answered.
						terminateOnError: true,
						...(resuming && assistant ? { message: assistant } : {})
					})) {
						assistant = snapshot
					}
				} catch (error) {
					turn.error = abortSignal.aborted
						? `timed out after ${timeoutMs / 1000}s`
						: getErrorMessage(error)
				} finally {
					clearTimeout(timer)
				}

				// A turn that opens with a client action shows its first words in a
				// later round: count the rounds the user already waited through.
				if (turn.firstTextMs === null && firstTextAt !== null) {
					turn.firstTextMs = turn.durationMs + (firstTextAt - startedAt)
				}
				turn.durationMs += performance.now() - startedAt
				for (const record of usage) {
					turn.inputTokens += record.inputTokens ?? 0
					turn.outputTokens += record.outputTokens ?? 0
					turn.cacheReadTokens += record.cacheReadTokens ?? 0
					turn.cacheWriteTokens += record.cacheWriteTokens ?? 0
					const input = costInput(record, options.modelId)
					const cost = options.cost
						? usdOf(await options.cost(input, input.modelId))
						: null
					turn.costUsd =
						cost === null || turn.costUsd === null ? null : turn.costUsd + cost
				}
				if (turn.error || !assistant) break

				const parts = toolParts(assistant)
				turn.heldForApproval = parts
					.filter((part) => part.state === 'approval-requested')
					.map((part) => getToolName(part))
				const answered = parts.flatMap((part) => {
					if (part.state !== 'input-available') return []
					const output = options.answerClientAction?.(
						{ name: getToolName(part), input: part.input },
						testCase
					)
					return output === undefined ? [] : [{ part, output }]
				})
				if (turn.heldForApproval.length > 0 || answered.length === 0) break

				// Answer the client actions the way the client does, then resubmit.
				for (const { part, output } of answered) {
					Object.assign(part, { state: 'output-available', output })
				}
				keepLatest(transcript, assistant)

				if (round === maxResubmits) {
					turn.error = `exceeded ${maxResubmits} client-action round trips`
				}
			}

			if (assistant) keepLatest(transcript, assistant)
			turn.replyText = replyText(assistant)
			turn.toolCalls = toolParts(assistant).map(toEvalToolCall)
			if (turn.error) break
		}
	} finally {
		const cleanup = options.cleanup
		if (typeof cleanup === 'function') await cleanup(threadId)
		else await cleanup?.deleteThread(threadId).catch(() => {})
	}

	return {
		caseId: testCase.id,
		modelId: options.modelId,
		...(options.instructionFacts === undefined
			? {}
			: { instructionFacts: options.instructionFacts }),
		turns
	}
}

function turnStream(result: ReadableStream<UIMessageChunk> | EvalTurnResult) {
	if (!('kind' in result)) return result
	if (result.kind === 'refused') {
		throw new Error(`The turn was refused: ${result.code}`)
	}
	return result.stream
}

function costInput(record: EvalUsage, modelId: string): EvalCostInput {
	return {
		...record,
		modelId: record.modelId ?? modelId,
		// Null, not [], so a cost that tests `usage.steps` reads a report without steps as before.
		steps: record.steps ?? null,
		usage: {
			inputTokens: record.inputTokens ?? 0,
			outputTokens: record.outputTokens ?? 0,
			cacheReadTokens: record.cacheReadTokens,
			cacheWriteTokens: record.cacheWriteTokens
		}
	}
}

function usdOf(cost: number | null | LlmCost) {
	return typeof cost === 'object' && cost !== null ? cost.usd : cost
}

/** Maps the items with at most `limit` in flight, keeping their order. */
export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	work: (item: T, index: number) => Promise<R>
): Promise<R[]> {
	return pMap(items, work, { concurrency: Math.max(1, limit) })
}
