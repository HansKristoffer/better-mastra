import { describe, expect, test } from 'bun:test'
import {
	APICallError,
	createUIMessageStreamResponse,
	type UIMessage,
	type UIMessageChunk
} from 'ai'
import { typedSwitch } from 'hanzio'

import { TOOL_CALL_BUDGET_STOP_REASON } from '../protocol/index.js'

import type { PendingChange } from './pending'
import { type ChatSession, createChatSession } from './session'
import type { ChatTurnFailure, ChatTurnState, ChatUserTurn } from './turn'
import { readTurnView, type TurnProblem } from './view'

const userTurn = (queued?: string): ChatUserTurn => ({
	queued,
	retried: false,
	followUps: 0,
	answering: [],
	resumedRunIds: [],
	resume: undefined,
	watching: false
})

const user: UIMessage = {
	id: 'u1',
	role: 'user',
	parts: [{ type: 'text', text: 'Hej' }]
}

const answer = (parts: UIMessage['parts'], id = 'a1'): UIMessage => ({
	id,
	role: 'assistant',
	parts
})

const view = (
	turn: ChatTurnState,
	messages: readonly UIMessage[] = [user],
	options?: Parameters<typeof readTurnView>[2],
	error?: Error
) => readTurnView({ turn }, { messages, error }, options)

const failed = (failure: ChatTurnFailure): ChatTurnState => ({
	kind: 'failed',
	failure
})

