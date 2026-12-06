import { describe, expect, test } from 'bun:test'
import type { MastraDBMessage } from '@mastra/core/agent'
import type { DatasetItem } from '@mastra/core/storage'
import { createTestMessage } from '@mastra/evals/scorers/utils'
import type { EvalCase } from './case.js'
import {
	assertLocalDatabase,
	type DatasetItemWithId,
	planDatasetSync,
	readRunOutput,
	threadTurnsToDatasetItems,
	traceOfRun
} from './mastra.js'

const GROCERIES: EvalCase = {
	id: 'spending-groceries',
	suites: ['smoke'],
	bucket: 'answer',
	persona: 'review',
	language: 'da',
	turns: ['Hvor meget brugte jeg på dagligvarer?', 'Og måneden før?'],
	expect: {
		tools: ['transaction_getSummary'],
		forbidTools: ['electricity_getPrices']
	},
	tags: ['spending']
}

function answer(
	id: string,
	text: string,
	tools: {
		toolName: string
		args?: Record<string, unknown>
		result: unknown
	}[] = []
) {
	return createTestMessage({
		id,
		role: 'assistant',
		content: text,
		parts: [
			...tools.map((tool, index) => ({
				type: 'tool-invocation' as const,
				toolInvocation: {
					state: 'result' as const,
					toolCallId: `${id}-call-${index}`,
					toolName: tool.toolName,
					args: tool.args ?? {},
					result: tool.result
				},
				providerMetadata: {
					mastra: { modelOutput: { type: 'text', value: `shown ${index}` } }
				}
			})),
			{ type: 'text' as const, text }
		]
	})
}

describe('reading a run', () => {
	test("reads each answer once when a follow-up turn's output repeats the earlier turn", () => {
		const first = answer('answer-1', 'Du har brugt 6.730 kr. hos Wolt i år.', [
			{ toolName: 'transaction_getSummary', result: { expenses: 6730 } }
		])
		const second = answer('answer-2', 'De seneste: 16. okt. 449 kr.')
		const output = readRunOutput([first, first, second])
		expect(output.answers).toEqual([
			'Du har brugt 6.730 kr. hos Wolt i år.',
			'De seneste: 16. okt. 449 kr.'
		])
		expect(output.calledTools).toEqual(['transaction_getSummary'])
		expect(output.toolResults).toEqual([
			expect.objectContaining({
				displayText: 'shown 0',
				output: { expenses: 6730 }
			})
		])
	})
})

describe('a run that ends on a change waiting for approval', () => {
	/** An answer whose write call waits for the user, as Mastra stores it, beside a call that failed. */
	const proposal = createTestMessage({
		id: 'proposal',
		role: 'assistant',
		content: '',
		parts: [
			{
				type: 'tool-invocation' as const,
				toolInvocation: {
					state: 'call' as const,
					toolCallId: 'call-write',
					toolName: 'budget_update',
					args: { amount: 500 }
				}
			}
		]
	})
	proposal.content.metadata = {
		pendingToolApprovals: {
			budget_update: { toolCallId: 'call-write', toolName: 'budget_update' }
		}
	}
	const stranded = createTestMessage({
		id: 'stranded',
		role: 'assistant',
		content: '',
		parts: [
			{
				type: 'tool-invocation' as const,
				toolInvocation: {
					state: 'call' as const,
					toolCallId: 'call-read',
					toolName: 'budget_get',
					args: {}
				}
			}
		]
	})
	test('reads the waiting call as a proposal, not as a failed call or a result', () => {
		const output = readRunOutput([proposal, stranded])

		expect(output.calledTools).toEqual(['budget_update', 'budget_get'])
		expect(output.waitingCalls.map((call) => call.toolName)).toEqual([
			'budget_update'
		])
		expect(output.failedCalls.map((call) => call.toolName)).toEqual([
			'budget_get'
		])
		expect(output.toolResults).toEqual([])
		expect(traceOfRun({ output: [proposal] }).turns[0]).toMatchObject({
			heldForApproval: ['budget_update'],
			toolCalls: [{ name: 'budget_update', errorText: null }]
		})
	})
})

