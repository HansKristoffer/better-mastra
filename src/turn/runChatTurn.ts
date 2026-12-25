/**
 * Everything in one chat request after authentication, as ports: the scope
 * and its thread, the gate, the thread lock and the usage limit, the turn
 * preparation, what the request does with the changes waiting in the thread,
 * Mastra's chat stream and what of it reaches the client, and the turn's
 * events. Every refusal is a fixed error code; no raw error ever reaches the
 * client. A failure is logged with the stage it happened in.
 */

import { handleChatStream } from '@mastra/ai-sdk'
import type { Mastra } from '@mastra/core/mastra'
import type { MastraMemory, StorageThreadType } from '@mastra/core/memory'
import {
	MASTRA_RESOURCE_ID_KEY,
	MASTRA_THREAD_ID_KEY,
	type RequestContext
} from '@mastra/core/request-context'
import type { UIMessage, UIMessageChunk } from 'ai'
import { isRecord, once } from 'hanzio'

import {
	ANSWER_COMPLETE_PART,
	type ChatErrorCode,
	toUserFacingMessage,
	USER_MESSAGE_PART
} from '../protocol/index.js'
import type { ThreadLock, TurnAbortReason } from '../resumable/index.js'
import {
	readStreamTextUsage,
	type RunUsage,
	type StreamTextUsage
} from '../usage/stream.js'
import { asAgentModel } from './agent.js'
import {
	classifyTurnChanges,
	listPendingChanges,
	moveOnFromWaitingChanges,
	type PendingChange,
	type TurnChanges,
	withoutStaleAnswers
} from './changes.js'
import { chatErrorResponse, chatRefusal } from './errors.js'
import {
	createTurnObserver,
	type ToolSettledEvent,
	type TurnSummary
} from './observer.js'
import { sendReplySuggestions } from './replySuggestions.js'
import {
	TURN_ERROR_SENTENCE,
	type TurnStreamEnding,
	toUserFacingStream
} from './stream.js'
import {
	deriveThreadTitle,
	needsThreadMetadata,
	persistThreadMetadata
} from './title.js'
import {
	type AnyRequestContext,
	type ChatRefusal,
	type ChatTurnBody,
	type ChatTurnPlan,
	rememberTurnPlan,
	type ThreadKey
} from './types.js'

export interface ChatTurnRequest<TAuth, TBody extends ChatTurnBody> {
	readonly auth: TAuth
	readonly body: TBody
	readonly headers: Headers
	/**
	 * Ends the run. The request's own signal binds the run to the connection;
	 * with resumable streams the route passes its own abort instead.
	 */
	readonly signal: AbortSignal
}

export type ChatTurnResult =
	| {
			readonly kind: 'refused'
			readonly code: string
			readonly status: number
			readonly response: Response
	  }
	| {
			readonly kind: 'stream'
			readonly threadKey: ThreadKey
			readonly stream: ReadableStream<UIMessageChunk>
	  }

/** What `prepare` returns for one turn. */
export interface PreparedChatTurn {
	/** The run's request context, typed or not; `defineRequestContext().create()` builds one. */
	readonly requestContext: AnyRequestContext
	readonly plan: ChatTurnPlan
	/** The messages Mastra gets, when the app transforms them (attachments). */
	readonly messages?: readonly UIMessage[]
	readonly tracingOptions?: {
		readonly tags?: readonly string[]
		readonly metadata?: Readonly<Record<string, unknown>>
	}
	/** Values the thread keeps from this turn (its model arm, its prompt version), written over the stored ones when the turn closes. */
	readonly threadMetadata?: Readonly<Record<string, unknown>>
	/** Labels every event of the turn carries, such as the model arm and the prompt version. */
	readonly labels?: Readonly<Record<string, string | number | boolean | null>>
}

export type TurnLabels = NonNullable<PreparedChatTurn['labels']>

export interface TurnFinishedEvent<TScope> extends TurnSummary {
	readonly scope: TScope
	readonly threadKey: ThreadKey
	readonly labels: TurnLabels
	readonly modelId: string
	readonly durationMs: number
	/**
	 * How long each stage took before the stream started, in milliseconds,
	 * for finding where the wait before the first token goes: `scope`, `gate`,
	 * `thread` (the turn's own reads), `thread_lock`, `usage_limit`,
	 * `preparation`, `tool` (declining what waited) and `model` (Mastra
	 * starting the run: its own thread and history reads). A port the app
	 * left out takes no time; `preparation` and the read of the waiting
	 * changes run side by side, so the stages can add up to more than
	 * `streamStartedMs`.
	 */
	readonly stageMs: Readonly<Partial<Record<ChatTurnStage, number>>>
	/** From the request to the stream being handed back; `timeToFirstTextMs` less this is the wait on the model. */
	readonly streamStartedMs: number
	readonly ending: TurnStreamEnding
	/** The user's new message; empty when the request continues a turn. */
	readonly newMessageText: string
	/** Everything the answer wrote. Keep it out of analytics. */
	readonly answerText: string
	/**
	 * The run's usage, as `sinks.usage` got it, plus normalized `tokens`
	 * (`readStreamTextUsage(totalUsage)`); undefined when the run reported none
	 * before its stream closed, as a stopped run may not.
	 */
	readonly usage:
		| (Pick<TurnUsageEvent<TScope>, 'totalUsage' | 'steps'> & {
				readonly tokens: StreamTextUsage | null
		  })
		| undefined
}

