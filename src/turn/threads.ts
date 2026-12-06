/**
 * Framework-free handlers for the chat's threads over Mastra memory: list,
 * read a page, delete, rate an answer, and the retention sweep. Every handler
 * takes the caller's scope and answers only threads of the scope's memory
 * resource. Ratings live in the app's own `ratings` store; not the thread's
 * metadata when observational memory runs, which rewrites the metadata from
 * an earlier read.
 */

import { toAISdkMessages } from '@mastra/ai-sdk/ui'
import type { Agent } from '@mastra/core/agent'
import type {
	MastraDBMessage,
	MastraMemory,
	StorageThreadType
} from '@mastra/core/memory'
import {
	getSnapshotMemoryInfo,
	type MemoryStorage,
	type WorkflowRun,
	type WorkflowsStorage
} from '@mastra/core/storage'
import type { UIMessage } from 'ai'
import { isRecord, must, pMap, safeJsonParse } from 'hanzio'

import { joinResumedAnswers } from '../client/messages.js'
import { toUserFacingMessage } from '../protocol/index.js'
import type { ThreadLock } from '../resumable/lock.js'

import { listPendingChanges, type PendingChange } from './changes.js'
import type { ThreadKey } from './types.js'

export interface ThreadSummary {
	readonly id: string
	readonly title: string | undefined
	readonly createdAt: Date
	readonly updatedAt: Date
}

export interface ThreadPage {
	/** AI SDK 7 messages, user-facing parts only, oldest first. */
	readonly messages: readonly UIMessage[]
	readonly hasOlder: boolean
	/** ISO timestamp of the oldest message: the cursor for the next older page. */
	readonly nextCursor: string | undefined
	readonly title: string | undefined
	/** The caller's newest rating of each answer on the page. */
	readonly ratings: Readonly<Record<string, AnswerRating>>
	/** The approvals and suspended tool calls waiting in the thread. */
	readonly pendingChanges: readonly PendingChange[]
}

export interface AnswerRating {
	readonly rating: 'up' | 'down'
	readonly reason: string | undefined
}

export type DeleteThreadResult = 'deleted' | 'not_found' | 'locked'

/** Where the caller's answer ratings live. */
export interface AnswerRatingStore<TScope> {
	/** The caller's ratings of these answers of the thread, by message id. */
	read(
		scope: TScope,
		thread: StorageThreadType,
		answerIds: readonly string[]
	): Promise<Readonly<Record<string, AnswerRating>>>
	/** Stores the caller's rating of an answer of the thread, replacing an earlier one. */
	write(
		scope: TScope,
		thread: StorageThreadType,
		input: {
			readonly messageId: string
			readonly rating: 'up' | 'down'
			readonly reason?: string
		}
	): Promise<void>
}

export interface ThreadHandlersOptions<TScope> {
	readonly memory: MastraMemory
	/** The memory resource of the caller; `deriveThreadKey(scope).resourceId`. */
	resourceId(scope: TScope): string
	/**
	 * Not read: ratings live in `ratings`. Kept so the options apps pass
	 * today still compile.
	 * @deprecated Leave it out.
	 */
	userId?(scope: TScope): string
	/** The caller's answer ratings. Without it `get` shows none and `rate` throws. */
	readonly ratings?: AnswerRatingStore<TScope>
	/** The chat agent, for the thread's pending changes and their snapshots. */
	readonly agent?: Agent
	/** Runs a delete under the thread lock; null when a turn holds it. */
	lock?(key: ThreadKey): Promise<(() => Promise<void>) | null>
	/** The resumable streams, so `ownsThread` knows a first turn still running before its thread is written. */
	readonly resumable?: {
		readonly resourceOf?: (threadKey: string) => Promise<string | null>
	}
}

/** The workflows an agent run is stored as: its loop and its execution, under one run id. */
const AGENT_RUN_WORKFLOWS = ['agentic-loop', 'executionWorkflow'] as const

