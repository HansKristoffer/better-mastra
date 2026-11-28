import { describe, expect, spyOn, test } from 'bun:test'
import type { MastraDBMessage } from '@mastra/core/memory'
import { getToolName, isToolUIPart } from 'ai'

import { InMemoryStore } from '@mastra/core/storage'

import {
	type AnswerRating,
	createThreadHandlers,
	deleteResourceThreads,
	ownsThread,
	sweepAbandonedRuns,
	sweepOldThreads
} from './threads.js'
import {
	createHarness,
	DELETE_TOOL,
	LOOKUP_TOOL,
	readTurn,
	SCOPE,
	type Scope,
	textReply,
	toolCallReply,
	userMessage
} from './turnFixtures.test.js'

function handlersFor(harness: ReturnType<typeof createHarness>) {
	return createThreadHandlers<Scope>({
		memory: harness.memory,
		resourceId: (scope) => `${scope.organizationId}:${scope.userId}`,
		userId: (scope) => scope.userId,
		agent: harness.mastra.getAgentById('chat')
	})
}

const STRANGER: Scope = { userId: 'user-2', organizationId: 'org-1' }

describe('createThreadHandlers', () => {
	test("should list and read the caller's thread, and nobody else's", async () => {
		// Given one answered turn
		const harness = createHarness({ replies: [textReply('Hej!')] })
		await readTurn(
			await harness.run({ messages: [userMessage('Hej med dig')] })
		)
		const threads = handlersFor(harness)
		const { threadId } = harness.threadKey

		// When the caller and a stranger read it
		const listed = await threads.list(SCOPE, { page: 0, perPage: 20 })
		const page = await threads.get(SCOPE, { threadId })
		const strangers = await threads.get(STRANGER, { threadId })

		// Then the caller sees both messages and the stranger nothing
		expect(listed.threads.map((thread) => thread.title)).toEqual([
			'Hej med dig'
		])
		expect(page?.messages.map((message) => message.role)).toEqual([
			'user',
			'assistant'
		])
		expect(page?.hasOlder).toBe(false)
		expect(strangers).toBeUndefined()
		expect(
			await threads.list(STRANGER, { page: 0, perPage: 20 })
		).toMatchObject({
			threads: []
		})
	})

	test('should join an answer resumed after a tool result, or only after the parts isResumePoint names', async () => {
		// Given a stored answer that ends in a tool's result and its continuation
		const harness = createHarness({ replies: [] })
		const { threadId, resourceId } = harness.threadKey
		await harness.memory.createThread({ threadId, resourceId, title: 'Hej' })
		const at = (second: number) => new Date(Date.UTC(2026, 9, 21, 9, 0, second))
		const message = (
			id: string,
			role: 'user' | 'assistant',
			second: number,
			parts: MastraDBMessage['content']['parts']
		): MastraDBMessage => ({
			id,
			role,
			threadId,
			resourceId,
			createdAt: at(second),
			content: { format: 2, parts }
		})
		await harness.memory.saveMessages({
			messages: [
				message('u1', 'user', 0, [{ type: 'text', text: 'Hvad brugte jeg?' }]),
				message('a1', 'assistant', 1, [
					{
						type: 'tool-invocation',
						toolInvocation: {
							state: 'result',
							toolCallId: 'call-1',
							toolName: LOOKUP_TOOL,
							args: {},
							result: { total: 1200 }
						}
					}
				]),
				message('a2', 'assistant', 2, [{ type: 'text', text: '1.200 kr.' }])
			]
		})

		// When it is read with the default and with a predicate that skips that tool
		const joined = await handlersFor(harness).get(SCOPE, { threadId })
		const apart = await createThreadHandlers<Scope>({
			memory: harness.memory,
			resourceId: (scope) => `${scope.organizationId}:${scope.userId}`,
			userId: (scope) => scope.userId,
			isResumePoint: (part) =>
				isToolUIPart(part) && getToolName(part) === 'openScreen'
		}).get(SCOPE, { threadId })

		// Then the default joins the two answers under the first id, the predicate keeps them apart
		expect(joined?.messages.map((m) => m.id)).toEqual(['u1', 'a1'])
		expect(joined?.messages[1]?.parts.at(-1)).toEqual(
			expect.objectContaining({ type: 'text', text: '1.200 kr.' })
		)
		expect(apart?.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'a2'])
	})

	test('should page older messages with the cursor', async () => {
		// Given two turns
		const harness = createHarness({ replies: [textReply('Svar')] })
		const first = userMessage('Første')
		const firstTurn = await readTurn(await harness.run({ messages: [first] }))
		await readTurn(
			await harness.run({
				messages: [first, firstTurn.message!, userMessage('Anden')]
			})
		)
		const threads = handlersFor(harness)
		const { threadId } = harness.threadKey

		// When reading two messages at a time
		const newest = await threads.get(SCOPE, { threadId, limit: 2 })
		const older = await threads.get(SCOPE, {
			threadId,
			limit: 2,
			...(newest?.nextCursor && { cursor: newest.nextCursor })
		})

		// Then the pages hold the newest turn, then the first
		expect(newest?.hasOlder).toBe(true)
		expect(older?.hasOlder).toBe(false)
		expect(
			[...(older?.messages ?? []), ...(newest?.messages ?? [])].map(
				(message) => message.role
			)
		).toEqual(['user', 'assistant', 'user', 'assistant'])
	})

	test('should show the approval waiting in the thread', async () => {
		const harness = createHarness({
			replies: [toolCallReply(DELETE_TOOL, { budgetId: 'b-1' })]
		})
		await readTurn(await harness.run({ messages: [userMessage('Slet')] }))

		const page = await handlersFor(harness).get(SCOPE, {
			threadId: harness.threadKey.threadId
		})

		expect(page?.pendingChanges).toEqual([
			expect.objectContaining({ kind: 'approval', toolName: DELETE_TOOL })
		])
	})

	test('should delete the thread, its observations and its waiting runs', async () => {
		// Given a thread with a deletion waiting for approval
		const harness = createHarness({
			replies: [toolCallReply(DELETE_TOOL, { budgetId: 'b-1' })]
		})
		await readTurn(await harness.run({ messages: [userMessage('Slet')] }))
		const store = await harness.memory.storage.getStore('memory')
		const clear = spyOn(store!, 'clearObservationalMemory')
		const threads = handlersFor(harness)
		const { threadId, resourceId } = harness.threadKey

		// When a stranger and then the caller delete it
		const strangers = await threads.delete(STRANGER, threadId)
		const callers = await threads.delete(SCOPE, threadId)

		// Then only the caller's delete removes it, with everything tied to it
		expect(strangers).toBe('not_found')
		expect(callers).toBe('deleted')
		expect(await harness.memory.getThreadById({ threadId })).toBeNull()
		expect(clear).toHaveBeenCalledWith(threadId, resourceId)
		const agent = harness.mastra.getAgentById('chat')
		expect(
			(await agent.listSuspendedRuns(harness.threadKey)).runs
		).toHaveLength(0)
	})

	test('should leave a thread a turn holds', async () => {
		const harness = createHarness()
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))
		const threads = createThreadHandlers<Scope>({
			memory: harness.memory,
			resourceId: (scope) => `${scope.organizationId}:${scope.userId}`,
			userId: (scope) => scope.userId,
			lock: async () => null
		})

		expect(await threads.delete(SCOPE, harness.threadKey.threadId)).toBe(
			'locked'
		)
	})

	test("should answer the route's ownsThread from the scope, a running first turn included", async () => {
		const harness = createHarness()
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))
		const threads = createThreadHandlers<Scope>({
			memory: harness.memory,
			resourceId: (scope) => `${scope.organizationId}:${scope.userId}`,
			userId: (scope) => scope.userId,
			resumable: {
				resourceOf: async (threadId) =>
					threadId === 'running' ? 'org-1:user-1' : null
			}
		})
		const { threadId } = harness.threadKey

		expect(await threads.ownsThread(SCOPE, threadId)).toBe(true)
		expect(await threads.ownsThread(STRANGER, threadId)).toBe(false)
		expect(await threads.ownsThread(SCOPE, 'running')).toBe(true)
		expect(await threads.ownsThread(STRANGER, 'running')).toBe(false)
		expect(await threads.ownsThread(SCOPE, 'never-sent')).toBeUndefined()
	})

	test('should not hand a running first turn of a shared resource to another member when belongsTo is set', async () => {
		// Given a resource shared by an organization, a belongsTo that checks the
		// thread's author, and a first turn still running before its thread is stored
		const harness = createHarness()
		const threads = createThreadHandlers<Scope>({
			memory: harness.memory,
			resourceId: (scope) => scope.organizationId,
			userId: (scope) => scope.userId,
			belongsTo: (thread, scope) => thread.metadata?.userId === scope.userId,
			resumable: {
				resourceOf: async (threadId) =>
					threadId === 'running' ? 'org-1' : null
			}
		})

		// When another member of the organization asks for it
		// Then it is not theirs to reconnect to or stop
		expect(await threads.ownsThread(STRANGER, 'running')).toBeUndefined()
		expect(await threads.ownsThread(SCOPE, 'running')).toBeUndefined()
	})

	test('should not rate a message that is not an answer in the thread', async () => {
		const harness = createHarness()
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))

		const rated = await handlersFor(harness).rate(SCOPE, {
			threadId: harness.threadKey.threadId,
			messageId: 'not-there',
			rating: 'up'
		})

		expect(rated).toBe(false)
	})

	test("should keep ratings in the app's own store, without observability", async () => {
		// Given an answered turn and a rating store of the app's
		const harness = createHarness({ replies: [textReply('Hej!')] })
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))
		const stored = new Map<string, AnswerRating>()
		const threads = createThreadHandlers<Scope>({
			memory: harness.memory,
			resourceId: (scope) => `${scope.organizationId}:${scope.userId}`,
			userId: (scope) => scope.userId,
			ratings: {
				read: async (_scope, _thread, answerIds) =>
					Object.fromEntries(
						answerIds.flatMap((id) => {
							const rating = stored.get(id)
							return rating ? [[id, rating]] : []
						})
					),
				write: async (_scope, _thread, input) => {
					stored.set(input.messageId, {
						rating: input.rating,
						reason: input.reason
					})
				}
			}
		})
		const { threadId } = harness.threadKey
		const answer = (await threads.get(SCOPE, { threadId }))?.messages.at(-1)

		// When the caller rates the answer
		const rated = await threads.rate(SCOPE, {
			threadId,
			messageId: answer?.id ?? '',
			rating: 'down',
			reason: 'Too long'
		})

		// Then the next read of the thread shows it
		expect(rated).toBe(true)
		expect((await threads.get(SCOPE, { threadId }))?.ratings).toEqual({
			[answer?.id ?? '']: { rating: 'down', reason: 'Too long' }
		})
	})
})