/**
 * The run's usage, in the shapes `readStreamTextUsage`, `llms.cost` and
 * `withUsage().meterStream` take.
 */
export interface TurnUsageEvent<TScope> {
	readonly scope: TScope
	readonly threadKey: ThreadKey
	readonly labels: TurnLabels
	readonly modelId: string
	readonly totalUsage: RunUsage | undefined
	readonly steps: readonly unknown[]
}

/**
 * Where a turn reports to; each sink is fire and forget. One that throws or
 * rejects is logged and the turn goes on.
 */
export interface ChatTurnSinks<TScope> {
	toolSettled?(
		event: ToolSettledEvent & {
			readonly scope: TScope
			readonly tier: string | undefined
			readonly labels: TurnLabels
		}
	): void
	turnFinished?(event: TurnFinishedEvent<TScope>): void
	usage?(event: TurnUsageEvent<TScope>): void
	/**
	 * An answered turn, after its thread is written, for live scoring in the
	 * background. Sample here (`Math.random() < share`).
	 */
	scoreTurn?(event: TurnFinishedEvent<TScope>): void
}

/** A pre-stream stage of a turn, for metrics and logs: the part of a turn that failed. */
export type ChatTurnStage =
	| 'scope'
	| 'gate'
	| 'thread_lock'
	| 'usage_limit'
	| 'preparation'
	| 'thread'
	| 'tool'
	| 'model'

export interface ChatTurnLogger {
	error(message: string, attributes: Record<string, unknown>): void
}

