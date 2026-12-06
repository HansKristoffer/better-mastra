import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, mock, test } from 'bun:test'
import type { FileUIPart } from 'ai'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
	createChatSession,
	createScreenContextStack,
	type ChatTurnState,
	type RestoredDraft
} from '../client/index.js'
import {
	chunkResponse,
	streamingTurn,
	textAnswer
} from '../client/clientFixtures.test.js'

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
	useChatComposer,
	useAttachmentDraft,
	useChatSession,
	useScreenContext,
	useWordReveal
} = await import('./index.js')

afterAll(() => GlobalRegistrator.unregister())

describe('useChatSession', () => {
	test('renders the turn and the messages as the answer streams in', async () => {
		const session = createChatSession({
			threadId: 'thread-1',
			transport: {
				api: 'https://api.test/chat',
				fetch: async () => chunkResponse(textAnswer('Hej!'))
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
					return chunkResponse([{ type: 'finish' }])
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
	const busy = streamingTurn
	const props = (
		overrides: {
			turn?: ChatTurnState
			restoredDraft?: RestoredDraft
			files?: FileUIPart[]
			uploading?: boolean
			queue?: boolean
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

	test('hands the turn, files, upload and queue setting to the send rule, and sends the files', () => {
		const send = mock(
			(_text: string, _options?: { files?: readonly FileUIPart[] }) => true
		)
		const { result, rerender } = renderHook(
			({
				turn = { kind: 'idle' },
				files = [],
				uploading = false,
				queue
			}: ReturnType<typeof props>) =>
				useChatComposer(
					{
						turn,
						restoredDraft: undefined,
						send,
						clearRestoredDraft: () => {}
					},
					{
						files: () => files,
						uploading: () => uploading,
						...(queue === undefined ? {} : { queue })
					}
				),
			{ initialProps: props() }
		)

		act(() => result.current.setText('Og så?'))
		rerender(props({ turn: busy }))

		expect(result.current.canSend).toBe(true)

		rerender(props({ turn: busy, queue: false }))

		expect(result.current.canSend).toBe(false)
		expect(result.current.submit()).toBe(false)
		expect(result.current.text).toBe('Og så?')

		rerender(props({ files: [file], uploading: true }))

		expect(result.current.canSend).toBe(false)

		rerender(props({ files: [file] }))
		let sent = false
		act(() => {
			sent = result.current.submit()
		})

		expect(sent).toBe(true)
		expect(send).toHaveBeenCalledTimes(1)
		expect(send).toHaveBeenCalledWith('Og så?', { files: [file] })
		expect(result.current.text).toBe('')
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