describe('ownsThread', () => {
	test('should answer for the owner, refuse another resource, and leave a new thread undecided', async () => {
		const harness = createHarness()
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))
		const { threadId, resourceId } = harness.threadKey
		const memory = harness.memory

		expect(await ownsThread({ memory, threadId, resourceId })).toBe(true)
		expect(
			await ownsThread({ memory, threadId, resourceId: 'org-1:user-2' })
		).toBe(false)
		expect(
			await ownsThread({ memory, threadId: 'never-sent', resourceId })
		).toBeUndefined()
	})
})

describe('deleteResourceThreads', () => {
	test("should delete every thread of the resource with its waiting runs, and nobody else's", async () => {
		// Given a thread with a deletion waiting for approval, a second thread, and a stranger's
		const harness = createHarness({
			replies: [toolCallReply(DELETE_TOOL, { budgetId: 'b-1' })]
		})
		await readTurn(await harness.run({ messages: [userMessage('Slet')] }))
		const { threadId, resourceId } = harness.threadKey
		const memory = harness.memory
		await memory.createThread({ threadId: 'second', resourceId })
		await memory.createThread({
			threadId: 'theirs',
			resourceId: 'org-1:user-2'
		})
		const agent = harness.mastra.getAgentById('chat')

		// When the resource's threads are deleted
		const deleted = await deleteResourceThreads({ memory, resourceId, agent })

		// Then both of its threads and the waiting run are gone, and the stranger's stays
		expect(deleted).toBe(2)
		expect(await memory.getThreadById({ threadId })).toBeNull()
		expect(await memory.getThreadById({ threadId: 'second' })).toBeNull()
		expect(await memory.getThreadById({ threadId: 'theirs' })).not.toBeNull()
		expect(
			(await agent.listSuspendedRuns(harness.threadKey)).runs
		).toHaveLength(0)
	})

	test('should go on past a failing thread with onError, and reject without it', async () => {
		const harness = createHarness()
		const memory = harness.memory
		const resourceId = 'org-1:user-1'
		await memory.createThread({ threadId: 'a', resourceId })
		await memory.createThread({ threadId: 'b', resourceId })
		const deleteThread = memory.deleteThread.bind(memory)
		spyOn(memory, 'deleteThread').mockImplementation(async (id) => {
			if (id === 'a') throw new Error('storage down')
			await deleteThread(id)
		})
		const failed: string[] = []

		expect(
			await deleteResourceThreads({
				memory,
				resourceId,
				onError: (_error, id) => failed.push(id)
			})
		).toBe(1)
		await expect(deleteResourceThreads({ memory, resourceId })).rejects.toThrow(
			'storage down'
		)
		expect(failed).toEqual(['a'])
		expect(await memory.getThreadById({ threadId: 'b' })).toBeNull()
	})
})

