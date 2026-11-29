import { describe, expect, test } from 'bun:test'
import {
	createUIMessageStreamResponse,
	DefaultChatTransport,
	isToolUIPart,
	type UIMessage,
	type UIMessageChunk
} from 'ai'
import { z } from 'zod'

import { createCardRegistry } from './cards'
import { ObservableChat } from './chat'

// HELPERS

/** A chat whose one answer streams the chunks `send` passes, until `end`. */
function heldChat() {
	let controller!: ReadableStreamDefaultController<UIMessageChunk>
	const opened = Promise.withResolvers<void>()
	const chat = new ObservableChat<UIMessage>({
		transport: new DefaultChatTransport({
			api: 'https://api.test/chat',
			fetch: Object.assign(
				async () =>
					createUIMessageStreamResponse({
						stream: new ReadableStream({
							start(streamController) {
								controller = streamController
								opened.resolve()
							}
						})
					}),
				{ preconnect: fetch.preconnect }
			)
		})
	})

	/** Streams the chunks and waits until the chat has taken them in. */
	const send = async (chunks: readonly UIMessageChunk[]) => {
		await opened.promise
		for (const chunk of chunks) {
			controller.enqueue(chunk)
		}
		await new Promise((resolve) => setTimeout(resolve, 10))
	}

	return { chat, send, end: () => controller.close() }
}

function toolPart(chat: ObservableChat) {
	const answer = chat.getSnapshot().messages.at(-1)
	const part = answer?.parts.find(isToolUIPart)

	if (answer?.role !== 'assistant' || part === undefined) {
		throw new Error('The answer has no tool part yet')
	}

	return part
}

const callChunks: UIMessageChunk[] = [
	{ type: 'start', messageId: 'a1' },
	{ type: 'start-step' },
	{
		type: 'tool-input-available',
		toolCallId: 'call-1',
		toolName: 'listTasks',
		input: { done: false }
	}
]

const outputChunk: UIMessageChunk = {
	type: 'tool-output-available',
	toolCallId: 'call-1',
	output: { count: 2 }
}

// TESTS

describe('ObservableChat', () => {
	test('gives a tool part a new object when its result arrives in the first answer message', async () => {
		const { chat, send, end } = heldChat()

		void chat.sendMessage({ text: 'Which tasks are open?' })
		await send(callChunks)

		const running = toolPart(chat)

		expect(running.state).toBe('input-available')

		await send([outputChunk])

		const done = toolPart(chat)

		expect(done.state).toBe('output-available')
		expect(done).not.toBe(running)
		// The part a framework already rendered keeps what it showed.
		expect(running.state).toBe('input-available')

		end()
	})

	test('keeps unchanged parts and moves a card from running to done', async () => {
		const registry = createCardRegistry({
			schemas: { tasks: z.object({ count: z.number() }) },
			toolCard: (toolName) => (toolName === 'listTasks' ? 'tasks' : undefined)
		})
		const { chat, send, end } = heldChat()

		void chat.sendMessage({ text: 'Which tasks are open?' })
		await send(callChunks)

		expect(registry.resolve(toolPart(chat))).toMatchObject({ state: 'running' })

		await send([
			{ type: 'text-start', id: 't1' },
			{ type: 'text-delta', id: 't1', delta: 'Looking.' },
			{ type: 'text-end', id: 't1' }
		])

		const text = chat.getSnapshot().messages.at(-1)?.parts.at(-1)

		await send([outputChunk])

		expect(chat.getSnapshot().messages.at(-1)?.parts.at(-1)).toBe(text)
		expect(registry.resolve(toolPart(chat))).toMatchObject({
			kind: 'tasks',
			state: 'done',
			data: { count: 2 }
		})

		end()
	})
})