export interface ChatTurnDeps<TAuth, TBody extends ChatTurnBody, TScope> {
	/** The Mastra instance, or a lazy getter `() => mastra` to avoid module import cycles. */
	readonly mastra: Mastra | (() => Mastra)
	readonly agentId: string
	/** The agent's memory: thread ownership and titles. */
	readonly memory: MastraMemory
	/** Who asks, from the authenticated request; undefined refuses with `forbidden`. */
	resolveScope(
		request: ChatTurnRequest<TAuth, TBody>
	): Promise<TScope | undefined>
	/** The thread and memory resource of the scope, e.g. `user:workspace` or `organization:user`. */
	deriveThreadKey(scope: TScope, body: TBody): ThreadKey
	/** Access and consent; a refusal ends the turn before the lock. */
	gate?(scope: TScope, body: TBody): Promise<ChatRefusal | undefined>
	/** One turn per thread: the release, or null when another turn holds it. */
	lock?(threadKey: ThreadKey): Promise<(() => Promise<void>) | null>
	/**
	 * The resumable streams registry, when used: lets `runChatTurn` check
	 * ownership of an in-flight first turn before the thread row is persisted,
	 * refusing another resource with `not_found` rather than `turn_in_progress`.
	 */
	readonly resumable?: {
		readonly resourceOf?: (threadKey: string) => Promise<string | null>
	}
	/** The usage limit, after the lock. */
	admit?(scope: TScope): Promise<ChatRefusal | undefined>
	/** Instructions, model and tools for this turn. */
	prepare(input: {
		readonly scope: TScope
		readonly body: TBody
		/**
		 * The body's messages as the turn hands them to Mastra: user-facing
		 * parts only, a client tool's error as a result the model can read.
		 * Return transformed ones as `messages` (attachments).
		 */
		readonly messages: readonly UIMessage[]
		readonly threadKey: ThreadKey
		/**
		 * The stored thread as the turn read it for its ownership check, so
		 * `prepare` need not read it again; null before its first turn. Its
		 * metadata holds the model arm. It was read just before the thread lock
		 * was claimed: what a turn that ended between that read and the claim
		 * wrote is not in it.
		 */
		readonly thread: StorageThreadType | null
		readonly signal: AbortSignal
	}): Promise<PreparedChatTurn>
	/**
	 * Waiting approvals and suspended tool calls: a request may answer only its
	 * own, and a new message declines them first. `false` skips the check.
	 */
	readonly pendingChanges?:
		| false
		| {
				/** What a suspended tool resumes with when the user moved on. Default `{ kind: 'movedOn' }`. */
				readonly movedOnData?: (
					change: PendingChange
				) => Record<string, unknown>
		  }
	readonly sinks?: ChatTurnSinks<TScope>
	onFirstText?(elapsedMs: number, scope: TScope, labels: TurnLabels): void
	/** The thread's title from its messages, written once; `false` writes none. */
	readonly deriveTitle?:
		false | ((messages: readonly UIMessage[]) => string | null)
	/**
	 * Replies offered after an answer, from this agent. They stream after the
	 * answer's `finish`, so the answer never waits for them: the chat session
	 * in `better-mastra/client` ends its turn at the answer and takes the
	 * replies as they arrive.
	 */
	readonly replySuggestions?: {
		readonly agentId: string
		readonly requestContext?: (scope: TScope) => AnyRequestContext
	}
	/**
	 * The built-in refusals the turn answers itself, in the app's codes: a
	 * thread that is not the caller's (`not_found`), a caller without a scope
	 * (`forbidden`), a turn already running (`turn_in_progress`) and the rest
	 * of `chatErrorCodes`. Each defaults to the built-in code;
	 * `defineChatErrors(...).refusals` builds the map.
	 */
	readonly refusals?: Partial<Record<ChatErrorCode, ChatRefusal>>
	/** The only error text the client receives. */
	readonly errorSentence?: string
	/** The longest user message, in characters; a longer one is refused with `message_too_long`. Default 32,000. */
	readonly maxMessageLength?: number
	/**
	 * URL prefixes allowed on client-supplied `file` parts on user messages
	 * (e.g. `['attachment:']`, or `[attachmentUrls.prefix]`). Defaults to `[]`:
	 * client-supplied `file`, `image`, `file-url`, `image-url`, `file-data`,
	 * `image-data` and `reasoning-file` parts (on any message or inside tool
	 * outputs) are refused with `invalid_request` unless explicitly allowed.
	 */
	readonly allowedFileUrlPrefixes?: readonly string[]
	readonly sendReasoning?: boolean
	readonly logger?: ChatTurnLogger
	/**
	 * Attributes every error the turn logs carries, such as the user id.
	 * `scope` is undefined until the turn has resolved it.
	 */
	logAttributes?(
		request: ChatTurnRequest<TAuth, TBody>,
		scope: TScope | undefined
	): Record<string, unknown>
	readonly now?: () => number
}

/** How far back a regenerated answer's user message is looked for. */
const RECENT_MESSAGES = 50

class ChatTurnStageError extends Error {
	constructor(
		readonly stage: ChatTurnStage,
		readonly failure: unknown
	) {
		super(`The chat turn failed at ${stage}.`)
	}
}

const consoleLogger: ChatTurnLogger = {
	// biome-ignore lint/suspicious/noConsole: the default logger, which apps replace.
	error: (message, attributes) => console.error(message, attributes)
}

function resolveMastra(mastra: Mastra | (() => Mastra)): Mastra {
	return typeof mastra === 'function' ? mastra() : mastra
}

/** Everything after authentication for one chat request: the stream, or a refusal. */
export async function runChatTurn<TAuth, TBody extends ChatTurnBody, TScope>(
	request: ChatTurnRequest<TAuth, TBody>,
	deps: ChatTurnDeps<TAuth, TBody, TScope>
): Promise<ChatTurnResult> {
	const base = deps.logger ?? consoleLogger
	let scope: TScope | undefined
	const logger: ChatTurnLogger = deps.logAttributes
		? {
				error: (message, attributes) =>
					base.error(message, {
						...deps.logAttributes?.(request, scope),
						...attributes
					})
			}
		: base

	try {
		return await admitAndRun(request, deps, logger, (resolved) => {
			scope = resolved
		})
	} catch (error) {
		if (request.signal.aborted) {
			throw error
		}

		const staged = error instanceof ChatTurnStageError ? error : undefined

		logger.error('[better-mastra] the turn failed before its stream started', {
			stage: staged?.stage ?? 'unknown',
			error: staged?.failure ?? error
		})

		return refusedWith(deps, 'temporarily_unavailable')
	}
}

/** Sends a turn result as an HTTP response; the route adds the SSE heartbeat. */
export function refused(refusal: ChatRefusal): ChatTurnResult {
	const { code, status } = chatRefusal(refusal)

	return { kind: 'refused', code, status, response: chatErrorResponse(refusal) }
}