describe('deleteThreadEverywhere', () => {
	test('should leave the thread listed when a cleanup fails, so a retry finishes the purge', async () => {
		// Given a thread with a deletion waiting for approval, and a workflows store that fails once
		const harness = createHarness({
			replies: [toolCallReply(DELETE_TOOL, { budgetId: 'b-1' })]
		})
		await readTurn(await harness.run({ messages: [userMessage('Slet')] }))
		const { threadId, resourceId } = harness.threadKey
		const memory = harness.memory
		const agent = harness.mastra.getAgentById('chat')
		const workflows = await memory.storage.getStore('workflows')
		const deleteRun = workflows!.deleteWorkflowRunById.bind(workflows)
		let failures = 1
		spyOn(workflows!, 'deleteWorkflowRunById').mockImplementation(
			async (input) => {
				if (failures-- > 0) throw new Error('storage down')
				await deleteRun(input)
			}
		)

		// When the first purge fails on the runs and the next one retries
		await expect(
			deleteResourceThreads({ memory, resourceId, agent })
		).rejects.toThrow('storage down')
		expect(await memory.getThreadById({ threadId })).not.toBeNull()
		const retried = await deleteResourceThreads({ memory, resourceId, agent })

		// Then the retry finds the thread and removes it with its waiting run
		expect(retried).toBe(1)
		expect(await memory.getThreadById({ threadId })).toBeNull()
		expect(
			(await agent.listSuspendedRuns(harness.threadKey)).runs
		).toHaveLength(0)
	})
})

