import { describe, expect, test } from 'bun:test'
import {
	createAgentTestRun,
	createTestMessage
} from '@mastra/evals/scorers/utils'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { EvalCase, EvalTrace } from './case.js'
import { defineEvalConfig } from './config.js'
import {
	caseJudge,
	caseTask,
	defaultJudgeSystem,
	defineJudge,
	judgeTurnOfRun,
	type JudgeVerdict,
	renderTranscript
} from './judge.js'

const USAGE = {
	inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 }
}

/** A judge model that answers every call with the output as JSON, and keeps the prompts it saw. */
function judgeModel(output: unknown) {
	const text = JSON.stringify(output)
	const prompts: string[] = []
	const model = new MockLanguageModelV4({
		doGenerate: async (options) => {
			prompts.push(JSON.stringify(options.prompt))
			return {
				content: [{ type: 'text', text }],
				finishReason: { unified: 'stop', raw: 'stop' },
				usage: USAGE,
				warnings: []
			}
		},
		doStream: async (options) => {
			prompts.push(JSON.stringify(options.prompt))
			return {
				stream: simulateReadableStream({
					chunks: [
						{ type: 'stream-start', warnings: [] },
						{ type: 'text-start', id: 't' },
						{ type: 'text-delta', id: 't', delta: text },
						{ type: 'text-end', id: 't' },
						{
							type: 'finish',
							finishReason: { unified: 'stop', raw: 'stop' },
							usage: USAGE
						}
					]
				})
			}
		}
	})
	return { model, prompts }
}

const verdict: JudgeVerdict = {
	outcome: 'partly',
	grounded: true,
	concise: true,
	naturalLanguage: true,
	frictions: [{ fault: 'toolContract', what: 'Read the wrong month.' }]
}

describe('a judge', () => {
	test('judges a transcript with the page, facts and task in the prompt', async () => {
		const { model, prompts } = judgeModel(verdict)
		const judge = defineJudge({
			version: 'test-v1',
			model,
			system: defaultJudgeSystem({ assistant: 'Helper', user: 'staff member' })
		})
		const result = await judge.judge({
			page: { path: '/deals', title: 'Deals' },
			instructionFacts: { plan: 'pro' },
			task: 'Answers from the tools, changing nothing.',
			turns: [
				{
					userText: 'How many open deals?',
					replyText: 'Two.',
					toolCalls: [
						{
							name: 'deal_list',
							input: {},
							output: { count: 2 },
							errorText: null
						}
					]
				}
			]
		})
		expect(result).toEqual(verdict)
		expect(prompts[0]).toContain('Answers from the tools, changing nothing.')
		expect(prompts[0]).toContain('deal_list')
		expect(prompts[0]).toContain('Helper')
	})

	test('scores a Mastra run with the same rubric', async () => {
		const { model } = judgeModel(verdict)
		const scorer = defineJudge({
			version: 'test-v1',
			model,
			system: 'Judge.'
		}).scorer()
		const result = await scorer.run(
			createAgentTestRun({
				inputMessages: [
					createTestMessage({ role: 'user', content: 'How many?' })
				],
				output: [createTestMessage({ role: 'assistant', content: 'Two.' })]
			})
		)
		expect(result).toEqual(expect.objectContaining({ score: 0.5 }))
		expect(scorer.id).toBe('judge-test-v1')
	})

	test('judges through the app generate hook, which needs no model', async () => {
		const requests: { system: string; prompt: string }[] = []
		const judge = defineJudge({
			version: 'test-v1',
			system: 'Judge.',
			generate: async (request) => {
				requests.push({ system: request.system, prompt: request.prompt })
				return { ...verdict, outcome: 'done' as const }
			}
		})

		const judged = await judge.judge({
			turns: [{ userText: 'How many?', replyText: 'Two.', toolCalls: [] }]
		})

		expect(judged.outcome).toBe('done')
		expect(requests).toEqual([
			{ system: 'Judge.', prompt: expect.stringContaining('User: How many?') }
		])
		expect(() => judge.scorer()).toThrow('has no model')
	})
	test("hands each call's own context to the generate hook", async () => {
		const seen: string[] = []
		const judge = defineJudge({
			version: 'test-v1',
			system: 'Judge.',
			generate: async (
				_request,
				context: { readonly organizationId: string }
			) => {
				seen.push(context.organizationId)
				return verdict
			}
		})

		await judge.judge({ turns: [] }, { organizationId: 'org-1' })

		expect(seen).toEqual(['org-1'])
	})
})

test('a transcript clips long tool payloads and shows errors', () => {
	const transcript = renderTranscript([
		{
			userText: 'Hi',
			replyText: '',
			toolCalls: [
				{ name: 'big', input: {}, output: 'x'.repeat(2000), errorText: null },
				{ name: 'bad', input: {}, output: null, errorText: 'boom' }
			]
		}
	])
	expect(transcript).toContain(`${'x'.repeat(1500)}…`)
	expect(transcript).toContain('Tool bad({}) -> ERROR boom')
	expect(transcript).toContain('Assistant: (no text)')
})