/** A refusal the turn decides itself, under the app's code for it when it has one. */
function refusedWith(
	deps: { readonly refusals?: Partial<Record<ChatErrorCode, ChatRefusal>> },
	code: ChatErrorCode
): ChatTurnResult {
	return refused(deps.refusals?.[code] ?? code)
}

async function admitAndRun<TAuth, TBody extends ChatTurnBody, TScope>(
	request: ChatTurnRequest<TAuth, TBody>,
	deps: ChatTurnDeps<TAuth, TBody, TScope>,
	logger: ChatTurnLogger,
	onScope: (scope: TScope) => void
): Promise<ChatTurnResult> {
	const now = deps.now ?? Date.now
	const startedAt = now()
	const elapsedMs = () => now() - startedAt
	const { atStage, stageMs } = stageClock(now, request.signal)
	const messages = readMessages(
		request.body,
		deps.maxMessageLength ?? 32_000,
		deps.allowedFileUrlPrefixes ?? []
	)

	if (messages === 'invalid') return refusedWith(deps, 'invalid_request')
	if (messages === 'too_long') return refusedWith(deps, 'message_too_long')

	const scope = await atStage('scope', () => deps.resolveScope(request))

	if (scope === undefined) return refusedWith(deps, 'forbidden')

	onScope(scope)

	const threadKey = deps.deriveThreadKey(scope, request.body)

	// Run gate and the thread ownership lookup in parallel to shave a DB round-trip off TTFT.
	const gatePromise = atStage('gate', async () =>
		deps.gate?.(scope, request.body)
	)
	const threadPromise = atStage('thread', () =>
		deps.memory.getThreadById({ threadId: threadKey.threadId })
	)
	// Avoid unhandled rejection if `gate` refuses or throws while `thread` also fails.
	threadPromise.catch(() => {})

	const gateRefusal = await gatePromise

	if (gateRefusal) return refused(gateRefusal)

	const thread = await threadPromise
	throwIfAborted(request.signal)

	// A thread that exists must belong to the turn's resource; one that does not yet is the caller's to create.
	if (thread && thread.resourceId !== threadKey.resourceId) {
		return refusedWith(deps, 'not_found')
	}

	if (!thread && deps.resumable?.resourceOf) {
		const activeResource = await atStage('thread', () =>
			deps.resumable!.resourceOf!(threadKey.threadId)
		)
		if (activeResource !== null && activeResource !== threadKey.resourceId) {
			return refusedWith(deps, 'not_found')
		}
	}

	const lock = await atStage('thread_lock', async () =>
		deps.lock ? deps.lock(threadKey) : async () => {}
	)

	if (!lock) {
		if (!thread) {
			const lockResourceOf = (deps.lock as ThreadLock | undefined)?.resourceOf
			const [recheckedThread, resumableResource, lockResource] = await atStage(
				'thread',
				() =>
					Promise.all([
						deps.memory.getThreadById({ threadId: threadKey.threadId }),
						deps.resumable?.resourceOf?.(threadKey.threadId) ??
							Promise.resolve(null),
						lockResourceOf?.(threadKey.threadId) ?? Promise.resolve(null)
					])
			)
			const owner =
				recheckedThread?.resourceId ?? resumableResource ?? lockResource
			if (owner !== null && owner !== threadKey.resourceId) {
				return refusedWith(deps, 'not_found')
			}
		}
		return refusedWith(deps, 'turn_in_progress')
	}

	const release = releaseOnce(lock, logger)

	/** Preparation, the waiting changes, then Mastra's stream. A failure here releases the lock. */
	const startTurn = async (): Promise<ChatTurnResult> => {
		const waiting = readWaitingChanges()
		const prepared = await atStage('preparation', () =>
			deps.prepare({
				scope,
				body: request.body,
				messages,
				threadKey,
				thread,
				signal: request.signal
			})
		)
		const { requestContext, plan } = prepared
		throwIfAborted(request.signal)
		const labels = prepared.labels ?? {}

		// The reserved keys force every memory operation in the run onto this thread.
		requestContext.setRaw(MASTRA_THREAD_ID_KEY, threadKey.threadId)
		requestContext.setRaw(MASTRA_RESOURCE_ID_KEY, threadKey.resourceId)
		rememberTurnPlan(requestContext, plan)

		const memory = {
			thread: threadKey.threadId,
			resource: threadKey.resourceId
		}
		const { changes, pending } = await classifyChanges(
			waiting,
			requestContext,
			memory
		)

		if (changes.kind === 'expired') {
			await release()
			return refusedWith(deps, 'change_expired')
		}

		if (request.body.trigger === 'regenerate-message') {
			await atStage('thread', () =>
				forgetAnswerAfter(deps.memory, threadKey, messages.at(-1))
			)
		}

		const modelId = plan.modelId ?? asAgentModel(plan.model).modelId
		const resume = changes.kind === 'resume' ? changes.resume : undefined
		const report = reporterOf(logger)
		const observer = createTurnObserver({
			elapsedMs,
			onFirstText: (ms) =>
				report('onFirstText', () => deps.onFirstText?.(ms, scope, labels)),
			onToolSettled: (event) =>
				report('sinks.toolSettled', () =>
					deps.sinks?.toolSettled?.({
						...event,
						scope,
						tier: plan.toolTiers?.[event.toolName],
						labels
					})
				)
		})

		// What `onError` saw, oldest first, until the chunk it made passes: a
		// tool's error is the model's to read and `sinks.toolSettled` reports it;
		// only an `error` chunk is the turn failing.
		const reportedErrors: unknown[] = []
		let usage: TurnFinishedEvent<TScope>['usage']
		const observeErrors = (chunk: UIMessageChunk) => {
			if (chunk.type === 'tool-output-error') {
				reportedErrors.shift()
				return
			}
			if (chunk.type !== 'error' || reportedErrors.length === 0) return

			const error = reportedErrors.shift()
			observer.failed(error)
			logger.error('[better-mastra] the turn reported an error', {
				stage: 'model' satisfies ChatTurnStage,
				error
			})
		}

		const mastra = resolveMastra(deps.mastra)
		const streamStart = atStage('model', () =>
			handleChatStream({
				mastra,
				agentId: deps.agentId,
				version: 'v7',
				sendReasoning: deps.sendReasoning ?? false,
				params: {
					// Built field by field: Mastra hands every params field it does not
					// know to the agent ahead of its defaults, so nothing else of the body
					// may reach it.
					messages: (pending
						? withoutStaleAnswers(prepared.messages ?? messages, pending)
						: [...(prepared.messages ?? messages)]) as never[],
					memory,
					requestContext,
					abortSignal: request.signal,
					...(request.body.trigger && { trigger: request.body.trigger }),
					...(resume && { runId: resume.runId, resumeData: resume.data }),
					...(prepared.tracingOptions && {
						tracingOptions: prepared.tracingOptions as never
					}),
					onFinish: (event: {
						totalUsage: RunUsage | undefined
						steps: readonly unknown[]
					}) => {
						const reported = {
							totalUsage: event.totalUsage,
							steps: event.steps,
							tokens: readStreamTextUsage(event.totalUsage)
						}

						usage = reported
						report('sinks.usage', () =>
							deps.sinks?.usage?.({
								scope,
								threadKey,
								labels,
								modelId,
								totalUsage: event.totalUsage,
								steps: event.steps
							})
						)
					}
				},
				// Called for a tool's error too, right before its `tool-output-error`
				// chunk: `observeErrors` decides which it was once the chunk passes.
				onError: (error) => {
					reportedErrors.push(error)

					return deps.errorSentence ?? TURN_ERROR_SENTENCE
				}
			})
		)
		const started = await streamStart.then(
			(stream) => stream as unknown as ReadableStream<UIMessageChunk>,
			(error: unknown) => {
				// A resume loads the run before the stream starts: a snapshot that is
				// gone, or a tool that no longer resumes it, fails here.
				if (resume === undefined) throw error

				logger.error('[better-mastra] a suspended tool call could not resume', {
					error: error instanceof ChatTurnStageError ? error.failure : error
				})
				return undefined
			}
		)
		const streamStartedMs = elapsedMs()

		if (!started) {
			await release()
			return refusedWith(deps, 'change_expired')
		}

		const newMessage =
			messages.at(-1)?.role === 'user' ? messages.at(-1) : undefined
		const newMessageText = newMessage ? textOf(newMessage) : ''
		const deriveTitle = deps.deriveTitle ?? deriveThreadTitle

		const suggestions = deps.replySuggestions
		// The replies start alongside the rest of `close` (the metadata write, the
		// lock's release); what they send waits in `buffered` until the epilogue,
		// which runs after the release, marks the answer complete.
		let replies:
			| {
					readonly buffered: UIMessageChunk[]
					send: ((chunk: UIMessageChunk) => void) | undefined
					done: Promise<void>
			  }
			| undefined

		const close = async (ending: TurnStreamEnding) => {
			const finished: TurnFinishedEvent<TScope> = {
				...observer.summary({ ending, ...stopOf(request.signal) }),
				scope,
				threadKey,
				labels,
				modelId,
				durationMs: elapsedMs(),
				stageMs: { ...stageMs },
				streamStartedMs,
				ending,
				newMessageText,
				answerText: observer.writtenText(),
				usage
			}

			if (
				suggestions &&
				ending === 'finished' &&
				finished.outcome === 'answered'
			) {
				const answer = observer.answerToFollow()
				const question = newMessageText.trim()
				if (answer && question.length > 0) {
					const offered: NonNullable<typeof replies> = {
						buffered: [],
						send: undefined,
						done: Promise.resolve()
					}
					offered.done = sendReplySuggestions({
						mastra,
						agentId: suggestions.agentId,
						question,
						answer,
						signal: request.signal,
						send: (chunk) =>
							offered.send ? offered.send(chunk) : offered.buffered.push(chunk),
						...(suggestions.requestContext && {
							requestContext: suggestions.requestContext(scope)
						}),
						onError: (error) =>
							logger.error('[better-mastra] the reply suggestions failed', {
								error
							})
					})
					replies = offered
				}
			}

			const title =
				deriveTitle === false
					? null
					: (report('deriveTitle', () => deriveTitle(messages)) ?? null)

			try {
				report('sinks.turnFinished', () => deps.sinks?.turnFinished?.(finished))

				// Nothing to write means no read either: a thread that has its title
				// and already holds the turn's values, or a turn that gives neither.
				// Held under the thread lock so a fast follow-up turn never reads stale
				// metadata or races on the read-modify-write.
				if (needsThreadMetadata(thread, title, prepared.threadMetadata)) {
					// Awaited: the client refreshes its thread list when the stream closes.
					await persistThreadMetadata({
						memory: deps.memory,
						key: threadKey,
						title,
						...(prepared.threadMetadata && {
							metadata: prepared.threadMetadata
						})
					}).catch((error: unknown) =>
						logger.error(
							'[better-mastra] the thread metadata was not written',
							{
								error
							}
						)
					)
				}
			} finally {
				await release()
			}

			if (finished.outcome === 'answered') {
				report('sinks.scoreTurn', () => deps.sinks?.scoreTurn?.(finished))
			}
		}

		// Replies follow an answer that ended normally and leaves nothing to answer on a card.
		const epilogue =
			suggestions &&
			(async (send: (chunk: UIMessageChunk) => void) => {
				if (!replies) return

				send({ type: ANSWER_COMPLETE_PART, data: {}, transient: true })
				for (const chunk of replies.buffered.splice(0)) send(chunk)
				replies.send = send
				await replies.done
			})

		return {
			kind: 'stream',
			threadKey,
			stream: toUserFacingStream(started, {
				observe: (chunk) => {
					observeErrors(chunk)
					observer.observe(chunk)
				},
				...(newMessage && {
					afterStart: {
						type: USER_MESSAGE_PART,
						data: { message: newMessage },
						transient: true
					} as UIMessageChunk
				}),
				close,
				...(epilogue && { epilogue }),
				...(deps.errorSentence && { errorSentence: deps.errorSentence }),
				onInternalError: (error) =>
					logger.error('[better-mastra] the turn stream failed', { error })
			})
		}
	}

	/**
	 * The changes waiting in the thread, read while the turn is prepared; both
	 * only read. A thread never written has none, so its first turn reads
	 * nothing. Undefined when the app keeps no waiting changes.
	 */
	const readWaitingChanges = ():
		Promise<readonly PendingChange[]> | undefined => {
		if (deps.pendingChanges === false) return undefined

		if (thread === null) return Promise.resolve([])

		const read = atStage('thread', () =>
			listPendingChanges(
				resolveMastra(deps.mastra).getAgentById(deps.agentId),
				threadKey
			)
		)
		// A failed preparation leaves it unawaited; awaiting it later still throws.
		read.catch(() => {})

		return read
	}

	const classifyChanges = async (
		waiting: Promise<readonly PendingChange[]> | undefined,
		requestContext: RequestContext,
		memory: { readonly thread: string; readonly resource: string }
	): Promise<{
		readonly changes: TurnChanges
		/** The changes waiting in the thread; undefined when the app keeps none. */
		readonly pending: readonly PendingChange[] | undefined
	}> => {
		const { body, signal } = request

		if (waiting === undefined) {
			return {
				changes: body.resume
					? { kind: 'resume', resume: body.resume }
					: { kind: 'continuation' },
				pending: undefined
			}
		}

		const pending = await waiting
		const changes = classifyTurnChanges(
			{ messages, resume: body.resume },
			pending
		)

		if (changes.kind === 'newMessage' && changes.waiting.length > 0) {
			const { movedOnData } = deps.pendingChanges || {}

			await atStage('tool', () =>
				moveOnFromWaitingChanges(changes.waiting, {
					agent: resolveMastra(deps.mastra).getAgentById(deps.agentId),
					memory,
					requestContext,
					signal,
					...(movedOnData && { movedOnData }),
					onError: (error, change) =>
						logger.error('[better-mastra] a waiting change was not declined', {
							runId: change.runId,
							kind: change.kind,
							error
						})
				})
			)
		}

		return { changes, pending }
	}

	try {
		const usageRefusal = await atStage('usage_limit', async () =>
			deps.admit?.(scope)
		)

		if (usageRefusal) {
			await release()
			return refused(usageRefusal)
		}

		return await startTurn()
	} catch (error) {
		await release()
		throw error
	}
}