describe('sweepOldThreads', () => {
	test('should delete only the threads untouched since the cutoff', async () => {
		// Given one stored thread
		const harness = createHarness()
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))

		// When sweeping with a cutoff before and after it
		const early = await sweepOldThreads({
			memory: harness.memory,
			olderThan: new Date(0)
		})
		const late = await sweepOldThreads({
			memory: harness.memory,
			olderThan: new Date(Date.now() + 60_000)
		})

		// Then only the later sweep deletes it
		expect([early.deleted, late.deleted]).toEqual([0, 1])
		expect(
			await harness.memory.getThreadById({
				threadId: harness.threadKey.threadId
			})
		).toBeNull()
	})
})

test('should sweep every expired thread, not only the first batch, and keep live ones', async () => {
	// Given more expired threads than two batches hold, a foreign one and a live one
	const harness = createHarness()
	const saveThread = (id: string, ageDays: number) => {
		const at = new Date(Date.now() - ageDays * 86_400_000)
		return harness.memory.saveThread({
			thread: {
				id,
				resourceId: 'r',
				title: '',
				metadata: {},
				createdAt: at,
				updatedAt: at
			}
		})
	}
	await Promise.all(
		Array.from({ length: 25 }, (_, i) => saveThread(`old-${i}`, 120))
	)
	await saveThread('foreign-old', 121)
	await saveThread('live', 3)

	// When sweeping in batches of ten, leaving the foreign thread alone
	const result = await sweepOldThreads({
		memory: harness.memory,
		olderThan: new Date(Date.now() - 90 * 86_400_000),
		batchSize: 10,
		filter: (thread) => thread.id.startsWith('old-')
	})

	// Then every expired chat thread is gone and the rest stay
	const { threads } = await harness.memory.listThreads({ perPage: false })
	expect(result).toEqual({ deleted: 25, failed: 0 })
	expect(threads.map((thread) => thread.id).sort()).toEqual([
		'foreign-old',
		'live'
	])
})

