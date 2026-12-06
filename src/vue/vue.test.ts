import { describe, expect, mock, test } from 'bun:test'
import {
	createUIMessageStreamResponse,
	type FileUIPart,
	isToolUIPart,
	type UIMessageChunk
} from 'ai'
import { computed, effectScope, nextTick, ref, shallowRef, watch } from 'vue'

import {
	createChatSession,
	createChatSessions,
	createScreenContextStack,
	type ChatTurnState,
	type RestoredDraft
} from '../client/index.js'
import {
	useChatComposer,
	useAttachmentDraft,
	useChatSession,
	useChatThread,
	useScreenContext
} from './index.js'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('useChatSession', () => {
	test('mirrors the turn and the messages into refs, and stops listening with its scope', async () => {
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
		const scope = effectScope()
		const chat = scope.run(() => useChatSession(session))!

		chat.send('Hej')

		expect(chat.turn.value.kind).toBe('requesting')

		await wait(20)

		expect(chat.turn.value.kind).toBe('idle')
		expect(chat.messages.value.map((message) => message.role)).toEqual([
			'user',
			'assistant'
		])

		scope.stop()
		session.chat.messages = []

		expect(chat.messages.value).toHaveLength(2)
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
		const scope = effectScope()
		const chat = scope.run(() => useChatSession(session))!
		const toolPart = () => chat.messages.value.at(-1)?.parts.find(isToolUIPart)

		chat.send('Which tasks are open?')
		await wait(60)

		const running = toolPart()

		expect(running?.state).toBe('input-available')

		controller.enqueue({
			type: 'tool-output-available',
			toolCallId: 'c1',
			output: { count: 2 }
		})
		await wait(60)

		expect(toolPart()?.state).toBe('output-available')
		expect(toolPart()).not.toBe(running)

		controller.close()
		scope.stop()
	})

	test('useChatThread switches threads reactively and ignores stale loads', async () => {
		const sessions = createChatSessions((id) =>
			createChatSession({
				threadId: id,
				transport: { api: 'https://api.test/chat' }
			})
		)
		const threadId = ref('t1')
		let resolveT1: (() => void) | undefined
		const scope = effectScope()
		const thread = scope.run(() =>
			useChatThread({
				sessions,
				threadId,
				load: async (id) => {
					if (id === 't1') {
						await new Promise<void>((r) => {
							resolveT1 = r
						})
						return {
							messages: [
								{
									id: 'm1',
									role: 'user',
									parts: [{ type: 'text', text: 'stale' }]
								}
							]
						}
					}
					return {
						messages: [
							{
								id: 'm2',
								role: 'user',
								parts: [{ type: 'text', text: 'fresh' }]
							},
							{
								id: 'a2',
								role: 'assistant',
								parts: [
									{
										type: 'dynamic-tool',
										toolName: 'edit',
										toolCallId: 'c1',
										state: 'input-available',
										input: {}
									}
								]
							}
						],
						pendingChanges: [
							{
								kind: 'approval',
								runId: 'r1',
								toolCallId: 'c1',
								toolName: 'edit',
								approvalId: 'r1::c1'
							}
						]
					}
				}
			})
		)!

		threadId.value = 't2'
		await nextTick()
		await wait(10)
		// Stale t1 load resolves late — must NOT overwrite t2
		resolveT1?.()
		await wait(10)

		expect(thread.threadId.value).toBe('t2')
		expect(thread.messages.value.map((m) => m.id)).toEqual(['m2', 'a2'])
		expect(thread.pendingApproval.value?.approvalId).toBe('r1::c1')
		scope.stop()
	})

	test('useChatThread reads the turn view, and answers the approval it shows', async () => {
		const bodies: { messages: { parts: { state?: string }[] }[] }[] = []
		const sessions = createChatSessions((id) =>
			createChatSession({
				threadId: id,
				transport: {
					api: 'https://api.test/chat',
					fetch: async (_input, init) => {
						bodies.push(JSON.parse(String(init?.body)))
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
		)
		let finishLoad: (() => void) | undefined
		const scope = effectScope()
		const thread = scope.run(() =>
			useChatThread({
				sessions,
				threadId: 't1',
				load: async () => {
					await new Promise<void>((resolve) => {
						finishLoad = resolve
					})
					return {
						messages: [
							{
								id: 'u1',
								role: 'user',
								parts: [{ type: 'text', text: 'Omdøb målet' }]
							},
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
					}
				}
			})
		)!

		expect(thread.view.value.listStatus).toBe('submitted')

		finishLoad?.()
		await wait(10)

		expect(thread.view.value).toMatchObject({
			busy: false,
			waiting: true,
			listStatus: 'ready',
			latestAssistantId: 'a1',
			pendingApproval: { approvalId: 'r1::c1', input: { name: 'Bil' } }
		})

		expect(thread.respondToApproval('r1::other', true)).toBe(false)
		expect(thread.respondToApproval('r1::c1', false, 'Ikke nu')).toBe(true)
		await wait(20)

		expect(bodies).toHaveLength(1)
		expect(JSON.stringify(bodies[0])).toContain('"approved":false')
		expect(JSON.stringify(bodies[0])).toContain('Ikke nu')
		scope.stop()
	})
})

describe('useChatThread respondToApproval', () => {
	test('refuses an approval shown for a thread the user switched away from', async () => {
		const bodies: string[] = []
		const sessions = createChatSessions((id) =>
			createChatSession({
				threadId: id,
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
		)
		const waitingThread = (id: string) => ({
			messages: [
				{
					id: `u-${id}`,
					role: 'user' as const,
					parts: [{ type: 'text' as const, text: 'Slet' }]
				},
				{
					id: `a-${id}`,
					role: 'assistant' as const,
					parts: [
						{
							type: 'dynamic-tool' as const,
							toolName: 'deleteGoal',
							toolCallId: `c-${id}`,
							state: 'input-available' as const,
							input: { goalId: id }
						}
					]
				}
			],
			pendingChanges: [
				{
					kind: 'approval' as const,
					runId: `r-${id}`,
					toolCallId: `c-${id}`,
					toolName: 'deleteGoal',
					approvalId: `r-${id}::c-${id}`
				}
			]
		})
		const threadId = ref('t1')
		const scope = effectScope()
		const thread = scope.run(() =>
			useChatThread({
				sessions,
				threadId,
				load: async (id) => waitingThread(id)
			})
		)!

		await wait(10)
		// A dialog shows thread 1's approval
		const shown = thread.view.value.pendingApproval?.approvalId
		expect(shown).toBe('r-t1::c-t1')

		// And the user switches to thread 2 before confirming it
		threadId.value = 't2'
		await nextTick()
		await wait(10)
		expect(thread.view.value.pendingApproval?.approvalId).toBe('r-t2::c-t2')

		expect(thread.respondToApproval(shown!, true)).toBe(false)
		await wait(20)
		expect(bodies).toEqual([])
		expect(sessions.get('t2').getSnapshot().turn.kind).toBe('waiting')
		scope.stop()
	})
})

describe('useChatComposer', () => {
	const fakeThread = () => {
		const turn = shallowRef<ChatTurnState>({ kind: 'idle' })
		const restoredDraft = shallowRef<RestoredDraft | undefined>()
		const send = mock(
			(_text: string, _options?: { files?: readonly FileUIPart[] }) => true
		)
		const clearRestoredDraft = mock((sequence: number) => {
			if (restoredDraft.value?.sequence === sequence) {
				restoredDraft.value = undefined
			}
		})

		return {
			turn,
			restoredDraft,
			send,
			clearRestoredDraft,
			refs: {
				turn: computed(() => turn.value),
				restoredDraft: computed(() => restoredDraft.value),
				send,
				clearRestoredDraft
			}
		}
	}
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

	test('puts a held message back once, only into an empty field', async () => {
		const fake = fakeThread()
		fake.restoredDraft.value = { text: 'Hvad med juni?', sequence: 1 }
		const scope = effectScope()
		const composer = scope.run(() => useChatComposer(fake.refs))!

		expect(composer.text.value).toBe('Hvad med juni?')
		expect(fake.clearRestoredDraft).toHaveBeenCalledWith(1)

		composer.text.value = 'Noget andet'
		fake.restoredDraft.value = { text: 'Hvad med juli?', sequence: 2 }
		await nextTick()

		expect(composer.text.value).toBe('Noget andet')
		expect(fake.clearRestoredDraft).toHaveBeenCalledWith(2)
		scope.stop()
	})

	test('queues text while the turn runs, but never a message with files or during an upload', () => {
		const fake = fakeThread()
		const files = shallowRef<FileUIPart[]>([])
		const uploading = ref(false)
		const scope = effectScope()
		const composer = scope.run(() =>
			useChatComposer(fake.refs, {
				files: () => files.value,
				uploading: () => uploading.value
			})
		)!

		expect(composer.canSend.value).toBe(false)

		fake.turn.value = busy
		composer.text.value = 'Og så?'

		expect(composer.canSend.value).toBe(true)

		files.value = [file]

		expect(composer.canSend.value).toBe(false)
		expect(composer.submit()).toBe(false)

		fake.turn.value = { kind: 'idle' }
		uploading.value = true

		expect(composer.canSend.value).toBe(false)

		uploading.value = false

		expect(composer.submit()).toBe(true)
		expect(fake.send).toHaveBeenCalledWith('Og så?', { files: [file] })
		expect(composer.text.value).toBe('')
		scope.stop()
	})

	test('with queue false, holds the text in the field until the turn ends', () => {
		const fake = fakeThread()
		const scope = effectScope()
		const composer = scope.run(() =>
			useChatComposer(fake.refs, { queue: false })
		)!

		fake.turn.value = busy
		composer.text.value = 'Og så?'

		expect(composer.canSend.value).toBe(false)
		expect(composer.submit()).toBe(false)
		expect(fake.send).not.toHaveBeenCalled()
		expect(composer.text.value).toBe('Og så?')

		fake.turn.value = { kind: 'idle' }

		expect(composer.canSend.value).toBe(true)
		expect(composer.submit()).toBe(true)
		expect(fake.send).toHaveBeenCalledWith('Og så?', undefined)
		scope.stop()
	})

	test('keeps the text when the session does not send it', () => {
		const fake = fakeThread()
		fake.send.mockImplementation(() => false)
		const scope = effectScope()
		const composer = scope.run(() => useChatComposer(fake.refs))!
		composer.text.value = 'Hej'

		expect(composer.submit()).toBe(false)
		expect(fake.send).toHaveBeenCalledWith('Hej', undefined)
		expect(composer.text.value).toBe('Hej')
		scope.stop()
	})
})

describe('useScreenContext', () => {
	test('registers while its scope lives', () => {
		const stack = createScreenContextStack<string>()
		const scope = effectScope()

		scope.run(() => useScreenContext(stack, { read: () => 'Kurv' }))

		expect(stack.read()).toBe('Kurv')

		scope.stop()

		expect(stack.read()).toBeUndefined()
	})
})

describe('useAttachmentDraft', () => {
	test('reads the draft reactively and stops listening with its scope', async () => {
		let finish!: (part: {
			type: 'file'
			mediaType: string
			url: string
		}) => void
		const scope = effectScope()
		const draft = scope.run(() =>
			useAttachmentDraft({
				maxCount: 3,
				refuse: () => null,
				upload: () =>
					new Promise((resolve) => {
						finish = resolve
					}),
				onError: () => {},
				tooMany: () => 'too many',
				uploadFailed: () => 'failed'
			})
		)!
		const seen: number[] = []
		const stop = watch(
			() => draft.parts().length,
			(count) => seen.push(count)
		)
		const uploading = computed(() => draft.uploading())

		draft.add([{ name: 'a.md', size: 1 }])
		await nextTick()
		expect(uploading.value).toBe(true)
		expect(draft.entries()).toHaveLength(1)

		finish({ type: 'file', mediaType: 'text/markdown', url: 'attachment:a' })
		await wait(0)
		await nextTick()
		expect(seen).toEqual([1])
		expect(uploading.value).toBe(false)

		scope.stop()
		draft.reset()
		await nextTick()
		expect(draft.entries()).toHaveLength(1)
		stop()
	})

	test('cancels a running upload when its scope ends, without an error', async () => {
		let fail!: (error: Error) => void
		let signal!: AbortSignal
		const errors: string[] = []
		const scope = effectScope()
		const draft = scope.run(() =>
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
		)!

		draft.add([{ name: 'a.md', size: 1 }])
		scope.stop()

		expect(signal.aborted).toBe(true)
		fail(new Error('aborted'))
		await wait(0)
		expect(errors).toEqual([])
	})
})