/**
 * The client sends only the message the answer is written again for; the
 * thread still holds the answer it replaces, which the model would read and
 * the thread would keep beside the new one.
 */
async function forgetAnswerAfter(
	memory: MastraMemory,
	threadKey: ThreadKey,
	message: UIMessage | undefined
): Promise<void> {
	if (message?.role !== 'user') return

	// ponytail: the newest page only; an answer longer than it keeps its older messages.
	const { messages: stored } = await memory.recall({
		threadId: threadKey.threadId,
		resourceId: threadKey.resourceId,
		perPage: RECENT_MESSAGES,
		hideSignals: false,
		includeTotal: false
	})
	const index = stored.findIndex(
		(storedMessage) => storedMessage.id === message.id
	)
	// Only the answer to this message: a later question, sent from another
	// client, and its answer stay.
	const next = stored.findIndex(
		(storedMessage, at) => at > index && storedMessage.role === 'user'
	)
	const answer =
		index === -1 ? [] : stored.slice(index + 1, next === -1 ? undefined : next)

	if (answer.length > 0) {
		await memory.deleteMessages(answer.map((storedMessage) => storedMessage.id))
	}
}

const DISALLOWED_PART_TYPES = new Set([
	'file',
	'image',
	'file-url',
	'image-url',
	'file-data',
	'image-data',
	'reasoning-file'
])