/** Whether any recalled message may be a Mastra signal or system reminder requiring `hideSignals: true`. */
function hasPossibleSignal(messages: readonly MastraDBMessage[]): boolean {
	for (const message of messages) {
		if ((message.role as string) === 'signal') return true
		const content = message.content
		if (!isRecord(content)) continue
		const metadata = content.metadata
		if (
			isRecord(metadata) &&
			(metadata.signal !== undefined ||
				metadata.systemReminder !== undefined ||
				metadata.isSystemReminder !== undefined)
		) {
			return true
		}
		if (Array.isArray(content.parts)) {
			for (const part of content.parts) {
				if (!isRecord(part)) continue
				if (part.type === 'data-signal' || part.type === 'data-user-message') {
					return true
				}
				if (
					part.type === 'text' &&
					typeof part.text === 'string' &&
					part.text.includes('<system-reminder>')
				) {
					return true
				}
			}
		}
	}
	return false
}

export function createThreadHandlers<TScope>(
	options: ThreadHandlersOptions<TScope>
) {
	const { memory } = options
	const ownThread = async (scope: TScope, threadId: string) => {
		const thread = await memory.getThreadById({ threadId })

		return thread?.resourceId === options.resourceId(scope) ? thread : undefined
	}

	return {
		/**
		 * Whether the thread is the caller's, as `createChatRoute`'s
		 * `ownsThread` answers: `undefined` when no such thread exists yet.
		 * A running first turn counts as the caller's when its stream is of the
		 * caller's resource.
		 */
		async ownsThread(
			scope: TScope,
			threadId: string
		): Promise<boolean | undefined> {
			const thread = await memory.getThreadById({ threadId })

			if (thread) return thread.resourceId === options.resourceId(scope)

			const active = await options.resumable?.resourceOf?.(threadId)
			return active ? active === options.resourceId(scope) : undefined
		},

		/** The caller's threads, newest first. */
		async list(
			scope: TScope,
			page: { readonly page: number; readonly perPage: number }
		): Promise<{
			readonly threads: readonly ThreadSummary[]
			readonly hasMore: boolean
		}> {
			const result = await memory.listThreads({
				filter: { resourceId: options.resourceId(scope) },
				page: page.page,
				perPage: page.perPage,
				orderBy: { field: 'updatedAt', direction: 'DESC' }
			})

			return {
				threads: result.threads.map((thread) => ({
					id: thread.id,
					title: thread.title || undefined,
					createdAt: thread.createdAt,
					updatedAt: thread.updatedAt
				})),
				hasMore: result.hasMore
			}
		},

		/**
		 * The page of messages older than the cursor (no cursor: the newest
		 * page), or undefined when the thread is not the caller's. Pages by the
		 * stored messages, signals included, so a page of signals still moves the
		 * cursor; then reads the visible messages from the oldest one's timestamp
		 * on, inclusively, so the next page's exclusive cursor loses none.
		 */
		async get(
			scope: TScope,
			input: {
				readonly threadId: string
				readonly cursor?: string
				readonly limit?: number
			}
		): Promise<ThreadPage | undefined> {
			const thread = await ownThread(scope, input.threadId)

			if (!thread) return undefined

			const key = { threadId: thread.id, resourceId: thread.resourceId }
			const end =
				input.cursor === undefined ? undefined : new Date(input.cursor)
			const stored = await memory.recall({
				threadId: key.threadId,
				resourceId: key.resourceId,
				perPage: input.limit ?? 30,
				hideSignals: false,
				includeTotal: false,
				filter: { dateRange: { ...(end && { end }), endExclusive: true } }
			})
			const oldest = stored.messages[0]
			// When the whole thread fits on one page and holds no signal messages,
			// the first recall is already exact—skip the redundant second DB query.
			const visible = !oldest
				? { messages: [] as MastraDBMessage[] }
				: !stored.hasMore && !hasPossibleSignal(stored.messages)
					? { messages: stored.messages }
					: await memory.recall({
							threadId: key.threadId,
							resourceId: key.resourceId,
							perPage: false,
							hideSignals: true,
							filter: {
								dateRange: {
									start: oldest.createdAt,
									...(end && { end }),
									endExclusive: true
								}
							}
						})
			const messages = toUiMessages(visible.messages)
			const answerIds = new Set(
				messages.flatMap((message) =>
					message.role === 'assistant' ? [message.id] : []
				)
			)
			const [ratings, pendingChanges] = await Promise.all([
				options.ratings?.read(scope, thread, [...answerIds]) ?? {},
				options.agent ? listPendingChanges(options.agent, key) : []
			])

			return {
				messages,
				hasOlder: stored.hasMore,
				nextCursor:
					stored.hasMore && oldest ? oldest.createdAt.toISOString() : undefined,
				title: thread.title || undefined,
				ratings,
				pendingChanges
			}
		},

		/** Deletes the caller's thread with its messages, observations and suspended runs, unless a turn holds it. */
		async delete(scope: TScope, threadId: string): Promise<DeleteThreadResult> {
			const thread = await ownThread(scope, threadId)

			if (!thread) return 'not_found'

			const key = { threadId, resourceId: thread.resourceId }
			const deleted = await withThreadLock(options.lock, key, () =>
				deleteThreadEverywhere(memory, key, options.agent)
			)

			return deleted ? 'deleted' : 'locked'
		},

		/**
		 * Rates one answer of the caller's thread, replacing their earlier rating
		 * of it; false when the answer is not in the thread. Throws without a
		 * `ratings` store.
		 */
		async rate(
			scope: TScope,
			input: {
				readonly threadId: string
				readonly messageId: string
				readonly rating: 'up' | 'down'
				readonly reason?: string
			}
		): Promise<boolean> {
			const thread = await ownThread(scope, input.threadId)
			const [answer] = thread
				? await findAnswers(memory, input.threadId, [input.messageId])
				: []

			if (!thread || !answer) return false

			const ratings = must(
				options.ratings,
				() => new Error('Rating answers needs a `ratings` store.')
			)

			await ratings.write(scope, thread, {
				messageId: input.messageId,
				rating: input.rating,
				...(input.reason && { reason: input.reason })
			})

			return true
		}
	}
}

