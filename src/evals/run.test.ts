import { isDryRun } from '../tools/dryRun.js'
import { describe, expect, test } from 'bun:test'
import { simulateReadableStream, type UIMessageChunk } from 'ai'
import type { EvalCase } from './case.js'
import {
	EVAL_DRY_RUN_KEY,
	type EvalCostInput,
	type EvalTurnInput,
	type EvalTurnResult,
	mapWithConcurrency,
	runEvalCase,
	toEvalUsage,
	withEvalDryRun
} from './run.js'
import type { LlmRegistry } from '../models/registry.js'
import type { ChatTurnResult } from '../turn/runChatTurn.js'

type Page = { path: string }

const testCase: EvalCase<Page> = {
	id: 'deals/open',
	suites: ['smoke'],
	bucket: 'answer',
	persona: 'shop',
	language: 'en',
	page: { path: '/dashboard' },
	turns: [
		'Show me my open deals',
		{ text: 'And the won ones?', page: { path: '/deals' } }
	],
	expect: {}
}

const stream = (chunks: UIMessageChunk[]) =>
	simulateReadableStream({
		chunks,
		initialDelayInMs: null,
		chunkDelayInMs: null
	})

const text = (id: string, delta: string): UIMessageChunk[] => [
	{ type: 'start-step' },
	{ type: 'text-start', id },
	{ type: 'text-delta', id, delta },
	{ type: 'text-end', id },
	{ type: 'finish-step' },
	{ type: 'finish' }
]

describe('running an eval case', () => {
	test('answers client actions, resubmits the thread, and records each turn', async () => {
		const calls: EvalTurnInput<typeof testCase>[] = []
		const trace = await runEvalCase({
			case: testCase,
			modelId: 'test/model',
			answerClientAction: (call) =>
				call.name === 'navigateToPage' ? { navigated: true } : undefined,
			cost: (usage) => (usage.inputTokens ?? 0) / 1000,
			runTurn: (input) => {
				calls.push({ ...input, messages: [...input.messages] })
				input.reportUsage({
					inputTokens: 100,
					outputTokens: 10,
					cacheReadTokens: 60
				})
				if (calls.length === 1) {
					return stream([
						{ type: 'start', messageId: 'a1' },
						{ type: 'start-step' },
						{
							type: 'tool-input-available',
							toolCallId: 'c1',
							toolName: 'navigateToPage',
							input: { path: '/deals' }
						},
						{ type: 'finish-step' },
						{ type: 'finish' }
					])
				}
				return stream([
					...(input.resuming
						? []
						: [{ type: 'start', messageId: 'a2' } as const]),
					...text('t', 'You have two open deals.')
				])
			}
		})

		expect(calls.map((call) => [call.resuming, call.messages.length])).toEqual([
			[false, 1],
			[true, 2],
			[false, 1]
		])
		expect(calls[2]?.page).toEqual({ path: '/deals' })
		expect(calls[0]?.requestContext.get(EVAL_DRY_RUN_KEY)).toBe(true)
		// Tools of better-mastra/tools see the same run as dry.
		expect(isDryRun(calls[0]?.requestContext)).toBe(true)
		// A resubmit sends the answered client action back.
		expect(calls[1]?.messages[1]?.parts).toContainEqual(
			expect.objectContaining({
				state: 'output-available',
				output: { navigated: true }
			})
		)

		const [first, second] = trace.turns
		expect(first).toEqual(
			expect.objectContaining({
				replyText: 'You have two open deals.',
				steps: 2,
				inputTokens: 200,
				cacheReadTokens: 120,
				outputTokens: 20,
				costUsd: 0.2,
				error: null
			})
		)
		expect(first?.toolCalls).toEqual([
			expect.objectContaining({
				name: 'navigateToPage',
				state: 'output-available',
				output: { navigated: true }
			})
		])
		expect(first?.firstTextMs).toBeGreaterThanOrEqual(0)
		expect(second?.userText).toBe('And the won ones?')
	})

	test('stops on an approval card without answering it', async () => {
		let rounds = 0
		const trace = await runEvalCase({
			case: { ...testCase, turns: ['Mark the deal won'] },
			modelId: 'test/model',
			answerClientAction: () => ({ ok: true }),
			runTurn: () => {
				rounds += 1
				return stream([
					{ type: 'start', messageId: 'a1' },
					{
						type: 'tool-input-available',
						toolCallId: 'c1',
						toolName: 'deal_markWon',
						input: {}
					},
					{ type: 'tool-approval-request', approvalId: 'p1', toolCallId: 'c1' },
					{ type: 'finish' }
				])
			}
		})
		expect(rounds).toBe(1)
		expect(trace.turns[0]?.heldForApproval).toEqual(['deal_markWon'])
	})

	test('records a turn whose stream reports an error part as failed, with what it wrote', async () => {
		// Given a turn that dies after its first sentence, as the chat turn reports a provider failure
		const trace = await runEvalCase({
			case: testCase,
			modelId: 'test/model',
			runTurn: () =>
				stream([
					{ type: 'start', messageId: 'a1' },
					{ type: 'start-step' },
					{ type: 'text-start', id: 't' },
					{ type: 'text-delta', id: 't', delta: 'You have' },
					{ type: 'error', errorText: 'The assistant could not answer.' }
				])
		})

		// Then the turn is a failure, not a short clean answer, and the case stops
		expect(trace.turns).toHaveLength(1)
		expect(trace.turns[0]?.error).toBe('The assistant could not answer.')
		expect(trace.turns[0]?.replyText).toBe('You have')
	})

	test('records a failing turn and stops the case', async () => {
		const trace = await runEvalCase({
			case: testCase,
			modelId: 'test/model',
			runTurn: () => {
				throw new Error('provider down')
			}
		})
		expect(trace.turns).toHaveLength(1)
		expect(trace.turns[0]?.error).toBe('provider down')
		expect(trace.turns[0]?.costUsd).toBe(0)
	})

	test("takes the registry's cost as it is and prices each report at the model under evaluation", async () => {
		const priced: Parameters<LlmRegistry['cost']>[0][] = []
		const cost: LlmRegistry['cost'] = async (input) => {
			priced.push(input)
			return { usd: 0.25, estimated: true }
		}
		const trace = await runEvalCase({
			case: { ...testCase, turns: ['Show me my open deals'] },
			modelId: 'anthropic-direct/claude-haiku-5-5',
			cost,
			runTurn: ({ reportUsage }) => {
				reportUsage(
					toEvalUsage({
						totalUsage: {
							inputTokens: 100,
							outputTokens: 10,
							inputTokenDetails: {
								noCacheTokens: 30,
								cacheReadTokens: 60,
								cacheWriteTokens: 10
							}
						},
						steps: [{ step: 1 }]
					})
				)
				return stream(text('t', 'Two.'))
			}
		})

		expect(priced).toEqual([
			expect.objectContaining({
				modelId: 'anthropic-direct/claude-haiku-5-5',
				steps: [{ step: 1 }],
				usage: {
					inputTokens: 100,
					outputTokens: 10,
					cacheReadTokens: 60,
					cacheWriteTokens: 10
				}
			})
		])
		expect(trace.turns[0]).toEqual(
			expect.objectContaining({
				inputTokens: 100,
				cacheReadTokens: 60,
				cacheWriteTokens: 10,
				costUsd: 0.25
			})
		)
	})

	test('hands cost a report without steps with null steps and the model under evaluation', async () => {
		const priced: EvalCostInput[] = []
		await runEvalCase({
			case: { ...testCase, turns: ['Show me my open deals'] },
			modelId: 'test/model',
			cost: (usage) => {
				priced.push(usage)
				return usage.steps ? 1 : 0
			},
			runTurn: ({ reportUsage }) => {
				reportUsage({ inputTokens: 5, outputTokens: 1 })
				return stream(text('t', 'Two.'))
			}
		})

		expect(priced).toEqual([
			expect.objectContaining({ modelId: 'test/model', steps: null })
		])
	})

	test('a refused turn result fails the turn with its code', async () => {
		const trace = await runEvalCase({
			case: testCase,
			modelId: 'test/model',
			runTurn: () => ({ kind: 'refused', code: 'usage_limited' })
		})

		expect(trace.turns).toHaveLength(1)
		expect(trace.turns[0]?.error).toBe('The turn was refused: usage_limited')
	})

	test('a streamed turn result is read like a stream', async () => {
		const trace = await runEvalCase({
			case: { ...testCase, turns: ['Show me my open deals'] },
			modelId: 'test/model',
			runTurn: () => ({ kind: 'stream', stream: stream(text('t', 'Two.')) })
		})

		expect(trace.turns[0]?.replyText).toBe('Two.')
	})

	test('a memory as cleanup has the thread deleted, and a failed delete does not fail the case', async () => {
		const deleted: string[] = []
		let threadId = ''
		const trace = await runEvalCase({
			case: { ...testCase, turns: ['Show me my open deals'] },
			modelId: 'test/model',
			cleanup: {
				deleteThread: async (id) => {
					deleted.push(id)
					throw new Error('storage down')
				}
			},
			runTurn: (input) => {
				threadId = input.threadId
				return stream(text('t', 'Two.'))
			}
		})

		expect(deleted).toEqual([threadId])
		expect(trace.turns[0]?.replyText).toBe('Two.')
	})
})