const DISALLOWED_TOOL_CONTENT_TYPES = new Set([
	'file',
	'image',
	'file-url',
	'image-url',
	'file-data',
	'image-data',
	'media',
	'file-id',
	'file-reference',
	'image-file-id',
	'image-reference',
	'reasoning-file'
])

function isAllowedFileUrl(url: unknown, prefixes: readonly string[]): boolean {
	return (
		typeof url === 'string' &&
		prefixes.some((prefix) => prefix.length > 0 && url.startsWith(prefix))
	)
}

function hasDisallowedToolOutput(value: unknown, depth = 0): boolean {
	if (depth > 4 || !isRecord(value)) return false

	// Unwrap legacy sole-key `{ value }` envelopes as Mastra's normalizeToolOutput does.
	const keys = Object.keys(value)
	if (keys.length === 1 && keys[0] === 'value') {
		return hasDisallowedToolOutput(value.value, depth + 1)
	}

	// AI SDK ToolResultOutput `{ type: 'content', value: [...] }`
	if (value.type === 'content' && Array.isArray(value.value)) {
		return value.value.some(
			(item) =>
				isRecord(item) &&
				typeof item.type === 'string' &&
				DISALLOWED_TOOL_CONTENT_TYPES.has(item.type)
		)
	}

	// MCP-style `{ content: [...] }` tool results carrying media/file blocks
	if (Array.isArray(value.content)) {
		return value.content.some((item) => {
			if (!isRecord(item) || typeof item.type !== 'string') return false
			if (
				item.type === 'file-url' ||
				item.type === 'image-url' ||
				item.type === 'file-data' ||
				item.type === 'image-data' ||
				item.type === 'media' ||
				item.type === 'reasoning-file'
			) {
				return true
			}
			if (item.type === 'image' || item.type === 'file') {
				return (
					item.url !== undefined ||
					item.data !== undefined ||
					item.image !== undefined
				)
			}
			return false
		})
	}

	return false
}