/**
 * Deletes a thread, its observations and, with the agent, its suspended runs.
 * The thread row (and with it the messages, which `deleteThread` cascades to)
 * goes last, so a delete that fails partway leaves the thread listed for a
 * retry, by `deleteResourceThreads` or a sweep, to finish.
 */
export async function deleteThreadEverywhere(
	memory: MastraMemory,
	key: ThreadKey,
	agent?: Agent
): Promise<void> {
	const runs = agent
		? (await agent.listSuspendedRuns(key)).runs.map((run) => run.runId)
		: []

	await (
		await memoryStore(memory)
	).clearObservationalMemory(key.threadId, key.resourceId)

	if (runs.length > 0) {
		const workflows = await memory.storage.getStore('workflows')

		if (workflows) {
			for (const runId of runs) await deleteAgentRun(workflows, runId)
		}
	}

	await memory.deleteThread(key.threadId)
}

/**
 * Deletes every thread of a memory resource with everything tied to it, as
 * `deleteThreadEverywhere` does, such as when an account is deleted. Without
 * `onError` the first failure rejects; with it, the other threads still go.
 * Returns how many were deleted.
 */
export async function deleteResourceThreads(input: {
	readonly memory: MastraMemory
	readonly resourceId: string
	/** The chat agent, so the suspended runs, which quote the conversation, go too. */
	readonly agent?: Agent
	readonly onError?: (error: unknown, threadId: string) => void
}): Promise<number> {
	const { threads } = await input.memory.listThreads({
		perPage: false,
		filter: { resourceId: input.resourceId }
	})
	let deleted = 0

	for (const thread of threads) {
		try {
			await deleteThreadEverywhere(
				input.memory,
				{ threadId: thread.id, resourceId: input.resourceId },
				input.agent
			)
			deleted += 1
		} catch (error) {
			if (!input.onError) throw error
			input.onError(error, thread.id)
		}
	}

	return deleted
}