test("runChatTurn's result is a turn result as it is", () => {
	const asTurnResult = (result: ChatTurnResult): EvalTurnResult => result
	expect(asTurnResult).toBeFunction()
})

test('toEvalUsage reports no tokens for a run that reported none', () => {
	expect(toEvalUsage({ totalUsage: undefined, steps: [] })).toEqual({
		steps: []
	})
})

test('a dry-run tool answers with a marker inside an eval run only', async () => {
	const tool = withEvalDryRun({
		id: 'deal.markWon',
		execute: async (_input: unknown, _context: unknown): Promise<unknown> => ({
			written: true
		})
	})
	const context = (dryRun: boolean) =>
		({ requestContext: new Map([[EVAL_DRY_RUN_KEY, dryRun]]) }) as never
	expect(await tool.execute?.({} as never, context(true))).toEqual(
		expect.objectContaining({ dryRun: true, tool: 'deal.markWon' })
	)
	expect(await tool.execute?.({} as never, context(false))).toEqual({
		written: true
	})
})

test('a dry-run Mastra tool stays an instance of its class', () => {
	class Tool {
		id = 'deal.markWon'
		execute = async () => ({ written: true })
		describe() {
			return this.id
		}
	}

	const wrapped = withEvalDryRun(new Tool())

	expect(wrapped).toBeInstanceOf(Tool)
	expect(wrapped.describe()).toBe('deal.markWon')
})

test('mapWithConcurrency keeps order with a bounded pool', async () => {
	let inFlight = 0
	let peak = 0
	const results = await mapWithConcurrency([30, 10, 20, 0], 2, async (ms) => {
		inFlight += 1
		peak = Math.max(peak, inFlight)
		await Bun.sleep(ms)
		inFlight -= 1
		return ms
	})
	expect(results).toEqual([30, 10, 20, 0])
	expect(peak).toBe(2)
})