describe('sweepAbandonedRuns', () => {
	async function suspendedRuns(threadIds: readonly string[]) {
		const store = new InMemoryStore()
		const workflows = await store.getStore('workflows')

		if (!workflows) throw new Error('The store has no workflows domain.')

		for (const [index, threadId] of threadIds.entries()) {
			await workflows.persistWorkflowSnapshot({
				workflowName: 'agentic-loop',
				runId: `run-${index}`,
				snapshot: {
					status: 'suspended',
					context: {
						input: {
							messageListState: { memoryInfo: { threadId, resourceId: 'r' } }
						}
					}
				} as never,
				createdAt: new Date('2026-10-01T00:00:00Z'),
				updatedAt: new Date('2026-10-01T00:00:00Z')
			})
		}

		return workflows
	}

	test('should delete the matching runs under the thread lock and leave a busy thread', async () => {
		// Given three abandoned runs, one of another agent and one on a busy thread
		const workflows = await suspendedRuns([
			'chat:idle',
			'chat:busy',
			'other:idle'
		])
		const locked: string[] = []

		// When the sweep runs for the chat threads
		const deleted = await sweepAbandonedRuns({
			workflows,
			olderThan: new Date('2026-10-10T00:00:00Z'),
			filter: (run) => run.threadId?.startsWith('chat:') === true,
			withLock: async (run, remove) => {
				locked.push(run.threadId ?? '')
				if (run.threadId === 'chat:busy') return false
				await remove()
				return true
			}
		})

		// Then only the idle chat thread's run is gone
		expect(deleted).toBe(1)
		expect(locked.sort()).toEqual(['chat:busy', 'chat:idle'])
		const { runs } = await workflows.listWorkflowRuns({
			workflowName: 'agentic-loop'
		})
		expect(runs.map((run) => run.runId).sort()).toEqual(['run-1', 'run-2'])
	})

	test('should count the runs without deleting them in a dry run', async () => {
		// Given two abandoned runs
		const workflows = await suspendedRuns(['chat:a', 'chat:b'])

		// When the sweep only counts
		const found = await sweepAbandonedRuns({
			workflows,
			olderThan: new Date('2026-10-10T00:00:00Z'),
			dryRun: true
		})

		// Then it reports both and keeps them
		expect(found).toBe(2)
		const { runs } = await workflows.listWorkflowRuns({
			workflowName: 'agentic-loop'
		})
		expect(runs).toHaveLength(2)
	})

	test("should read the workflows from the memory's storage, and sweep nothing without them", async () => {
		const workflows = await suspendedRuns(['chat:a'])
		const memory = (store: unknown) => ({
			storage: { getStore: async () => store } as never
		})

		expect(
			await sweepAbandonedRuns({
				memory: memory(workflows),
				olderThan: new Date('2026-10-10T00:00:00Z')
			})
		).toBe(1)
		expect(
			await sweepAbandonedRuns({
				memory: memory(undefined),
				olderThan: new Date('2026-10-10T00:00:00Z')
			})
		).toBe(0)
	})

	test('accepts a ThreadLock shorthand directly via `lock`', async () => {
		const workflows = await suspendedRuns(['chat:idle', 'chat:busy'])
		const deleted = await sweepAbandonedRuns({
			workflows,
			olderThan: new Date('2026-10-10T00:00:00Z'),
			lock: async ({ threadId }) =>
				threadId === 'chat:busy' ? null : async () => {}
		})

		expect(deleted).toBe(1)
	})
})

test('ownsThread checks resumable.resourceOf for a turn-1 thread not yet in memory', async () => {
	const memory = {
		getThreadById: async () => null
	} as unknown as Parameters<typeof ownsThread>[0]['memory']

	expect(
		await ownsThread({
			memory,
			threadId: 'new-thread',
			resourceId: 'user-a',
			resumable: { resourceOf: async () => 'user-a' }
		})
	).toBe(true)

	expect(
		await ownsThread({
			memory,
			threadId: 'new-thread',
			resourceId: 'user-b',
			resumable: { resourceOf: async () => 'user-a' }
		})
	).toBe(false)
})