/** Threads `sweepOldThreads` reads per round. */
const SWEEP_BATCH_SIZE = 200

/**
 * Deletes every thread untouched since `olderThan` with everything tied to
 * it, in rounds, oldest first: every expired thread sits ahead of every live
 * one. One failing thread does not stop the sweep; the next run retries it.
 * Returns how many were deleted and how many failed.
 */
export async function sweepOldThreads(input: {
	readonly memory: MastraMemory
	readonly olderThan: Date
	readonly agent?: Agent
	readonly onError?: (error: unknown, threadId: string) => void
}): Promise<{ readonly deleted: number; readonly failed: number }> {
	let deleted = 0
	// Threads that failed stay at the front of the `updatedAt ASC` order; the
	// next round's page starts past them, so scanning never grows O(N^2).
	const failed = new Set<string>()

	for (;;) {
		const page = Math.floor(failed.size / SWEEP_BATCH_SIZE)
		const { threads } = await input.memory.listThreads({
			page,
			perPage: SWEEP_BATCH_SIZE,
			orderBy: { field: 'updatedAt', direction: 'ASC' }
		})
		const expired = threads.filter(
			(thread) => thread.updatedAt < input.olderThan
		)
		const failedBefore = failed.size
		let deletedThisRound = 0

		for (const thread of expired.slice(failed.size - page * SWEEP_BATCH_SIZE)) {
			if (failed.has(thread.id)) continue

			try {
				await deleteThreadEverywhere(
					input.memory,
					{ threadId: thread.id, resourceId: thread.resourceId },
					input.agent
				)
				deletedThisRound += 1
			} catch (error) {
				failed.add(thread.id)
				input.onError?.(error, thread.id)
			}
		}

		deleted += deletedThisRound

		// Done at a live thread, at the last page, or after a round that did nothing.
		if (
			expired.length < threads.length ||
			threads.length < SWEEP_BATCH_SIZE ||
			(deletedThisRound === 0 && failed.size === failedBefore)
		) {
			break
		}
	}

	return { deleted, failed: failed.size }
}

/** A suspended agent run a sweep found. */
export interface AbandonedRun {
	readonly runId: string
	/** The thread its snapshot names, when it names one. */
	readonly threadId: string | undefined
	readonly resourceId: string | undefined
	/** When its snapshot was last stored: when it suspended. */
	readonly suspendedAt: Date
}

/**
 * Deletes the snapshots of agent runs still suspended since before
 * `olderThan`, so an approval nobody answered can no longer be resumed.
 * Returns how many runs were deleted, or with `dryRun` how many would be.
 */