test('judgeTurnOfRun includes failed and waiting tool calls alongside successful ones', () => {
	const run = createAgentTestRun({
		inputMessages: [
			createTestMessage({ role: 'user', content: 'Update deal' })
		],
		output: [
			{
				id: 'a1',
				role: 'assistant',
				createdAt: new Date(),
				content: {
					format: 2,
					metadata: {
						pendingToolApprovals: { c3: { toolCallId: 'c3' } }
					},
					parts: [
						{
							type: 'tool-invocation',
							toolInvocation: {
								state: 'result',
								toolCallId: 'c1',
								toolName: 'deal_get',
								args: { id: 'd1' },
								result: { ok: true }
							}
						},
						{
							type: 'tool-invocation',
							toolInvocation: {
								state: 'result',
								toolCallId: 'c2',
								toolName: 'deal_check',
								args: {},
								result: 'boom',
								isError: true
							}
						},
						{
							type: 'tool-invocation',
							toolInvocation: {
								state: 'call',
								toolCallId: 'c3',
								toolName: 'deal_update',
								args: { stage: 'won' }
							}
						},
						{ type: 'text', text: 'Ready to update.' }
					]
				}
			} as never
		]
	})

	const turn = judgeTurnOfRun(run)
	expect(turn.toolCalls).toEqual([
		{
			name: 'deal_get',
			input: { id: 'd1' },
			output: '{"ok":true}',
			errorText: null
		},
		{ name: 'deal_check', input: {}, output: '"boom"', errorText: '"boom"' },
		{
			name: 'deal_update',
			input: { stage: 'won' },
			output: { waitingForUser: true },
			errorText: null
		}
	])
})

describe('a case judge', () => {
	type Case = EvalCase<{ path: string }, 'owner' | 'staff', 'answer' | 'act'>
	const buckets = {
		answer: 'Answers from what the tools hold, changing nothing.',
		act: 'Carries out the request.'
	}
	const testCase: Case = {
		id: 'docs/create',
		suites: ['smoke'],
		bucket: 'act',
		persona: 'staff',
		language: 'en',
		page: { path: '/docs' },
		turns: ['Write it down'],
		expect: {
			tools: ['docs.create'],
			anyTool: ['docs.search', 'docs.get'],
			expectations: ['Names the document it created.']
		}
	}
	const trace: EvalTrace = {
		caseId: testCase.id,
		modelId: 'test',
		instructionFacts: { plan: 'pro' },
		turns: []
	}

	test('describes the task from the bucket, the expected tools and the expectations', () => {
		expect(
			caseTask(testCase, {
				buckets,
				toolName: (name) => name.replaceAll('.', '_')
			})
		).toBe(
			'Carries out the request. Expected tools: docs_create. Expected one of these tools: docs_search, docs_get. Names the document it created.'
		)
		expect(
			caseTask({ ...testCase, bucket: 'answer', expect: {} }, { buckets })
		).toBe('Answers from what the tools hold, changing nothing.')
	})

	test("judges a run with the case's page, the trace's facts, the task and the case's context", async () => {
		const seen: { prompt: string; persona: string }[] = []
		const judge = defineJudge({
			version: 'test-v1',
			system: 'Judge.',
			generate: async (request, context: { readonly persona: string }) => {
				seen.push({ prompt: request.prompt, persona: context.persona })
				return verdict
			}
		})
		const config = defineEvalConfig<Case>({
			cases: [testCase],
			defaultModel: 'test',
			promptVersion: '1',
			run: async () => trace,
			// The case type reaches `context` from the config.
			judge: caseJudge(judge, {
				buckets,
				context: (judged) => {
					const persona: 'owner' | 'staff' = judged.persona
					return { persona }
				}
			})
		})

		await config.judge?.judge(testCase, trace)

		expect(config.judge?.version).toBe('test-v1')
		expect(seen).toEqual([
			{
				prompt: expect.stringContaining(
					'What a good answer does: Carries out the request. Expected tools: docs.create.'
				),
				persona: 'staff'
			}
		])
		expect(seen[0]?.prompt).toContain('Page: {"path":"/docs"}')
		expect(seen[0]?.prompt).toContain('"plan":"pro"')
		// @ts-expect-error A judge that needs a context needs `context`.
		caseJudge<Case, { readonly persona: string }>(judge, { buckets })
		const anyJudge = defineJudge({
			version: '1',
			system: '',
			generate: async () => verdict
		})
		// @ts-expect-error Every bucket needs its sentence.
		caseJudge<Case>(anyJudge, { buckets: { act: '' } })
	})
})