describe('readTurnView', () => {
	test('reads a busy turn with nothing on screen as thinking, and its queued message', () => {
		const requesting = view({
			kind: 'requesting',
			userTurn: userTurn('Og så?')
		})

		expect(requesting).toMatchObject({
			busy: true,
			waiting: false,
			queued: 'Og så?',
			problem: null,
			thinking: true,
			listStatus: 'submitted',
			latestAssistantId: undefined
		})
	})

	test('stops thinking once the answer shows text, reasoning the app shows, or progress of its own', () => {
		const streaming: ChatTurnState = { kind: 'streaming', userTurn: userTurn() }
		const reasoning = answer([
			{ type: 'step-start' },
			{ type: 'reasoning', text: 'Hmm', state: 'streaming' }
		])
		const finishedStep = answer([
			{ type: 'step-start' },
			{
				type: 'dynamic-tool',
				toolName: 'search',
				toolCallId: 'c1',
				state: 'output-available',
				input: {},
				output: {}
			}
		])

		expect(
			view(streaming, [user, answer([{ type: 'text', text: 'Svar' }])])
		).toMatchObject({
			thinking: false,
			listStatus: 'streaming',
			latestAssistantId: 'a1'
		})
		expect(view(streaming, [user, reasoning]).thinking).toBe(true)
		expect(
			view(streaming, [user, reasoning], { reasoningVisible: true }).thinking
		).toBe(false)
		expect(view(streaming, [user, finishedStep]).thinking).toBe(true)
		expect(
			view(streaming, [user, finishedStep], { showsProgress: () => true })
				.listStatus
		).toBe('streaming')
	})

	test('reads an idle turn as ready, and a loading thread as submitted', () => {
		expect(view({ kind: 'idle' })).toMatchObject({
			busy: false,
			thinking: false,
			listStatus: 'ready',
			queued: undefined
		})
		expect(view({ kind: 'idle' }, [], { loading: true }).listStatus).toBe(
			'submitted'
		)
	})

	test('says why a failed turn has no answer, and whether Try again helps', () => {
		expect(view(failed({ kind: 'connection-lost' })).problem).toEqual({
			kind: 'connection-lost',
			canRetry: true
		})
		expect(
			view(failed({ kind: 'follow-up-budget-exhausted' })).problem
		).toEqual({
			kind: 'follow-up-budget-exhausted',
			canRetry: false
		})
		expect(view(failed({ kind: 'truncated' })).problem).toEqual({
			kind: 'truncated',
			canRetry: true
		})
		expect(
			view(
				failed({ kind: 'server-error', status: 500 }),
				[user],
				{},
				new Error('Prøv igen senere.')
			).problem
		).toEqual({
			kind: 'server-error',
			status: 500,
			message: 'Prøv igen senere.',
			error: new Error('Prøv igen senere.'),
			canRetry: true
		})
		expect(
			view(
				failed({
					kind: 'refused',
					refusal: {
						code: 'usage_limited',
						canTryAgain: false,
						retryAfterSeconds: 60
					}
				})
			).problem
		).toEqual({
			kind: 'refused',
			code: 'usage_limited',
			retryAfterSeconds: 60,
			canRetry: false
		})
	})

	test('says the server stopped the newest answer early, only once the turn is over', () => {
		const stopped = answer([
			{ type: 'text', text: 'Jeg kigger…' },
			{
				type: 'data-tripwire',
				data: { reason: 'tool_call_budget' }
			} as UIMessage['parts'][number]
		])

		expect(view({ kind: 'idle' }, [user, stopped]).problem).toEqual({
			kind: 'stopped',
			reason: 'tool_call_budget',
			canRetry: false
		})
		expect(
			view({ kind: 'requesting', userTurn: userTurn() }, [user, stopped])
				.problem
		).toBeNull()
	})

	test('gives the waiting approval the input of its tool part', () => {
		const approval: PendingChange = {
			kind: 'approval',
			runId: 'run-1',
			toolCallId: 'call-1',
			toolName: 'updateGoal',
			approvalId: 'run-1::call-1'
		}
		const messages = [
			user,
			answer([
				{
					type: 'dynamic-tool',
					toolName: 'updateGoal',
					toolCallId: 'call-1',
					state: 'approval-requested',
					input: { goal: 'Bil' },
					approval: { id: 'run-1::call-1' }
				}
			])
		]
		const waiting = view(
			{ kind: 'waiting', userTurn: userTurn(), changes: [approval] },
			messages
		)

		expect(waiting).toMatchObject({
			busy: false,
			waiting: true,
			thinking: false
		})
		expect(waiting.pendingApproval).toEqual({
			...approval,
			input: { goal: 'Bil' }
		})
	})

	test('shows the sentence the stream ended with, never a transport error', () => {
		const problemWith = (error: Error) =>
			view(failed({ kind: 'server-error', status: 502 }), [user], {}, error)
				.problem
		const transport = new APICallError({
			message: '<html>Bad gateway</html>',
			url: 'https://api.test/chat',
			requestBodyValues: {},
			statusCode: 502
		})
		const network = new TypeError('Load failed')

		expect(problemWith(transport)).toMatchObject({
			kind: 'server-error',
			message: undefined,
			error: transport
		})
		expect(problemWith(network)).toMatchObject({
			message: undefined,
			error: network
		})
		// The AI SDK reads a stream's error chunk into a plain Error.
		expect(problemWith(new Error('Svaret fejlede. Prøv igen.'))).toMatchObject({
			message: 'Svaret fejlede. Prøv igen.'
		})
	})

	test('carries the change marks, so a tool status reads an expired approval', () => {
		const changeMarks = new Map([['call-1', 'expired' as const]])

		expect(
			readTurnView(
				{ turn: { kind: 'idle' }, changeMarks },
				{ messages: [user], error: undefined }
			).changeMarks
		).toBe(changeMarks)
		expect(view({ kind: 'idle' }).changeMarks.size).toBe(0)
	})

	test('shows the second approval of a step once the user answered the first', async () => {
		const bodies: string[] = []
		const approvalStep: UIMessageChunk[] = [
			{ type: 'start', messageId: 'a1' },
			...['call-1', 'call-2'].flatMap((toolCallId): UIMessageChunk[] => [
				{
					type: 'tool-input-available',
					toolCallId,
					toolName: 'deleteBudget',
					input: { budgetId: toolCallId },
					dynamic: true
				},
				{
					type: 'tool-approval-request',
					approvalId: `run-1::${toolCallId}`,
					toolCallId
				}
			]),
			{ type: 'finish' }
		]
		const replies = [approvalStep, [{ type: 'finish' }] as UIMessageChunk[]]
		const session = createChatSession({
			threadId: 't1',
			transport: {
				api: 'https://api.test/chat',
				fetch: async (_input, init) => {
					bodies.push(String(init?.body))
					const chunks = replies.shift() ?? []

					return createUIMessageStreamResponse({
						stream: new ReadableStream({
							start(controller) {
								for (const chunk of chunks) controller.enqueue(chunk)
								controller.close()
							}
						})
					})
				}
			}
		})
		const shown = () =>
			readTurnView(session.getSnapshot(), session.chat.getSnapshot())
				.pendingApproval?.approvalId

		session.send('Slet begge')
		await settled(session, 'waiting')
		expect(shown()).toBe('run-1::call-1')

		session.answerApproval({ approvalId: 'run-1::call-1', approved: true })
		await tick()

		// The turn waits for both until the step's answers go out.
		expect(bodies).toHaveLength(1)
		expect(shown()).toBe('run-1::call-2')

		session.answerApproval({ approvalId: 'run-1::call-2', approved: false })
		await settled(session, 'idle')

		expect(bodies).toHaveLength(2)
		expect(shown()).toBeUndefined()
	})

	test('maps every problem to a sentence with one switch', () => {
		const sentence = (problem: TurnProblem) =>
			typedSwitch(problem, 'kind', {
				'connection-lost': () => 'network',
				'follow-up-budget-exhausted': () => 'stopped',
				truncated: () => 'cut off',
				'server-error': ({ message }) => message ?? 'wrong',
				refused: ({ code }) => `refused:${code}`,
				stopped: ({ reason }) =>
					reason === TOOL_CALL_BUDGET_STOP_REASON ? 'stopped' : 'wrong'
			})

		expect(
			sentence({ kind: 'stopped', reason: 'tool_call_budget', canRetry: false })
		).toBe('stopped')
		expect(
			sentence({
				kind: 'refused',
				code: 'usage_limited',
				retryAfterSeconds: undefined,
				canRetry: false
			})
		).toBe('refused:usage_limited')
	})
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

async function settled(session: ChatSession, kind: string) {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		await tick()

		const { status } = session.chat.getSnapshot()

		if (
			session.getSnapshot().turn.kind === kind &&
			status !== 'submitted' &&
			status !== 'streaming'
		) {
			return
		}
	}

	throw new Error(`Turn did not reach ${kind}`)
}