function hasDisallowedPart(
	role: string,
	part: unknown,
	allowedPrefixes: readonly string[]
): boolean {
	if (!isRecord(part) || typeof part.type !== 'string') return false

	if (DISALLOWED_PART_TYPES.has(part.type)) {
		if (
			role === 'user' &&
			part.type === 'file' &&
			isAllowedFileUrl(part.url, allowedPrefixes) &&
			part.data === undefined &&
			part.image === undefined &&
			part.providerReference === undefined
		) {
			return false
		}
		return true
	}

	if (
		part.type === 'dynamic-tool' ||
		part.type === 'tool-result' ||
		part.type.startsWith('tool-')
	) {
		if (
			hasDisallowedToolOutput(part.output) ||
			hasDisallowedToolOutput(part.result)
		) {
			return true
		}
	}

	return false
}

function hasDisallowedMessageMedia(
	message: UIMessage,
	allowedPrefixes: readonly string[]
): boolean {
	const raw = message as unknown as Record<string, unknown>
	if (raw.experimental_attachments !== undefined) return true

	if (raw.content !== undefined) {
		if (Array.isArray(raw.content)) {
			if (
				raw.content.some((part) =>
					hasDisallowedPart(message.role, part, allowedPrefixes)
				)
			) {
				return true
			}
		} else if (isRecord(raw.content)) {
			if (raw.content.experimental_attachments !== undefined) return true
			if (
				Array.isArray(raw.content.parts) &&
				raw.content.parts.some((part) =>
					hasDisallowedPart(message.role, part, allowedPrefixes)
				)
			) {
				return true
			}
		}
	}

	return (message.parts ?? []).some((part) =>
		hasDisallowedPart(message.role, part, allowedPrefixes)
	)
}

