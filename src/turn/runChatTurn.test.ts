import { describe, expect, test } from 'bun:test'
import type { UIMessage } from 'ai'

import {
	ANSWER_COMPLETE_PART,
	defineChatErrors,
	REPLY_SUGGESTIONS_PART,
	USER_MESSAGE_PART
} from '../protocol/index.js'
import {
	createChatCoordinator,
	createResumableStreams,
	createThreadLock
} from '../resumable/index.js'
import { asStepModel } from './agent.js'
import {
	classifyTurnChanges,
	type PendingChange,
	withoutStaleAnswers
} from './changes.js'
import { TURN_ERROR_SENTENCE } from './stream.js'
import {
	ASK_TOOL,
	createHarness,
	createScriptedModel,
	cutOffTextReply,
	cutOffToolCallReply,
	DELETE_TOOL,
	failingReply,
	LOOKUP_TOOL,
	RENAME_TOOL,
	readTurn,
	textReply,
	toolCallReply,
	userMessage
} from './turnFixtures.test.js'

describe('runChatTurn', () => {
	test('should stream the answer, release the lock and title the thread', async () => {
		// Given a model that answers
		const harness = createHarness({
			replies: [textReply('Du har brugt 1.250 kr.')]
		})

		// When the user asks
		const result = await harness.run({
			messages: [userMessage('Hvad har jeg brugt på mad i oktober måned?')]
		})
		const { message } = await readTurn(result)

		// Then the answer reaches the client and the turn closes cleanly
		expect(message?.parts).toContainEqual(
			expect.objectContaining({ type: 'text', text: 'Du har brugt 1.250 kr.' })
		)
		expect(harness.releases).toEqual([harness.threadKey.threadId])
		expect(harness.finished[0]).toMatchObject({
			outcome: 'answered',
			steps: 1,
			modelId: 'test-model',
			newMessageText: 'Hvad har jeg brugt på mad i oktober måned?'
		})
		const thread = await harness.memory.getThreadById({
			threadId: harness.threadKey.threadId
		})
		expect(thread?.title).toBe('Hvad har jeg brugt på mad…')
	})

	test('should run a tool and report it with its tier', async () => {
		// Given a model that looks something up before it answers
		const harness = createHarness({
			replies: [
				toolCallReply(LOOKUP_TOOL, { category: 'food' }),
				textReply('1.250 kr.')
			]
		})

		// When the user asks
		await readTurn(await harness.run({ messages: [userMessage('Mad?')] }))

		// Then the tool settled and the turn counts it
		expect(harness.settled).toEqual([
			expect.objectContaining({
				toolName: LOOKUP_TOOL,
				outcome: 'success',
				tier: 'read',
				durationMs: expect.any(Number)
			})
		])
		expect(harness.finished[0]).toMatchObject({ toolCalls: 1, steps: 2 })
	})

	test('should end the run after a tool in stopAfterTools', async () => {
		// Given a model that asks the user a question, then would go on
		const harness = createHarness({
			replies: [
				toolCallReply(ASK_TOOL, { question: 'Which month?' }),
				textReply('never shown')
			]
		})

		// When the user asks
		const { chunks } = await readTurn(
			await harness.run({ messages: [userMessage('Mad?')] })
		)

		// Then the run ends after the question
		expect(chunks.some((chunk) => chunk.type === 'text-delta')).toBe(false)
		expect(harness.model.doStreamCalls).toHaveLength(1)
	})

	test('should send the one fixed sentence for any model error', async () => {
		// Given a model that fails
		const harness = createHarness({
			replies: [failingReply(new Error('provider key leaked sk-123'))]
		})

		// When the user asks
		const { chunks } = await readTurn(
			await harness.run({ messages: [userMessage('Mad?')] })
		)

		// Then the client sees only the fixed sentence
		const errorTexts = chunks.flatMap((chunk) =>
			chunk.type === 'error' ? [chunk.errorText] : []
		)
		expect(errorTexts.length).toBeGreaterThan(0)
		expect(new Set(errorTexts)).toEqual(new Set([TURN_ERROR_SENTENCE]))
		expect(harness.finished[0]?.outcome).toBe('error')
		expect(harness.releases).toHaveLength(1)
	})

	test('should report a turn the output-token limit cut off inside a tool call as truncated', async () => {
		// Given a model whose output limit ends the call inside the tool's input
		const harness = createHarness({
			replies: [cutOffToolCallReply(LOOKUP_TOOL, '{"category":"fo')]
		})

		// When the user asks
		const { chunks, message } = await readTurn(
			await harness.run({ messages: [userMessage('Mad?')] })
		)

		// Then the turn is not answered: the tool never ran, and the client
		// reads why from Mastra's own finish reason
		expect(harness.finished[0]).toMatchObject({
			outcome: 'truncated',
			toolCalls: 0
		})
		expect(harness.settled).toEqual([])
		expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'length' })
		expect(message?.parts).toContainEqual(
			expect.objectContaining({
				type: `tool-${LOOKUP_TOOL}`,
				state: 'input-streaming'
			})
		)
		expect(harness.releases).toHaveLength(1)
	})

	test('should neither score nor offer replies after an answer the output-token limit cut off', async () => {
		// Given an answer cut off in its text, an app that scores answered
		// turns and offers replies
		const finished: { outcome: string; answerText: string }[] = []
		const scored: unknown[] = []
		const harness = createHarness({
			replies: [cutOffTextReply('Du har brugt 1.250 kr. på')],
			suggestions: [textReply('{"suggestions":["Og i september?"]}')],
			overrides: {
				replySuggestions: { agentId: 'chat-suggestions' },
				sinks: {
					turnFinished: (event) => finished.push(event),
					scoreTurn: (event) => scored.push(event)
				}
			}
		})

		// When the user asks
		const { chunks } = await readTurn(
			await harness.run({ messages: [userMessage('Mad?')] })
		)

		// Then the cut-off text is reported as such, and nothing follows it
		expect(finished[0]).toMatchObject({
			outcome: 'truncated',
			answerText: 'Du har brugt 1.250 kr. på'
		})
		expect(scored).toEqual([])
		expect(chunks.map((chunk) => chunk.type)).not.toContain(
			ANSWER_COMPLETE_PART
		)
		expect(chunks.map((chunk) => chunk.type)).not.toContain(
			REPLY_SUGGESTIONS_PART
		)
	})

	test("should hand a tool's error to the model and report it as the tool's, not as a turn failure", async () => {
		// Given a model that calls a tool that refuses, then answers
		const harness = createHarness({
			replies: [
				toolCallReply(RENAME_TOOL, { budgetId: 'b-404' }),
				textReply('That budget does not exist.')
			]
		})

		// When the user asks
		await readTurn(await harness.run({ messages: [userMessage('Omdøb')] }))

		// Then the model read the refusal, the tool settled with an error, and
		// nothing was logged: the turn itself answered
		expect(JSON.stringify(harness.model.doStreamCalls[1]?.prompt)).toContain(
			'No budget has that id.'
		)
		expect(harness.settled).toEqual([
			expect.objectContaining({ toolName: RENAME_TOOL, outcome: 'error' })
		])
		expect(harness.errors).toEqual([])
		expect(harness.finished[0]?.outcome).toBe('answered')
	})

	test('should send the system prompt, the signal and the cache markers to the model', async () => {
		// Given a turn
		const harness = createHarness()

		// When the user asks
		await readTurn(await harness.run({ messages: [userMessage('Mad?')] }))

		// Then the stable instructions and the user message carry a marker
		const [call] = harness.model.doStreamCalls
		const system = call?.prompt.find((message) => message.role === 'system')
		expect(system?.content).toContain('Stable instructions.')
		expect(system?.providerOptions).toMatchObject({
			anthropic: { cacheControl: { type: 'ephemeral' } }
		})
		expect(JSON.stringify(call?.prompt)).toContain('Now on the budget page.')
		expect(call?.prompt.at(-1)?.providerOptions).toMatchObject({
			openrouter: { cacheControl: { type: 'ephemeral' } }
		})
	})

	test('should send each stable instruction block as its own system message, the last two with a cache marker', async () => {
		// Given a plan with three stable blocks, an empty one and a per-request part
		const harness = createHarness({
			plan: {
				instructions: [
					'Rules for everyone.',
					'',
					'This tenant.',
					'This workspace.'
				],
				perRequestInstructions: 'This thread.'
			}
		})

		// When the user asks
		await readTurn(await harness.run({ messages: [userMessage('Mad?')] }))

		// Then the blocks arrive in order, and only the last two stable ones are cache breakpoints
		const system = (harness.model.doStreamCalls[0]?.prompt ?? []).filter(
			(message) => message.role === 'system'
		)
		const marked = { anthropic: { cacheControl: { type: 'ephemeral' } } }

		expect(system.map((message) => message.content)).toEqual([
			'Rules for everyone.',
			'This tenant.',
			'This workspace.',
			'This thread.'
		])
		expect(system[0]?.providerOptions?.anthropic).toBeUndefined()
		expect(system[1]?.providerOptions).toMatchObject(marked)
		expect(system[2]?.providerOptions).toMatchObject(marked)
		expect(system[3]?.providerOptions?.anthropic).toBeUndefined()
	})

	test('should run a step on the model a processor swaps in, with the conversation cache markers', async () => {
		// Given a per-turn processor that replaces the step's model
		const candidate = createScriptedModel([textReply('From the candidate.')])
		const harness = createHarness({
			replies: [textReply('From the plan.')],
			plan: {
				inputProcessors: [
					{
						id: 'candidate-model',
						processInputStep: async () => ({ model: asStepModel(candidate) })
					}
				]
			}
		})

		// When the user asks
		const { message } = await readTurn(
			await harness.run({ messages: [userMessage('Mad?')] })
		)

		// Then the candidate answered, and its prompt carries the conversation's marker
		expect(JSON.stringify(message)).toContain('From the candidate.')
		expect(harness.model.doStreamCalls).toHaveLength(0)
		expect(
			candidate.doStreamCalls[0]?.prompt.at(-1)?.providerOptions
		).toMatchObject({ anthropic: { cacheControl: { type: 'ephemeral' } } })
	})

	test('should stream, store and report the same text when an output processor rewrites it', async () => {
		// Given a model that writes dashes across two deltas, and a per-turn processor that replaces them
		const [streamStart, textStart, , ...rest] = textReply('')
		const finished: string[] = []
		const harness = createHarness({
			replies: [
				[
					streamStart!,
					textStart!,
					{ type: 'text-delta', id: 'text-1', delta: 'Mad \u2014 1.250 kr. ' },
					{ type: 'text-delta', id: 'text-1', delta: 'Bolig \u2013 8.000 kr.' },
					...rest
				]
			],
			plan: {
				outputProcessors: [
					{
						id: 'plain-dashes',
						processOutputStream: async ({ part }) =>
							part.type === 'text-delta'
								? {
										...part,
										payload: {
											...part.payload,
											text: part.payload.text.replace(/[\u2013\u2014]/g, '-')
										}
									}
								: part
					}
				]
			},
			overrides: {
				sinks: { turnFinished: (event) => finished.push(event.answerText) }
			}
		})

		// When the user asks, on a server that keeps the turn resumable
		const resumable = createResumableStreams({})
		const turn = await harness.run({
			messages: [userMessage('Hvad bruger jeg?')]
		})

		if (turn.kind !== 'stream') throw new Error('The turn was refused.')

		const live = await resumable.start({
			threadKey: turn.threadKey.threadId,
			stream: turn.stream,
			abort: new AbortController()
		})
		const { message } = await readTurn({ ...turn, stream: live })
		const replayed = await readTurn({
			...turn,
			stream: (await resumable.reconnect(turn.threadKey.threadId))!
		})
		await resumable.close()

		// Then the client, a reconnecting client, the stored thread and the turn's own report hold the rewritten text
		const expected = 'Mad - 1.250 kr. Bolig - 8.000 kr.'
		const textOf = (parts: readonly { type: string; text?: string }[] = []) =>
			parts
				.flatMap((part) => (part.type === 'text' ? [part.text] : []))
				.join('')
		const { messages: stored } = await harness.memory.recall({
			threadId: harness.threadKey.threadId,
			resourceId: harness.threadKey.resourceId
		})

		expect(textOf(message?.parts)).toBe(expected)
		expect(textOf(replayed.message?.parts)).toBe(expected)
		expect(
			textOf(stored.find(({ role }) => role === 'assistant')?.content.parts)
		).toBe(expected)
		expect(finished).toEqual([expected])
	})

	test('should stop a turn over its tool-call budget before calling the model', async () => {
		// Given a trailing assistant message with more tool calls than 1 step × 3 allows
		const harness = createHarness({ maxSteps: 1 })
		const calls = Array.from({ length: 4 }, (_, index) => ({
			type: `tool-${LOOKUP_TOOL}` as const,
			toolCallId: `call-${index}`,
			state: 'output-available' as const,
			input: { category: 'food' },
			output: { spent: 1 }
		}))
		const messages: UIMessage[] = [
			userMessage('Mad?'),
			{ id: 'a-1', role: 'assistant', parts: calls }
		]

		// When the client resubmits
		const { chunks } = await readTurn(await harness.run({ messages }))

		// Then the model is never called and the client learns why
		expect(harness.model.doStreamCalls).toHaveLength(0)
		expect(chunks.some((chunk) => chunk.type === 'data-tripwire')).toBe(true)
		expect(harness.finished[0]?.outcome).toBe('budget_stop')
	})

	test('should finish the answer first, then mark it complete and offer reply suggestions as transient parts', async () => {
		// Given a suggestions agent that offers two replies
		const harness = createHarness({
			suggestions: [
				textReply('{"suggestions":["Og i september?","Hvordan sparer jeg?"]}')
			],
			overrides: {
				replySuggestions: { agentId: 'chat-suggestions' }
			}
		})

		// When the user asks
		const { chunks } = await readTurn(
			await harness.run({ messages: [userMessage('Mad?')] })
		)

		// Then the answer's finish is not held: the answer is marked complete after it, once the lock is released, and the replies come last
		const types = chunks.map((chunk) => chunk.type)
		expect(types.indexOf('finish')).toBeGreaterThan(-1)
		expect(types.indexOf('finish')).toBeLessThan(
			types.indexOf(ANSWER_COMPLETE_PART)
		)
		expect(types.indexOf(ANSWER_COMPLETE_PART)).toBeLessThan(
			types.indexOf(REPLY_SUGGESTIONS_PART)
		)
		const suggestions = chunks.filter(
			(chunk) => chunk.type === REPLY_SUGGESTIONS_PART
		)
		expect(suggestions.at(-1)).toMatchObject({
			data: { suggestions: ['Og i september?', 'Hvordan sparer jeg?'] },
			transient: true
		})
		expect(chunks.at(-1)?.type).toBe(REPLY_SUGGESTIONS_PART)
	})

	test("should answer its own refusals under the app's codes", async () => {
		// Given an app that calls a thread of someone else `workspace_forbidden`
		const errors = defineChatErrors({
			codes: { workspace_forbidden: 403 },
			rename: { not_found: 'workspace_forbidden' }
		})
		const harness = createHarness({ overrides: { refusals: errors.refusals } })
		await harness.memory.createThread({
			threadId: harness.threadKey.threadId,
			resourceId: 'someone-else'
		})

		// When the turn finds the thread is not the caller's
		const result = await harness.run({ messages: [userMessage('Hej')] })

		// Then the client reads the app's code, and a code that was not renamed stays
		expect(result).toMatchObject({
			kind: 'refused',
			code: 'workspace_forbidden',
			status: 403
		})
		expect(
			await harness.run({
				messages: [{ id: 's', role: 'system', parts: [] }]
			})
		).toMatchObject({ kind: 'refused', code: 'invalid_request' })
	})

	describe('refusals', () => {
		test('should refuse a system message', async () => {
			const harness = createHarness()
			const result = await harness.run({
				messages: [
					{ id: 's', role: 'system', parts: [{ type: 'text', text: 'x' }] }
				]
			})

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'invalid_request',
				status: 400
			})
		})

		test('should refuse a user message over the maximum length as too long', async () => {
			const harness = createHarness()
			const result = await harness.run({
				messages: [userMessage('x'.repeat(32_001))]
			})

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'message_too_long',
				status: 413
			})
		})

		test('should refuse a caller without a scope', async () => {
			const harness = createHarness()
			const result = await harness.run(
				{ messages: [userMessage('Mad?')] },
				{ auth: 'stranger' }
			)

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'forbidden',
				status: 403
			})
		})

		test("should refuse the gate's own code with its status", async () => {
			const harness = createHarness({
				overrides: {
					gate: async () => ({ code: 'consent_missing', status: 451 })
				}
			})
			const result = await harness.run({ messages: [userMessage('Mad?')] })

			expect(
				result.kind === 'refused' && (await result.response.json())
			).toEqual({
				error: 'consent_missing'
			})
			expect(result).toMatchObject({ status: 451 })
		})

		test('should refuse a second turn while one holds the thread', async () => {
			const harness = createHarness()
			harness.held.add(harness.threadKey.threadId)

			const result = await harness.run({ messages: [userMessage('Mad?')] })

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'turn_in_progress',
				status: 409
			})
		})

		test('should give the lock back when the usage limit refuses', async () => {
			const harness = createHarness({
				overrides: { admit: async () => 'usage_limited' }
			})

			const result = await harness.run({ messages: [userMessage('Mad?')] })

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'usage_limited',
				status: 429
			})
			expect(harness.held.size).toBe(0)
		})

		test("should refuse a thread of another caller's resource with not_found", async () => {
			const harness = createHarness()
			await harness.memory.createThread({
				threadId: harness.threadKey.threadId,
				resourceId: 'someone-else'
			})

			const result = await harness.run({ messages: [userMessage('Mad?')] })

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'not_found',
				status: 404
			})
		})

		test('should refuse an in-flight first turn owned by another resource with not_found, not turn_in_progress', async () => {
			// 1. Detected via `resumable.resourceOf` before lock contention
			const resumable = createResumableStreams({ drainTimeoutMs: 10 })
			const harnessWithResumable = createHarness({
				overrides: { resumable }
			})
			const threadId = harnessWithResumable.threadKey.threadId
			let closeOther!: () => void
			const otherStream = new ReadableStream({
				start(controller) {
					closeOther = () => controller.close()
				}
			})
			await resumable.start({
				threadKey: threadId,
				resourceId: 'someone-else',
				stream: otherStream,
				abort: new AbortController()
			})
			harnessWithResumable.held.add(threadId)

			expect(
				await harnessWithResumable.run({ messages: [userMessage('Mad?')] })
			).toMatchObject({
				kind: 'refused',
				code: 'not_found',
				status: 404
			})
			closeOther()
			await resumable.close()

			// 2. Detected via `createChatCoordinator().lock` even before `resumable.start()` and without `deps.resumable`
			const coordinator = createChatCoordinator()
			const harnessWithCoordinator = createHarness({
				overrides: { lock: coordinator.lock }
			})
			const releaseOther = await coordinator.lock({
				threadId: harnessWithCoordinator.threadKey.threadId,
				resourceId: 'someone-else'
			})
			expect(releaseOther).not.toBeNull()

			expect(
				await harnessWithCoordinator.run({ messages: [userMessage('Mad?')] })
			).toMatchObject({
				kind: 'refused',
				code: 'not_found',
				status: 404
			})
			await releaseOther?.()

			// 3. Same resource hitting its own busy first turn still gets `turn_in_progress` (409)
			const lock = createThreadLock()
			const harnessOwn = createHarness({ overrides: { lock } })
			const releaseOwn = await lock(harnessOwn.threadKey)

			expect(
				await harnessOwn.run({ messages: [userMessage('Mad?')] })
			).toMatchObject({
				kind: 'refused',
				code: 'turn_in_progress',
				status: 409
			})
			await releaseOwn?.()
			await coordinator.close()
		})

		test('should refuse client-supplied file, image, data URL and tool-output media parts by default', async () => {
			const disallowedMessages: UIMessage[] = [
				{
					id: 'u-http',
					role: 'user',
					parts: [
						{
							type: 'file',
							mediaType: 'text/plain',
							url: 'http://169.254.169.254/latest/meta-data/'
						}
					]
				},
				{
					id: 'u-https',
					role: 'user',
					parts: [
						{
							type: 'file',
							mediaType: 'image/png',
							url: 'https://internal.local/secret.png'
						}
					]
				},
				{
					id: 'u-data',
					role: 'user',
					parts: [
						{
							type: 'file',
							mediaType: 'text/plain',
							url: `data:text/plain;base64,${'A'.repeat(1000)}`
						}
					]
				},
				{
					id: 'u-attachment-unlisted',
					role: 'user',
					parts: [
						{
							type: 'file',
							mediaType: 'application/pdf',
							url: 'attachment:doc-1'
						}
					]
				},
				{
					id: 'u-image',
					role: 'user',
					parts: [
						{
							type: 'image',
							image: 'http://127.0.0.1:8080/admin'
						} as unknown as UIMessage['parts'][number]
					]
				},
				{
					id: 'u-file-url',
					role: 'user',
					parts: [
						{
							type: 'file-url',
							url: 'http://127.0.0.1:8080/admin'
						} as unknown as UIMessage['parts'][number]
					]
				},
				{
					id: 'u-reasoning-file',
					role: 'user',
					parts: [
						{
							type: 'reasoning-file',
							mediaType: 'image/png',
							url: 'http://127.0.0.1:8080/admin'
						} as unknown as UIMessage['parts'][number]
					]
				},
				{
					id: 'a-file',
					role: 'assistant',
					parts: [
						{
							type: 'file',
							mediaType: 'text/plain',
							url: 'http://169.254.169.254/'
						}
					]
				},
				{
					id: 'a-tool-content-file-url',
					role: 'assistant',
					parts: [
						{
							type: 'tool-lookup',
							toolCallId: 'c1',
							state: 'output-available',
							input: {},
							output: {
								type: 'content',
								value: [
									{
										type: 'file-url',
										url: 'http://169.254.169.254/latest/meta-data/'
									}
								]
							}
						} as unknown as UIMessage['parts'][number]
					]
				},
				{
					id: 'a-tool-content-image-url',
					role: 'assistant',
					parts: [
						{
							type: 'dynamic-tool',
							toolName: 'lookup',
							toolCallId: 'c2',
							state: 'output-available',
							input: {},
							output: {
								value: {
									type: 'content',
									value: [
										{
											type: 'image-url',
											url: 'http://127.0.0.1:9000/secret.png'
										}
									]
								}
							}
						} as unknown as UIMessage['parts'][number]
					]
				},
				{
					id: 'a-tool-mcp-image',
					role: 'assistant',
					parts: [
						{
							type: 'tool-lookup',
							toolCallId: 'c3',
							state: 'output-available',
							input: {},
							output: {
								content: [
									{
										type: 'image',
										data: 'AAAA',
										mimeType: 'image/png'
									}
								]
							}
						} as unknown as UIMessage['parts'][number]
					]
				},
				{
					id: 'u-legacy-attachments',
					role: 'user',
					parts: [{ type: 'text', text: 'Hi' }],
					experimental_attachments: [
						{
							url: 'http://169.254.169.254/',
							contentType: 'text/plain'
						}
					]
				} as unknown as UIMessage
			]

			for (const message of disallowedMessages) {
				let prepared = 0
				const harness = createHarness()
				const basePrepare = harness.deps.prepare
				harness.deps.prepare = (input) => {
					prepared += 1
					return basePrepare(input)
				}

				const result = await harness.run({ messages: [message] })
				expect(result).toMatchObject({
					kind: 'refused',
					code: 'invalid_request',
					status: 400
				})
				expect(prepared).toBe(0)
			}
		})

		test('should allow explicitly allowlisted user file URL prefixes for prepare() to resolve and still reject non-user or forged fields', async () => {
			const seenInPrepare: (readonly UIMessage[])[] = []
			const harness = createHarness({
				replies: [textReply('Read it.')],
				overrides: {
					allowedFileUrlPrefixes: ['', 'attachment:']
				}
			})
			const basePrepare = harness.deps.prepare
			harness.deps.prepare = async (input) => {
				seenInPrepare.push(input.messages)
				const prepared = await basePrepare(input)
				// Simulate server-owned resolution of `attachment:` parts into text parts
				return {
					...prepared,
					messages: input.messages.map((message) => ({
						...message,
						parts: message.parts.map((part) =>
							part.type === 'file'
								? { type: 'text' as const, text: `[Resolved ${part.url}]` }
								: part
						)
					}))
				}
			}

			// Allowed user attachment passes to prepare() and resolves cleanly
			const ok = await harness.run({
				messages: [
					{
						id: 'u-ok',
						role: 'user',
						parts: [
							{ type: 'text', text: 'Summarize this' },
							{
								type: 'file',
								mediaType: 'application/pdf',
								filename: 'plan.pdf',
								url: 'attachment:doc-1'
							}
						]
					}
				]
			})
			expect(ok.kind).toBe('stream')
			await readTurn(ok)
			expect(seenInPrepare[0]?.[0]?.parts).toContainEqual(
				expect.objectContaining({ type: 'file', url: 'attachment:doc-1' })
			)
			expect(JSON.stringify(harness.model.doStreamCalls[0]?.prompt)).toContain(
				'[Resolved attachment:doc-1]'
			)

			// Empty prefix in allowlist does NOT allow arbitrary URLs
			expect(
				await harness.run({
					messages: [
						{
							id: 'u-http',
							role: 'user',
							parts: [
								{
									type: 'file',
									mediaType: 'text/plain',
									url: 'http://169.254.169.254/'
								}
							]
						}
					]
				})
			).toMatchObject({ kind: 'refused', code: 'invalid_request', status: 400 })

			// Assistant message with attachment: prefix is still refused
			expect(
				await harness.run({
					messages: [
						userMessage('Hi'),
						{
							id: 'a-attach',
							role: 'assistant',
							parts: [
								{
									type: 'file',
									mediaType: 'application/pdf',
									url: 'attachment:doc-1'
								}
							]
						}
					]
				})
			).toMatchObject({ kind: 'refused', code: 'invalid_request', status: 400 })

			// User file part smuggling raw `data` alongside an allowlisted `url` is refused
			expect(
				await harness.run({
					messages: [
						{
							id: 'u-smuggle',
							role: 'user',
							parts: [
								{
									type: 'file',
									mediaType: 'text/plain',
									url: 'attachment:doc-1',
									data: 'http://169.254.169.254/'
								} as unknown as UIMessage['parts'][number]
							]
						}
					]
				})
			).toMatchObject({ kind: 'refused', code: 'invalid_request', status: 400 })

			// Plain JSON tool outputs that happen to contain `{ type: 'file', path: ... }` or text content blocks remain allowed
			const jsonToolHarness = createHarness({
				replies: [textReply('All good.')]
			})
			const allowedToolOutput = await jsonToolHarness.run({
				messages: [
					userMessage('List files'),
					{
						id: 'a-ok-tool',
						role: 'assistant',
						parts: [
							{
								type: 'tool-listFiles',
								toolCallId: 'c-ok',
								state: 'output-available',
								input: {},
								output: { type: 'file', path: 'notes.md' }
							} as unknown as UIMessage['parts'][number]
						]
					}
				]
			})
			expect(allowedToolOutput.kind).toBe('stream')
			await readTurn(allowedToolOutput)
		})

		test('should answer temporarily_unavailable and release the lock when preparation fails', async () => {
			const harness = createHarness({
				overrides: {
					prepare: async () => {
						throw new Error('database down')
					}
				}
			})

			const result = await harness.run({ messages: [userMessage('Mad?')] })

			expect(result).toMatchObject({
				kind: 'refused',
				code: 'temporarily_unavailable',
				status: 503
			})
			expect(harness.held.size).toBe(0)
		})
	})

	describe('approvals', () => {
		test('should resume an approved tool call that waits in the thread', async () => {
			// Given a turn that left a deletion waiting for approval
			const harness = createHarness({
				replies: [
					toolCallReply(DELETE_TOOL, { budgetId: 'b-1' }),
					textReply('Slettet.')
				]
			})
			const question = userMessage('Slet mit budget')
			const first = await readTurn(await harness.run({ messages: [question] }))
			const request = first.chunks.find(
				(chunk) => chunk.type === 'tool-approval-request'
			)
			expect(request).toBeDefined()

			// When the user approves it
			const answered = approve(first.message)
			const second = await readTurn(
				await harness.run({ messages: [question, answered] })
			)

			// Then the tool runs and the answer follows
			expect(
				second.chunks.some(
					(chunk) =>
						chunk.type === 'tool-output-available' &&
						JSON.stringify(chunk.output).includes('deleted')
				)
			).toBe(true)
		})

		test('should refuse an approval that does not wait in the thread', async () => {
			const harness = createHarness()
			const stale: UIMessage = {
				id: 'a-1',
				role: 'assistant',
				parts: [
					{
						type: `tool-${DELETE_TOOL}`,
						toolCallId: 'call-1',
						state: 'approval-responded',
						input: { budgetId: 'b-1' },
						approval: { id: 'run-gone::call-1', approved: true }
					}
				]
			}

			const result = await harness.run({
				messages: [userMessage('Slet'), stale]
			})

			expect(result).toMatchObject({ kind: 'refused', code: 'change_expired' })
			expect(harness.held.size).toBe(0)
		})

		test('should leave an old answer in the history out of a new message', async () => {
			// Given a client that sends the whole history, with an approval
			// answered in an earlier turn
			const harness = createHarness({ replies: [textReply('Hej!')] })
			const old: UIMessage = {
				id: 'a-1',
				role: 'assistant',
				parts: [
					{
						type: `tool-${DELETE_TOOL}`,
						toolCallId: 'call-1',
						state: 'approval-responded',
						input: { budgetId: 'b-1' },
						approval: { id: 'run-gone::call-1', approved: true }
					}
				]
			}

			// When the user writes again
			const result = await harness.run({
				messages: [userMessage('Slet'), old, userMessage('Hej')]
			})

			// Then the new message runs
			expect(result.kind).toBe('stream')
			await readTurn(result)
		})

		test('should hand Mastra only the answers that wait in the thread', () => {
			const pending: PendingChange[] = [
				{
					kind: 'approval',
					runId: 'run-1',
					toolCallId: 'call-2',
					toolName: DELETE_TOOL,
					approvalId: 'run-1::call-2'
				}
			]
			const answered = (toolCallId: string, runId = 'run-1') => ({
				type: `tool-${DELETE_TOOL}` as const,
				toolCallId,
				state: 'approval-responded' as const,
				input: {},
				approval: { id: `${runId}::${toolCallId}`, approved: true }
			})
			const message: UIMessage = {
				id: 'a-1',
				role: 'assistant',
				parts: [
					{ type: 'step-start' },
					answered('call-1'),
					answered('call-2'),
					answered('call-9', 'run-other')
				]
			}

			expect(
				classifyTurnChanges({ messages: [message], resume: undefined }, pending)
			).toEqual({ kind: 'approvalAnswers' })
			expect(withoutStaleAnswers([message], pending)[0]?.parts).toEqual([
				{ type: 'step-start' },
				answered('call-2')
			])
		})

		test('should decline a waiting approval when the user writes a new message', async () => {
			// Given a deletion waiting for approval
			const harness = createHarness({
				replies: [
					toolCallReply(DELETE_TOOL, { budgetId: 'b-1' }),
					textReply('Ok.')
				]
			})
			const first = await readTurn(
				await harness.run({ messages: [userMessage('Slet mit budget')] })
			)
			expect(first.message).toBeDefined()
			const agent = harness.mastra.getAgentById('chat')
			expect(
				(await agent.listSuspendedRuns(harness.threadKey)).runs
			).toHaveLength(1)

			// When the user writes something else instead
			await readTurn(
				await harness.run({
					messages: [
						userMessage('Slet mit budget'),
						first.message!,
						userMessage('Glem det')
					]
				})
			)

			// Then nothing waits any more
			expect(
				(await agent.listSuspendedRuns(harness.threadKey)).runs
			).toHaveLength(0)
		})
	})

	test.each([
		['the user stops it', undefined, 'stopped'],
		['the server ends it at shutdown', 'shutdown', 'interrupted']
	] as const)(
		'should close the turn and give the lock back when %s',
		async (_name, reason, outcome) => {
			// Given a slow model
			const harness = createHarness({
				replies: [
					async () => {
						await new Promise((resolve) => setTimeout(resolve, 50))
						return {
							stream: new ReadableStream({
								start: (controller) => controller.close()
							})
						}
					}
				]
			})
			const abort = new AbortController()

			// When the turn's signal aborts with the reason
			const result = await harness.run(
				{ messages: [userMessage('Mad?')] },
				{ signal: abort.signal }
			)
			abort.abort(reason)
			await readTurn(result)

			// Then only the user's own stop counts as stopped
			expect(harness.finished[0]?.outcome).toBe(outcome)
			expect(harness.held.size).toBe(0)
		}
	)

	test('should put the usage the run reported on the finished turn', async () => {
		// Given a turn that also records its usage event
		const usage: unknown[] = []
		const harness = createHarness({
			replies: [textReply('Hej!')],
			overrides: {
				sinks: {
					usage: (event) => usage.push(event),
					turnFinished: (event) => harness.finished.push(event)
				}
			}
		})

		// When the turn answers
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))

		// Then the finished event carries the same totals, typed, plus normalized token counts
		expect(usage).toHaveLength(1)
		expect(harness.finished[0]?.usage).toEqual({
			totalUsage: (usage[0] as { totalUsage: unknown }).totalUsage,
			steps: (usage[0] as { steps: unknown }).steps,
			tokens: expect.objectContaining({
				inputTokens: expect.any(Number),
				outputTokens: expect.any(Number)
			})
		} as never)
		expect(harness.finished[0]?.usage?.totalUsage?.inputTokens).toBeNumber()
		expect(harness.finished[0]?.usage?.tokens?.inputTokens).toBeNumber()
	})

	test("should hand prepare the cleaned messages and stream the user's message right after the start", async () => {
		// Given a turn that records what prepare receives
		const harness = createHarness()
		const prepare = harness.deps.prepare
		const prepared: (readonly UIMessage[])[] = []
		harness.deps.prepare = (input) => {
			prepared.push(input.messages)
			return prepare(input)
		}
		const question: UIMessage = {
			id: 'question-1',
			role: 'user',
			parts: [
				{ type: 'text', text: 'Mad?' },
				{ type: 'data-om-status', data: {} } as UIMessage['parts'][number]
			]
		}

		// When the user asks, with observational memory's part sent back
		const { chunks } = await readTurn(
			await harness.run({ messages: [question] })
		)

		// Then prepare got the message without it, and the client got the question after the start
		expect(prepared[0]?.[0]?.parts).toEqual([
			expect.objectContaining({ type: 'text', text: 'Mad?' })
		])
		expect(chunks[0]?.type).toBe('start')
		expect(chunks[1]).toMatchObject({
			type: USER_MESSAGE_PART,
			data: {
				message: {
					id: 'question-1',
					role: 'user',
					parts: [expect.objectContaining({ type: 'text', text: 'Mad?' })]
				}
			},
			transient: true
		})
	})

	test('should replace the stored answer when the client asks for it written again', async () => {
		// Given a thread with one answer
		const harness = createHarness({
			replies: [textReply('Første svar.'), textReply('Andet svar.')]
		})
		const question = userMessage('Mad?')
		await readTurn(await harness.run({ messages: [question] }))

		// When the client regenerates it, sending only the question
		await readTurn(
			await harness.run({ messages: [question], trigger: 'regenerate-message' })
		)

		// Then the model never read the first answer, and the thread keeps only the second
		expect(
			JSON.stringify(harness.model.doStreamCalls[1]?.prompt)
		).not.toContain('Første svar.')
		const { messages } = await harness.memory.recall({
			...harness.threadKey,
			perPage: false
		})
		const texts = messages.map((message) =>
			message.content.parts.flatMap((part) =>
				part.type === 'text' ? [part.text] : []
			)
		)
		expect(texts).toEqual([['Mad?'], ['Andet svar.']])
	})

	test('should keep a later question and its answer when an earlier answer is written again', async () => {
		// Given a thread that went on after the first answer, from another client
		const harness = createHarness({
			replies: [
				textReply('Første svar.'),
				textReply('Svar om transport.'),
				textReply('Nyt første svar.')
			]
		})
		const first = userMessage('Mad?')
		const second = userMessage('Transport?')
		await readTurn(await harness.run({ messages: [first] }))
		await readTurn(await harness.run({ messages: [second] }))

		// When a client that missed the second regenerates the first
		await readTurn(
			await harness.run({ messages: [first], trigger: 'regenerate-message' })
		)

		// Then only the first answer is replaced; the later question and its answer stay
		const { messages } = await harness.memory.recall({
			...harness.threadKey,
			perPage: false
		})
		const texts = messages.map((message) =>
			message.content.parts.flatMap((part) =>
				part.type === 'text' ? [part.text] : []
			)
		)
		expect(texts).toEqual([
			['Mad?'],
			['Transport?'],
			['Svar om transport.'],
			['Nyt første svar.']
		])
	})
})

