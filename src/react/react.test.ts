import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, mock, test } from 'bun:test'
import {
	createUIMessageStreamResponse,
	type FileUIPart,
	isToolUIPart,
	type UIMessageChunk
} from 'ai'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { z } from 'zod'

import {
	createCardRegistry,
	createChatSession,
	createScreenContextStack,
	type ChatTurnState,
	type RestoredDraft,
	type ToolPart
} from '../client/index.js'
import type { ToolPartsProps } from './index.js'

// happy-dom brings its own streams; the AI SDK pipes Bun's.
const native = {
	ReadableStream,
	WritableStream,
	TransformStream,
	TextDecoderStream,
	TextEncoderStream,
	Response,
	Request,
	Headers
}

GlobalRegistrator.register()
Object.assign(globalThis, native)

const { act, renderHook } = await import('@testing-library/react')
const {
	ToolParts,
	useChatComposer,
	useAttachmentDraft,
	useChatSession,
	useScreenContext,
	useWordReveal
} = await import('./index.js')

afterAll(() => GlobalRegistrator.unregister())

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('useChatSession', () => {
	test('renders the turn and the messages as the answer streams in', async () => {
		const session = createChatSession({
			threadId: 'thread-1',
			transport: {
				api: 'https://api.test/chat',
				fetch: async () =>
					createUIMessageStreamResponse({
						stream: new ReadableStream({
							start(controller) {
								controller.enqueue({ type: 'start', messageId: 'a1' })
								controller.enqueue({ type: 'text-start', id: 't' })
								controller.enqueue({
									type: 'text-delta',
									id: 't',
									delta: 'Hej!'
								})
								controller.enqueue({ type: 'text-end', id: 't' })
								controller.enqueue({ type: 'finish' })
								controller.close()
							}
						})
					})
			}
		})
		const { result } = renderHook(() =>
			useChatSession(session, { throttleMs: 10 })
		)
		const send = result.current.send

		expect(result.current.turn.kind).toBe('idle')

		await act(async () => {
			result.current.send('Hej')
			await new Promise((resolve) => setTimeout(resolve, 30))
		})

		expect(result.current.turn.kind).toBe('idle')
		expect(result.current.messages.map((message) => message.role)).toEqual([
			'user',
			'assistant'
		])
		expect(result.current.send).toBe(send)
	})

	test('gives a tool part a new object when its result arrives, so its card draws again', async () => {
		let controller!: ReadableStreamDefaultController<UIMessageChunk>
		const session = createChatSession({
			threadId: 'thread-1',
			transport: {
				api: 'https://api.test/chat',
				fetch: async () =>
					createUIMessageStreamResponse({
						stream: new ReadableStream({
							start(streamController) {
								controller = streamController
								controller.enqueue({ type: 'start', messageId: 'a1' })
								controller.enqueue({
									type: 'tool-input-available',
									toolCallId: 'c1',
									toolName: 'listTasks',
									input: {}
								})
							}
						})
					})
			}
		})
		const { result } = renderHook(() => useChatSession(session))
		const toolPart = () =>
			result.current.messages.at(-1)?.parts.find(isToolUIPart)

		await act(async () => {
			result.current.send('Which tasks are open?')
			await wait(60)
		})

		const running = toolPart()

		expect(running?.state).toBe('input-available')

		await act(async () => {
			controller.enqueue({
				type: 'tool-output-available',
				toolCallId: 'c1',
				output: { count: 2 }
			})
			await wait(60)
		})

		expect(toolPart()?.state).toBe('output-available')
		expect(toolPart()).not.toBe(running)

		controller.close()
	})

	test('renders cleanly under React SSR without throwing for missing getServerSnapshot', () => {
		const session = createChatSession({
			threadId: 'thread-ssr',
			transport: { api: 'https://api.test/chat' }
		})
		function View() {
			const state = useChatSession(session)
			return createElement('span', null, state.turn.kind)
		}
		expect(renderToStaticMarkup(createElement(View))).toBe('<span>idle</span>')
	})

	test('reads the turn view of a stored approval, and answers it', async () => {
		const bodies: string[] = []
		const session = createChatSession({
			threadId: 'thread-approval',
			transport: {
				api: 'https://api.test/chat',
				fetch: async (_input, init) => {
					bodies.push(String(init?.body))
					return createUIMessageStreamResponse({
						stream: new ReadableStream({
							start(controller) {
								controller.enqueue({ type: 'finish' })
								controller.close()
							}
						})
					})
				}
			}
		})
		session.showStored({
			messages: [
				{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Omdøb' }] },
				{
					id: 'a1',
					role: 'assistant',
					parts: [
						{
							type: 'dynamic-tool',
							toolName: 'renameGoal',
							toolCallId: 'c1',
							state: 'input-available',
							input: { name: 'Bil' }
						}
					]
				}
			],
			pendingChanges: [
				{
					kind: 'approval',
					runId: 'r1',
					toolCallId: 'c1',
					toolName: 'renameGoal',
					approvalId: 'r1::c1'
				}
			]
		})
		const { result, rerender } = renderHook(() =>
			useChatSession(session, { throttleMs: 0, turnView: { loading: false } })
		)
		const { view, respondToApproval } = result.current

		expect(view).toMatchObject({
			waiting: true,
			listStatus: 'ready',
			latestAssistantId: 'a1',
			pendingApproval: { approvalId: 'r1::c1', input: { name: 'Bil' } }
		})

		rerender()

		expect(result.current.view).toBe(view)
		expect(result.current.respondToApproval).toBe(respondToApproval)

		expect(respondToApproval('r1::other', true)).toBe(false)

		await act(async () => {
			expect(respondToApproval('r1::c1', true)).toBe(true)
			await new Promise((resolve) => setTimeout(resolve, 20))
		})

		// Answered: a second press of the same dialog sends nothing.
		expect(respondToApproval('r1::c1', true)).toBe(false)
		expect(bodies).toHaveLength(1)
		expect(bodies[0]).toContain('"approved":true')
	})
})

describe('useChatComposer', () => {
	const file: FileUIPart = {
		type: 'file',
		mediaType: 'image/png',
		url: 'asset:1'
	}
	const busy: ChatTurnState = {
		kind: 'streaming',
		userTurn: {
			queued: undefined,
			retried: false,
			followUps: 0,
			answering: [],
			resumedRunIds: [],
			resume: undefined,
			watching: false
		}
	}
	const props = (
		overrides: {
			turn?: ChatTurnState
			restoredDraft?: RestoredDraft
			files?: FileUIPart[]
			uploading?: boolean
		} = {}
	) => overrides

	test('puts a held message back once, only into an empty field', () => {
		const clearRestoredDraft = mock((_sequence: number) => {})
		const send = mock(() => true)
		const { result, rerender } = renderHook(
			({ restoredDraft }: ReturnType<typeof props>) =>
				useChatComposer({
					turn: { kind: 'idle' },
					restoredDraft,
					send,
					clearRestoredDraft
				}),
			{ initialProps: props({ restoredDraft: { text: 'Juni?', sequence: 1 } }) }
		)

		expect(result.current.text).toBe('Juni?')
		expect(clearRestoredDraft).toHaveBeenCalledWith(1)

		act(() => result.current.setText('Noget andet'))
		rerender(props({ restoredDraft: { text: 'Juli?', sequence: 2 } }))

		expect(result.current.text).toBe('Noget andet')
		expect(clearRestoredDraft).toHaveBeenCalledWith(2)
	})

	test('acknowledges a held message once under StrictMode', () => {
		const clearRestoredDraft = mock((_sequence: number) => {})
		const restoredDraft = { text: 'Juni?', sequence: 1 }
		const { result } = renderHook(
			() =>
				useChatComposer({
					turn: { kind: 'idle' },
					restoredDraft,
					send: () => true,
					clearRestoredDraft
				}),
			{ reactStrictMode: true }
		)

		expect(result.current.text).toBe('Juni?')
		expect(clearRestoredDraft).toHaveBeenCalledTimes(1)
		expect(clearRestoredDraft).toHaveBeenCalledWith(1)
	})

	test('sends the text set in the same handler', () => {
		const send = mock((_text: string) => true)
		const { result } = renderHook(() =>
			useChatComposer({
				turn: { kind: 'idle' },
				restoredDraft: undefined,
				send,
				clearRestoredDraft: () => {}
			})
		)
		let sent = false

		act(() => {
			result.current.setText('Hvad med juli?')
			sent = result.current.submit()
		})

		expect(sent).toBe(true)
		expect(send).toHaveBeenCalledWith('Hvad med juli?', undefined)
		expect(result.current.text).toBe('')
	})

	test('queues text while the turn runs, but never a message with files or during an upload', () => {
		const send = mock(
			(_text: string, _options?: { files?: readonly FileUIPart[] }) => true
		)
		const { result, rerender } = renderHook(
			({
				turn = { kind: 'idle' },
				files = [],
				uploading = false
			}: ReturnType<typeof props>) =>
				useChatComposer(
					{
						turn,
						restoredDraft: undefined,
						send,
						clearRestoredDraft: () => {}
					},
					{ files: () => files, uploading: () => uploading }
				),
			{ initialProps: props() }
		)

		expect(result.current.canSend).toBe(false)

		act(() => result.current.setText('Og så?'))
		rerender(props({ turn: busy }))

		expect(result.current.canSend).toBe(true)

		rerender(props({ turn: busy, files: [file] }))

		expect(result.current.canSend).toBe(false)
		expect(result.current.submit()).toBe(false)

		rerender(props({ files: [file], uploading: true }))

		expect(result.current.canSend).toBe(false)

		rerender(props({ files: [file] }))
		let sent = false
		act(() => {
			sent = result.current.submit()
		})

		expect(sent).toBe(true)
		expect(send).toHaveBeenCalledWith('Og så?', { files: [file] })
		expect(result.current.text).toBe('')
	})

	test('with queue false, holds the text in the field until the turn ends', () => {
		const send = mock((_text: string) => true)
		const { result, rerender } = renderHook(
			({ turn = { kind: 'idle' } }: ReturnType<typeof props>) =>
				useChatComposer(
					{
						turn,
						restoredDraft: undefined,
						send,
						clearRestoredDraft: () => {}
					},
					{ queue: false }
				),
			{ initialProps: props({ turn: busy }) }
		)

		act(() => result.current.setText('Og så?'))

		expect(result.current.canSend).toBe(false)
		expect(result.current.submit()).toBe(false)
		expect(send).not.toHaveBeenCalled()
		expect(result.current.text).toBe('Og så?')

		rerender(props())

		expect(result.current.canSend).toBe(true)
		let sent = false
		act(() => {
			sent = result.current.submit()
		})

		expect(sent).toBe(true)
		expect(send).toHaveBeenCalledWith('Og så?', undefined)
	})
})

describe('useScreenContext', () => {
	test('puts the screen on top on focus, reads its latest entry, and leaves on unmount', () => {
		const stack = createScreenContextStack<string>()
		let focus: (() => void) | undefined
		const useFocusEffect = (effect: () => void) => {
			focus = effect
		}
		const { rerender, unmount } = renderHook(
			({ value }) =>
				useScreenContext(stack, { read: () => value }, { useFocusEffect }),
			{ initialProps: { value: 'Budget' } }
		)

		expect(stack.read()).toBeUndefined()

		focus?.()
		rerender({ value: 'Budget, maj' })

		expect(stack.read()).toBe('Budget, maj')

		unmount()

		expect(stack.read()).toBeUndefined()
	})
})

describe('useWordReveal', () => {
	test('reveals whole words while streaming and everything once it ends', async () => {
		const { result, rerender } = renderHook(
			({ text, streaming }) => useWordReveal(text, streaming),
			{
				initialProps: { text: 'Dit budget er', streaming: true }
			}
		)

		expect(result.current).toBe('')

		await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

		expect(result.current).toBe('Dit')

		rerender({ text: 'Dit budget er fint', streaming: false })

		expect(result.current).toBe('Dit budget er fint')
	})
})

describe('ToolParts', () => {
	test('draws each card with its component and folds runs of steps', () => {
		const registry = createCardRegistry({
			schemas: { goals: z.object({ count: z.number() }) },
			toolCard: (toolName) => (toolName === 'listGoals' ? 'goals' : undefined)
		})
		const part = (toolName: string, toolCallId: string, output: unknown) =>
			({
				type: 'dynamic-tool',
				toolName,
				toolCallId,
				state: 'output-available',
				input: {},
				output
			}) as ToolPart
		const html = renderToStaticMarkup(
			createElement(ToolParts<{ goals: z.ZodObject<{ count: z.ZodNumber }> }>, {
				parts: [
					part('search', 's1', {}),
					part('lookup', 's2', {}),
					part('listGoals', 'g1', { count: 2 })
				],
				registry,
				cards: {
					goals: ({ card }) =>
						createElement(
							'b',
							null,
							card.state === 'done' ? card.data.count : '…'
						),
					generic: ({ card }) => createElement('i', null, card.toolName)
				},
				Steps: ({ children }) => createElement('ul', null, children)
			})
		)

		expect(html).toBe('<ul><i>search</i><i>lookup</i></ul><b>2</b>')
	})

	test('tells each run of steps whether it is working and how many failed', () => {
		const registry = createCardRegistry({
			schemas: {},
			toolCard: () => undefined
		})
		const part = (toolCallId: string, state: string) =>
			({
				type: 'dynamic-tool',
				toolName: 'search',
				toolCallId,
				state,
				input: {},
				...(state === 'output-error' ? { errorText: 'x' } : {})
			}) as ToolPart
		const render = (busy: boolean) =>
			renderToStaticMarkup(
				createElement(ToolParts<Record<never, never>>, {
					parts: [part('s1', 'output-error'), part('s2', 'input-available')],
					registry,
					busy,
					cards: { generic: () => null },
					Steps: ({ working, failed }) =>
						createElement('p', null, `${working}:${failed}`)
				})
			)

		expect(render(true)).toBe('<p>true:1</p>')
		expect(render(false)).toBe('<p>false:2</p>')
	})

	test('reads change marks and an older answer the way toolPartStatus does', () => {
		const registry = createCardRegistry({
			schemas: {},
			toolCard: () => undefined
		})
		const part = (toolCallId: string, state: string) =>
			({
				type: 'dynamic-tool',
				toolName: 'search',
				toolCallId,
				state,
				input: {}
			}) as ToolPart
		const render = (props: Partial<ToolPartsProps<Record<never, never>>>) =>
			renderToStaticMarkup(
				createElement(ToolParts<Record<never, never>>, {
					parts: [
						part('s1', 'approval-requested'),
						part('s2', 'input-available')
					],
					registry,
					cards: { generic: () => null },
					Steps: ({ working, failed }) =>
						createElement('p', null, `${working}:${failed}`),
					...props
				})
			)

		expect(render({ busy: true })).toBe('<p>true:0</p>')
		expect(
			render({ busy: true, changeMarks: new Map([['s1', 'expired']]) })
		).toBe('<p>true:1</p>')
		expect(
			render({ busy: true, messageId: 'a1', latestAssistantId: 'a2' })
		).toBe('<p>false:1</p>')
		expect(
			render({ busy: true, messageId: 'a2', latestAssistantId: 'a2' })
		).toBe('<p>true:0</p>')
	})

	test("takes an app's own fold that leaves out working and failed", () => {
		const part = {
			type: 'dynamic-tool',
			toolName: 'search',
			toolCallId: 's1',
			state: 'output-available',
			input: {},
			output: {}
		} as ToolPart
		const registry = {
			fold: (parts: readonly ToolPart[]) => [
				{
					kind: 'steps' as const,
					key: 's1',
					cards: parts.map((each) => ({
						kind: 'generic' as const,
						toolName: 'search',
						part: each
					}))
				}
			]
		}

		expect(
			renderToStaticMarkup(
				createElement(ToolParts<Record<never, never>>, {
					parts: [part],
					registry,
					cards: { generic: () => null },
					Steps: ({ working, failed }) =>
						createElement('p', null, `${working}:${failed}`)
				})
			)
		).toBe('<p>false:0</p>')
	})
})

describe('useAttachmentDraft', () => {
	test('keeps one draft, re-renders on changes and reads the latest options', async () => {
		let finish!: (part: {
			type: 'file'
			mediaType: string
			url: string
		}) => void
		const errors: string[] = []
		const { result, rerender } = renderHook(
			({ max }: { max: number }) =>
				useAttachmentDraft({
					maxCount: max,
					refuse: () => null,
					upload: () =>
						new Promise((resolve) => {
							finish = resolve
						}),
					onError: (message) => errors.push(message),
					tooMany: (count) => `at most ${count}`,
					uploadFailed: () => 'failed'
				}),
			{ initialProps: { max: 1 } }
		)
		const first = result.current

		act(() => result.current.add([{ name: 'a.md', size: 1 }]))
		expect(result.current.uploading()).toBe(true)

		await act(async () => {
			finish({ type: 'file', mediaType: 'text/markdown', url: 'attachment:a' })
		})
		expect(result.current.parts()).toHaveLength(1)
		expect(result.current.uploading()).toBe(false)

		act(() => result.current.add([{ name: 'b.md', size: 1 }]))
		expect(errors).toEqual(['at most 1'])

		rerender({ max: 2 })
		act(() => result.current.add([{ name: 'b.md', size: 1 }]))
		expect(result.current.entries()).toHaveLength(2)
		expect(result.current).toBe(first)
	})

	test('cancels a running upload on unmount, without an error', async () => {
		let fail!: (error: Error) => void
		let signal!: AbortSignal
		const errors: string[] = []
		const { result, unmount } = renderHook(() =>
			useAttachmentDraft({
				maxCount: 3,
				refuse: () => null,
				upload: (_file, _meta, uploadSignal) => {
					signal = uploadSignal
					return new Promise((_resolve, reject) => {
						fail = reject
					})
				},
				onError: (message) => errors.push(message),
				tooMany: () => 'too many',
				uploadFailed: () => 'failed'
			})
		)

		act(() => result.current.add([{ name: 'a.md', size: 1 }]))
		unmount()

		expect(signal.aborted).toBe(true)
		await act(async () => {
			fail(new Error('aborted'))
		})
		expect(errors).toEqual([])
	})
})