describe('the dataset sync', () => {
	const BALANCES: EvalCase = {
		...GROCERIES,
		id: 'balances',
		turns: ['Hvor mange penge har jeg?']
	}
	const toDatasetItem = (testCase: EvalCase): DatasetItemWithId => ({
		externalId: testCase.id,
		input: testCase.turns,
		groundTruth: { caseId: testCase.id, expect: testCase.expect },
		metadata: { persona: testCase.persona, language: testCase.language }
	})
	const stored = (id: string, testCase: EvalCase): DatasetItem => {
		const now = new Date('2026-10-19T08:00:00Z')
		return {
			...toDatasetItem(testCase),
			id,
			datasetId: 'cases',
			datasetVersion: 1,
			createdAt: now,
			updatedAt: now
		} as DatasetItem
	}
	const reversed = (value: unknown) =>
		Object.fromEntries(Object.entries(value as object).toReversed())

	test('adds new cases, updates changed ones, deletes removed ones and leaves the rest', () => {
		const unchanged = stored('stored-1', BALANCES)
		const plan = planDatasetSync(
			[BALANCES, GROCERIES, { ...BALANCES, id: 'new-case' }].map((c) =>
				toDatasetItem(c)
			),
			[
				{
					...unchanged,
					groundTruth: reversed(unchanged.groundTruth),
					metadata: reversed(unchanged.metadata)
				},
				stored('stored-2', { ...GROCERIES, turns: ['Gammelt spørgsmål'] }),
				stored('stored-3', { ...GROCERIES, id: 'removed-case' })
			]
		)
		expect(plan).toEqual({
			add: [expect.objectContaining({ externalId: 'new-case' })],
			update: [
				{
					itemId: 'stored-2',
					item: expect.objectContaining({ input: GROCERIES.turns })
				}
			],
			remove: ['stored-3']
		})
	})
})

describe('a copied thread turn', () => {
	const recordedAt = new Date('2026-10-18T09:30:00.000Z')
	const messages: MastraDBMessage[] = [
		{
			...createTestMessage({
				id: 'user-1',
				role: 'user',
				content: 'Hvordan går budgettet?'
			}),
			createdAt: recordedAt
		},
		answer('answer-1', 'Du har brugt 12.346 kr.', [
			{
				toolName: 'budget_getSummary',
				args: { month: '2026-10' },
				result: { total: 12346 }
			}
		]),
		createTestMessage({ id: 'user-2', role: 'user', content: 'Tak' }),
		answer('answer-2', 'Velbekomme.', [{ toolName: 'goal_list', result: [] }])
	]

	test("keeps the user's message and that turn's tool results as mocks, denying the rest", () => {
		expect(
			threadTurnsToDatasetItems({
				messages,
				messageIds: ['user-1'],
				externalIdPrefix: 'chat:',
				metadata: (user) => ({ recordedAt: user.createdAt.toISOString() })
			})
		).toEqual([
			{
				externalId: 'chat:user-1',
				input: ['Hvordan går budgettet?'],
				groundTruth: { caseId: 'chat:user-1' },
				toolMocks: [
					{
						toolName: 'budget_getSummary',
						args: { month: '2026-10' },
						output: { total: 12346 },
						matchArgs: 'ignore'
					}
				],
				unmockedToolPolicy: 'deny',
				metadata: { recordedAt: recordedAt.toISOString() }
			}
		])
	})

	test('refuses a message that is not a user message', () => {
		expect(() =>
			threadTurnsToDatasetItems({ messages, messageIds: ['answer-1'] })
		).toThrow('Message answer-1 is not a user message of the thread.')
	})
})

test('the local-database guard refuses anything but development on this machine', () => {
	const local = {
		APP_ENV: 'development',
		DATABASE_URL: 'postgres://u@localhost:5432/db'
	}
	expect(() => assertLocalDatabase(local)).not.toThrow()
	expect(() =>
		assertLocalDatabase({ ...local, APP_ENV: 'production' })
	).toThrow()
	expect(() =>
		assertLocalDatabase({
			...local,
			DATABASE_URL: 'postgres://u@db.example.com/db'
		})
	).toThrow()
})