/** The assistant message with its approval request answered yes. */
function approve(message: UIMessage | undefined): UIMessage {
	if (!message) throw new Error('No assistant message to approve.')

	return {
		...message,
		parts: message.parts.map((part) =>
			'approval' in part && part.state === 'approval-requested'
				? ({
						...part,
						state: 'approval-responded',
						approval: { ...part.approval, approved: true }
					} as unknown as typeof part)
				: part
		)
	}
}

describe('runChatTurn with a client action that failed', () => {
	test('should hand the model the client action error as its result', async () => {
		// Given a client action that failed in the app
		const harness = createHarness({
			replies: [textReply('Find den under Budget.')]
		})
		const failed = {
			id: 'a-1',
			role: 'assistant',
			parts: [
				{ type: 'step-start' },
				{
					type: 'tool-openScreen',
					toolCallId: 'call-1',
					state: 'output-error',
					input: { destination: 'budget' },
					errorText: 'The app could not open this place.'
				}
			]
		} as unknown as UIMessage

		// When the client sends the result back
		const result = await harness.run({
			messages: [userMessage('Åbn mit budget'), failed]
		})
		await readTurn(result)

		// Then the model reads the error as the call's result
		const prompt = harness.model.doStreamCalls[0]?.prompt ?? []
		expect(prompt.find((message) => message.role === 'tool')).toMatchObject({
			content: [
				{
					type: 'tool-result',
					toolCallId: 'call-1',
					output: {
						type: 'error-text',
						value: 'The app could not open this place.'
					}
				}
			]
		})
	})
})