export async function sweepAbandonedRuns(
	input: (
		| { readonly workflows: WorkflowsStorage; readonly memory?: never }
		| {
				/** The memory's storage, when you hold no workflows store: none sweeps nothing. */
				readonly memory: Pick<MastraMemory, 'storage'>
				readonly workflows?: never
		  }
	) & {
		readonly olderThan: Date
		/** Which runs to sweep, such as only the threads of one agent. Default every one. */
		readonly filter?: (run: AbandonedRun) => boolean
		/**
		 * Thread lock (`createThreadLock`): acquires the run's thread before
		 * deleting so an active turn is left alone. Shorthand for `withLock`.
		 */
		readonly lock?: ThreadLock
		/**
		 * Runs `remove` under the app's lock of the run's thread, so a turn that
		 * is resuming the run keeps it. Resolves false when the thread is busy,
		 * which leaves the run to the next sweep.
		 */
		readonly withLock?: (
			run: AbandonedRun,
			remove: () => Promise<void>
		) => Promise<boolean>
		/** Counts the runs without deleting any. */
		readonly dryRun?: boolean
	}
): Promise<number> {
	const workflows =
		input.workflows ?? (await input.memory.storage.getStore('workflows'))

	if (!workflows) return 0

	const perPage = 100
	const abandoned: AbandonedRun[] = []

	for (let page = 0; ; page++) {
		const { runs } = await workflows.listWorkflowRuns({
			workflowName: AGENT_RUN_WORKFLOWS[0],
			status: 'suspended',
			toDate: input.olderThan,
			perPage,
			page
		})

		abandoned.push(
			...runs
				.filter((run) => run.updatedAt <= input.olderThan)
				.map(toAbandonedRun)
				.filter((run) => input.filter?.(run) ?? true)
		)

		if (runs.length < perPage) break
	}

	if (input.dryRun) return abandoned.length

	const { lock } = input
	const withLock =
		input.withLock ??
		((run: AbandonedRun, remove: () => Promise<void>) =>
			lock && run.threadId
				? withThreadLock(lock, { threadId: run.threadId }, remove)
				: remove().then(() => true))
	let deleted = 0

	await pMap(
		abandoned,
		async (run) => {
			if (await withLock(run, () => deleteAgentRun(workflows, run.runId))) {
				deleted += 1
			}
		},
		{ concurrency: 5 }
	)

	return deleted
}

function toAbandonedRun(run: WorkflowRun): AbandonedRun {
	const memory = getSnapshotMemoryInfo(
		typeof run.snapshot === 'string'
			? parseSnapshot(run.snapshot)
			: run.snapshot
	)

	return {
		runId: run.runId,
		threadId: memory?.threadId,
		resourceId: memory?.resourceId ?? run.resourceId,
		suspendedAt: run.updatedAt
	}
}

function parseSnapshot(
	snapshot: string
): Parameters<typeof getSnapshotMemoryInfo>[0] {
	const parsed =
		safeJsonParse<Parameters<typeof getSnapshotMemoryInfo>[0]>(snapshot)

	return parsed.ok ? parsed.data : undefined
}

function toUiMessages(messages: MastraDBMessage[]): UIMessage[] {
	return joinResumedAnswers(
		(toAISdkMessages(messages, { version: 'v7' }) as unknown as UIMessage[])
			.map(toUserFacingMessage)
			.filter((message) => message.parts.length > 0)
	)
}

async function findAnswers(
	memory: MastraMemory,
	threadId: string,
	messageIds: readonly string[]
): Promise<MastraDBMessage[]> {
	const { messages } = await (
		await memoryStore(memory)
	).listMessagesById({
		messageIds: [...messageIds]
	})

	return messages.filter(
		(message) => message.role === 'assistant' && message.threadId === threadId
	)
}

/**
 * Runs `work` under the thread lock, or right away without one; false when a
 * turn holds the thread. A failed release is left to the lock's expiry.
 */
async function withThreadLock<TKey extends { readonly threadId: string }>(
	lock: ((key: TKey) => Promise<(() => Promise<void>) | null>) | undefined,
	key: TKey,
	work: () => Promise<void>
): Promise<boolean> {
	const release = lock ? await lock(key) : async () => {}

	if (!release) return false

	try {
		await work()
	} finally {
		await release().catch(() => {})
	}

	return true
}

/** Deletes an agent run's snapshots: its loop and its execution. */
async function deleteAgentRun(
	workflows: WorkflowsStorage,
	runId: string
): Promise<void> {
	await Promise.all(
		AGENT_RUN_WORKFLOWS.map((workflowName) =>
			workflows.deleteWorkflowRunById({ runId, workflowName })
		)
	)
}

async function memoryStore(memory: MastraMemory): Promise<MemoryStorage> {
	return must(
		await memory.storage.getStore('memory'),
		() => new Error('The memory storage has no memory domain.')
	)
}