/**
 * The messages the turn hands to Mastra, or why the body is refused: a system
 * message, which a client must never send, a disallowed client-supplied media
 * or file part, or a user message over the maximum length. Observational
 * memory's parts a client sent back are dropped. A client tool's error reaches
 * the model as Mastra's `error-text` result.
 */
function readMessages(
	body: ChatTurnBody,
	maxMessageLength: number,
	allowedFileUrlPrefixes: readonly string[]
): UIMessage[] | 'invalid' | 'too_long' {
	if (
		body.messages.some(
			(message) =>
				message.role === 'system' ||
				hasDisallowedMessageMedia(message, allowedFileUrlPrefixes)
		)
	) {
		return 'invalid'
	}

	const isTooLong = body.messages.some(
		(message) =>
			message.role === 'user' && textOf(message).length > maxMessageLength
	)

	return isTooLong ? 'too_long' : body.messages.map(toUserFacingMessage)
}

function textOf(message: UIMessage | undefined): string {
	return (message?.parts ?? [])
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('')
}

const SERVER_ABORTS: readonly unknown[] = [
	'superseded',
	'shutdown'
] satisfies TurnAbortReason[]

/** Who ended an aborted run: the server (`TurnAbortReason` `superseded` or `shutdown`) or the user, whose Stop or disconnect any other abort is. */
function stopOf(signal: AbortSignal): {
	readonly userStopped: boolean
	readonly interrupted: boolean
} {
	const interrupted = signal.aborted && SERVER_ABORTS.includes(signal.reason)

	return { userStopped: signal.aborted && !interrupted, interrupted }
}

interface StageClock {
	/**
	 * Runs one stage's work, unless the turn was aborted before it: a failure
	 * is thrown with its stage, and the time it took is added to the stage's
	 * total.
	 */
	atStage<T>(stage: ChatTurnStage, work: () => Promise<T>): Promise<T>
	readonly stageMs: Partial<Record<ChatTurnStage, number>>
}

/** Stops a turn whose caller already went away, before it spends more work. */
function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new DOMException(
					'The chat turn was aborted before starting.',
					'AbortError'
				)
	}
}

function stageClock(now: () => number, signal: AbortSignal): StageClock {
	const stageMs: Partial<Record<ChatTurnStage, number>> = {}

	return {
		stageMs,
		async atStage(stage, work) {
			throwIfAborted(signal)
			const startedAt = now()

			try {
				return await work()
			} catch (error) {
				throw error instanceof ChatTurnStageError
					? error
					: new ChatTurnStageError(stage, error)
			} finally {
				stageMs[stage] = (stageMs[stage] ?? 0) + now() - startedAt
			}
		}
	}
}

/**
 * Calls one of the app's ports that only reports (a sink, a callback) and
 * returns what it returned. One that throws, or returns a promise that
 * rejects, is logged with its name and gives undefined: reporting never ends
 * a turn, cuts its stream or keeps its thread lock.
 */
function reporterOf(logger: ChatTurnLogger) {
	return <T>(port: string, call: () => T): T | undefined => {
		const failed = (error: unknown) =>
			logger.error('[better-mastra] a turn port failed', { port, error })

		try {
			const result = call()

			if (result instanceof Promise) result.catch(failed)

			return result
		} catch (error) {
			failed(error)

			return undefined
		}
	}
}

/** The lock's release, run at most once and never throwing: a failed release is logged and the lock expires on its own. */
function releaseOnce(
	release: () => Promise<void>,
	logger: ChatTurnLogger
): () => Promise<void> {
	return once(() =>
		release().catch((error: unknown) =>
			logger.error('[better-mastra] the thread lock release failed', { error })
		)
	)
}