describe('runChatTurn logging', () => {
	test('should add the app attributes and the resolved scope to every error it logs', async () => {
		// Given an app that tags its turn logs with the user and organization
		const logged: Record<string, unknown>[] = []
		const harness = createHarness({
			replies: [failingReply(new Error('the provider failed'))],
			overrides: {
				logger: { error: (_message, attributes) => logged.push(attributes) },
				logAttributes: (request, scope) => ({
					userId: request.auth,
					organizationId: scope?.organizationId
				})
			}
		})

		// When the model fails during the turn
		await readTurn(await harness.run({ messages: [userMessage('Mad?')] }))

		// Then the error carries both
		expect(logged.length).toBeGreaterThan(0)
		expect(logged[0]).toMatchObject({
			userId: 'user-1',
			organizationId: 'org-1',
			stage: 'model'
		})
	})
})

describe('runChatTurn with a port that fails', () => {
	const fail = () => {
		throw new Error('the sink failed')
	}
	const reject = async () => {
		throw new Error('the sink rejected')
	}
	const askWithTool = (
		overrides: NonNullable<Parameters<typeof createHarness>[0]>['overrides']
	) =>
		createHarness({
			replies: [
				toolCallReply(LOOKUP_TOOL, { category: 'mad' }),
				textReply('Du har brugt 1.250 kr.')
			],
			...(overrides && { overrides })
		})

	test.each([
		['sinks.toolSettled', { sinks: { toolSettled: fail } }],
		['onFirstText', { onFirstText: fail }],
		['sinks.usage', { sinks: { usage: fail } }],
		['sinks.turnFinished', { sinks: { turnFinished: fail } }],
		['sinks.scoreTurn', { sinks: { scoreTurn: fail } }],
		['an async sinks.turnFinished', { sinks: { turnFinished: reject } }],
		['deriveTitle', { deriveTitle: fail }]
	] as const)(
		'should finish the answer, release the lock and log the error when %s throws',
		async (_name, overrides) => {
			// Given a turn whose reporting fails
			const harness = askWithTool(overrides)

			// When the user asks something that takes a tool call
			const { message, chunks } = await readTurn(
				await harness.run({ messages: [userMessage('Hvad har jeg brugt?')] })
			)

			// Then the whole answer still arrives, without an error part
			expect(message?.parts).toContainEqual(
				expect.objectContaining({
					type: 'text',
					text: 'Du har brugt 1.250 kr.'
				})
			)
			expect(chunks.map((chunk) => chunk.type)).not.toContain('error')
			expect(chunks.at(-1)?.type).toBe('finish')
			// And the thread is free for the next turn
			expect(harness.releases).toEqual([harness.threadKey.threadId])
			// And the failure is in the log rather than lost
			expect(harness.errors.map(String)).toContainEqual(
				expect.stringMatching(/the sink (failed|rejected)/)
			)
		}
	)

	test('should still title the thread when sinks.turnFinished throws', async () => {
		// Given a turn whose finished-turn sink fails
		const harness = askWithTool({ sinks: { turnFinished: fail } })

		// When the first turn of the thread ends
		await readTurn(
			await harness.run({ messages: [userMessage('Hvad har jeg brugt?')] })
		)

		// Then the thread has its title
		const thread = await harness.memory.getThreadById({
			threadId: harness.threadKey.threadId
		})
		expect(thread?.title).toBe('Hvad har jeg brugt?')
	})
})

describe('runChatTurn timings', () => {
	test('should report how long each stage took before the stream started', async () => {
		// Given a turn whose gate and preparation each take a known time on a clock the test drives
		let clock = 1_000
		const wait = (ms: number) => async () => {
			clock += ms
		}
		const harness = createHarness({ replies: [textReply('Hej!')] })
		const { prepare } = harness.deps
		Object.assign(harness.deps, {
			now: () => clock,
			gate: async () => {
				await wait(7)()

				return undefined
			},
			prepare: async (input: Parameters<typeof prepare>[0]) => {
				await wait(40)()

				return prepare(input)
			}
		})

		// When the turn runs to its end
		await readTurn(await harness.run({ messages: [userMessage('Hej')] }))

		// Then the finished turn says where the time before the stream went
		const [finished] = harness.finished
		expect(finished?.stageMs).toMatchObject({ gate: 7, preparation: 40 })
		expect(Object.keys(finished?.stageMs ?? {})).toEqual(
			expect.arrayContaining(['scope', 'thread', 'thread_lock', 'model'])
		)
		expect(finished?.streamStartedMs).toBe(47)
	})

	test('should abort early between pre-TTFT stages without running admit, prepare or model', async () => {
		const controller = new AbortController()
		let admitted = 0
		let prepared = 0
		const harness = createHarness({
			replies: [textReply('Never reached')],
			overrides: {
				gate: async () => {
					controller.abort()
					return undefined
				},
				admit: async () => {
					admitted += 1
					return undefined
				}
			}
		})
		const basePrepare = harness.deps.prepare
		harness.deps.prepare = async (input) => {
			prepared += 1
			return basePrepare(input)
		}

		await expect(
			harness.run(
				{ messages: [userMessage('Hej')] },
				{ signal: controller.signal }
			)
		).rejects.toThrow()
		expect(admitted).toBe(0)
		expect(prepared).toBe(0)
		expect(harness.held.size).toBe(0)
		expect(harness.errors).toEqual([])
	})

	test('should execute multiple read tools concurrently even when an approval tool is registered', async () => {
		const { createTool } = await import('@mastra/core/tools')
		const { z } = await import('zod')
		let inFlight = 0
		let peak = 0
		const slowRead = (id: string) =>
			createTool({
				id,
				description: `Reads ${id}.`,
				inputSchema: z.object({}),
				execute: async () => {
					inFlight += 1
					peak = Math.max(peak, inFlight)
					await new Promise((resolve) => setTimeout(resolve, 25))
					inFlight -= 1
					return { id }
				}
			})
		const approvalWrite = createTool({
			id: 'dangerous_write',
			description: 'Needs approval.',
			inputSchema: z.object({}),
			requireApproval: true,
			execute: async () => ({ done: true })
		})

		const harness = createHarness({
			replies: [
				[
					{ type: 'stream-start', warnings: [] },
					{
						type: 'tool-call',
						toolCallId: 'c1',
						toolName: 'read_a',
						input: '{}'
					},
					{
						type: 'tool-call',
						toolCallId: 'c2',
						toolName: 'read_b',
						input: '{}'
					},
					{
						type: 'finish',
						finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
						usage: {
							inputTokens: {
								total: 10,
								noCache: 10,
								cacheRead: 0,
								cacheWrite: 0
							},
							outputTokens: { total: 5, text: 5, reasoning: 0 }
						}
					}
				],
				textReply('Both read.')
			],
			plan: {
				tools: {
					read_a: slowRead('read_a'),
					read_b: slowRead('read_b'),
					dangerous_write: approvalWrite
				}
			}
		})

		await readTurn(await harness.run({ messages: [userMessage('Read both')] }))
		expect(peak).toBe(2)
	})
})
