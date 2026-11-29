import { describe, expect, test } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { type Context, Hono } from 'hono'
import { z } from 'zod'

import { chatTurnBodySchema } from '../protocol/index.js'

import type { ChatTurnRequest } from '../turn/runChatTurn.js'
import { refused } from '../turn/runChatTurn.js'
import type { ChatTurnBody } from '../turn/types.js'
import { type ChatRouteOptions, createChatRoute } from './chatRoute.js'
import type { ResumableStreams } from '../resumable/index.js'

const THREAD = { threadId: 'thread-1', resourceId: 'org:user' }

function answer(): ReadableStream<UIMessageChunk> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue({ type: 'start' })
			controller.enqueue({ type: 'finish' })
			controller.close()
		}
	})
}

function appWith(options: {
	readonly resumable?: ResumableStreams
	readonly seen?: ChatTurnRequest<string, ChatTurnBody>[]
	readonly refusals?: ChatRouteOptions<string, ChatTurnBody>['refusals']
}) {
	return new Hono().route(
		'/',
		createChatRoute<string, ChatTurnBody>({
			path: '/chat',
			auth: async (c) => c.req.header('authorization') ?? null,
			parseBody: (json) =>
				typeof json === 'object' && json && 'messages' in json
					? (json as ChatTurnBody)
					: undefined,
			runTurn: async (request) => {
				options.seen?.push(request)
				return request.body.messages.length === 0
					? refused('turn_in_progress')
					: { kind: 'stream', threadKey: THREAD, stream: answer() }
			},
			...(options.refusals && { refusals: options.refusals }),
			...(options.resumable && {
				resumable: options.resumable,
				ownsThread: async (threadId, auth) =>
					threadId === 'new-thread'
						? undefined
						: threadId === 'thread-1' && auth === 'user'
			})
		})
	)
}

const post = (body: unknown, auth = 'user') =>
	new Request('http://test/chat', {
		method: 'POST',
		headers: { authorization: auth, 'content-type': 'application/json' },
		body: JSON.stringify(body)
	})

const MESSAGE = {
	id: 'm',
	role: 'user',
	parts: [{ type: 'text', text: 'Hej' }]
}

describe('createChatRoute', () => {
	test('should refuse without a caller, with a bad body, and pass the turn refusal on', async () => {
		const app = appWith({})

		expect(
			(await app.request(new Request('http://test/chat', { method: 'POST' })))
				.status
		).toBe(401)
		expect((await app.request(post({ nope: true }))).status).toBe(400)
		expect((await app.request(post({ messages: [] }))).status).toBe(409)
	})

	test('should stream the turn as SSE, bound to the request signal', async () => {
		const seen: ChatTurnRequest<string, ChatTurnBody>[] = []
		const request = post({ messages: [MESSAGE] })

		const response = await appWith({ seen }).request(request)

		expect(response.headers.get('content-type')).toContain('text/event-stream')
		expect(await response.text()).toContain('"type":"finish"')
		expect(seen[0]?.signal).toBe(request.signal)
	})

	test('should parse the body with bodySchema, checking every message', async () => {
		const locales: string[] = []
		const app = new Hono().route(
			'/',
			createChatRoute({
				path: '/chat',
				auth: async (c) => c.req.header('authorization') ?? null,
				bodySchema: chatTurnBodySchema.extend({ locale: z.enum(['da', 'en']) }),
				runTurn: async (request) => {
					locales.push(request.body.locale)
					return { kind: 'stream', threadKey: THREAD, stream: answer() }
				}
			})
		)
		const body = { threadId: 't1', messages: [MESSAGE] }

		expect((await app.request(post({ ...body, locale: 'da' }))).status).toBe(
			200
		)
		expect((await app.request(post({ ...body, locale: 'de' }))).status).toBe(
			400
		)
		expect(
			(
				await app.request(
					post({
						...body,
						locale: 'da',
						messages: [{ ...MESSAGE, parts: [{ type: 'text' }] }]
					})
				)
			).status
		).toBe(400)
		expect(locales).toEqual(['da'])
	})

	test("should keep the app's own checks on bodySchema, such as which files may be attached", async () => {
		// Given a schema that takes PNG files only
		const app = new Hono().route(
			'/',
			createChatRoute({
				path: '/chat',
				auth: async (c) => c.req.header('authorization') ?? null,
				bodySchema: chatTurnBodySchema.refine((body) =>
					body.messages.every((message) =>
						message.parts.every(
							(part) => part.type !== 'file' || part.mediaType === 'image/png'
						)
					)
				),
				runTurn: async () => ({
					kind: 'stream',
					threadKey: THREAD,
					stream: answer()
				})
			})
		)
		const withFile = (mediaType: string) =>
			post({
				threadId: 't1',
				messages: [
					{
						...MESSAGE,
						parts: [{ type: 'file', mediaType, url: 'data:;base64,AA==' }]
					}
				]
			})

		// When a PNG and a PDF are posted, then only the PNG starts a turn
		expect((await app.request(withFile('image/png'))).status).toBe(200)
		expect((await app.request(withFile('application/pdf'))).status).toBe(400)
	})

	test('should answer 400, not 500, when an async check on bodySchema refuses the body', async () => {
		// Given a check that looks the thread up before it decides
		const known = new Set(['t1'])
		const app = new Hono().route(
			'/',
			createChatRoute({
				path: '/chat',
				auth: async (c) => c.req.header('authorization') ?? null,
				bodySchema: chatTurnBodySchema.refine(
					async (body) => known.has(body.threadId),
					{ message: 'Unknown thread' }
				),
				runTurn: async () => ({
					kind: 'stream',
					threadKey: THREAD,
					stream: answer()
				})
			})
		)

		// When a known and an unknown thread are posted
		const ok = await app.request(post({ threadId: 't1', messages: [MESSAGE] }))
		const unknown = await app.request(
			post({ threadId: 't2', messages: [MESSAGE] })
		)

		// Then the unknown one is an invalid request
		expect(ok.status).toBe(200)
		expect(unknown.status).toBe(400)
	})

	test("should call the app's parseBody as a method of its options", async () => {
		// Given options whose parseBody reads another of their fields
		const options = {
			path: '/chat',
			auth: async (c: Context) => c.req.header('authorization') ?? null,
			minMessages: 1,
			parseBody(json: unknown): ChatTurnBody | undefined {
				const body = json as ChatTurnBody
				return body.messages.length >= this.minMessages ? body : undefined
			},
			runTurn: async () =>
				({ kind: 'stream', threadKey: THREAD, stream: answer() }) as const
		}
		const app = new Hono().route(
			'/',
			createChatRoute<string, ChatTurnBody>(options)
		)

		// When a turn is posted, then the route keeps parseBody's receiver
		expect((await app.request(post({ messages: [MESSAGE] }))).status).toBe(200)
		expect((await app.request(post({ messages: [] }))).status).toBe(400)
	})

	test("should take an app's options interface that extends ChatRouteOptions", async () => {
		interface AppRouteOptions extends ChatRouteOptions<string, ChatTurnBody> {
			readonly name: string
		}
		const options: AppRouteOptions = {
			name: 'chat',
			path: '/chat',
			auth: async (c) => c.req.header('authorization') ?? null,
			parseBody: (json) => json as ChatTurnBody,
			runTurn: async () => ({
				kind: 'stream',
				threadKey: THREAD,
				stream: answer()
			})
		}
		const app = new Hono().route('/', createChatRoute(options))

		expect((await app.request(post({ messages: [MESSAGE] }))).status).toBe(200)
	})

	test('should turn a new turn away while the resumable registry drains, without running it', async () => {
		const seen: ChatTurnRequest<string, ChatTurnBody>[] = []
		const resumable: ResumableStreams = {
			draining: true,
			start: async () => {
				throw new Error('resumable: start() called after close()')
			},
			reconnect: async () => null,
			stop: async () => false,
			close: async () => {}
		}

		const response = await appWith({ resumable, seen }).request(
			post({ messages: [MESSAGE] })
		)

		expect(response.status).toBe(503)
		expect(response.headers.get('retry-after')).toBe('1')
		expect(await response.json()).toEqual({ status: 'draining' })
		expect(seen).toHaveLength(0)
	})

	test('should hand a resumable turn the answer its request continues, as the replay prefix', async () => {
		const prefixes: (readonly UIMessageChunk[] | undefined)[] = []
		const resumable: ResumableStreams = {
			draining: false,
			start: async ({ stream, replayPrefix }) => {
				prefixes.push(replayPrefix)
				return stream
			},
			reconnect: async () => null,
			stop: async () => false,
			close: async () => {}
		}
		const app = appWith({ resumable })
		const continued = {
			id: 'a',
			role: 'assistant',
			parts: [
				{ type: 'text', text: 'Jeg kigger.' },
				// Observational memory's bookkeeping never reaches a client
				{ type: 'data-om-observation', data: {} }
			]
		}

		await app.request(post({ messages: [MESSAGE] }))
		await app.request(post({ messages: [MESSAGE, continued] }))

		expect(prefixes[0]).toEqual([])
		expect(prefixes[1]?.map((chunk) => chunk.type)).toEqual([
			'text-start',
			'text-delta',
			'text-end'
		])
	})

	test('should abort the run when the registry closes while the turn starts', async () => {
		const seen: ChatTurnRequest<string, ChatTurnBody>[] = []
		let draining = false
		const resumable: ResumableStreams = {
			get draining() {
				return draining
			},
			start: async () => {
				throw new Error('resumable: start() called after close()')
			},
			reconnect: async () => null,
			stop: async () => false,
			close: async () => {}
		}
		const app = new Hono().route(
			'/',
			createChatRoute<string, ChatTurnBody>({
				path: '/chat',
				auth: async () => 'user',
				parseBody: (json) => json as ChatTurnBody,
				runTurn: async (request) => {
					seen.push(request)
					draining = true
					return { kind: 'stream', threadKey: THREAD, stream: answer() }
				},
				resumable,
				ownsThread: async () => true
			})
		)

		const response = await app.request(post({ messages: [MESSAGE] }))

		expect(response.status).toBe(503)
		expect(seen[0]?.signal.aborted).toBe(true)
		expect(seen[0]?.signal.reason).toBe('shutdown')
	})

	test('with resumable streams should run past the request and add reconnect and stop', async () => {
		const started: { threadKey: string; abort: AbortController }[] = []
		const resumable: ResumableStreams = {
			draining: false,
			start: async ({ threadKey, stream, abort }) => {
				started.push({ threadKey, abort })
				return stream
			},
			reconnect: async (threadKey) =>
				threadKey === 'thread-1' && started.length > 0 ? answer() : null,
			stop: async () => {
				started[0]?.abort.abort()
				return true
			},
			close: async () => {}
		}
		const seen: ChatTurnRequest<string, ChatTurnBody>[] = []
		const app = appWith({ resumable, seen })
		const auth = { headers: { authorization: 'user' } }

		expect((await app.request('/chat/thread-1/stream', auth)).status).toBe(204)
		const request = post({ messages: [MESSAGE] })
		await (await app.request(request)).text()
		const reconnected = await app.request('/chat/thread-1/stream', auth)
		const stopped = await app.request('/chat/thread-1/stop', {
			method: 'POST',
			...auth
		})

		expect(seen[0]?.signal).not.toBe(request.signal)
		expect(started[0]?.threadKey).toBe('thread-1')
		expect(reconnected.status).toBe(200)
		expect(await stopped.json()).toEqual({ stopped: true })
		expect(seen[0]?.signal.aborted).toBe(true)
		expect((await app.request('/chat/thread-2/stream', auth)).status).toBe(404)
	})

	test('should answer a thread that does not exist yet with nothing to resume, not a refusal', async () => {
		const asked: string[] = []
		const resumable: ResumableStreams = {
			draining: false,
			start: async ({ stream }) => stream,
			reconnect: async (threadKey) => {
				asked.push(threadKey)
				return null
			},
			stop: async (threadKey) => {
				asked.push(threadKey)
				return true
			},
			close: async () => {}
		}
		const app = appWith({ resumable })
		const auth = { headers: { authorization: 'user' } }

		const reconnected = await app.request('/chat/new-thread/stream', auth)
		const stopped = await app.request('/chat/new-thread/stop', {
			method: 'POST',
			...auth
		})

		expect(reconnected.status).toBe(204)
		expect(await stopped.json()).toEqual({ stopped: false })
		expect(asked).toEqual([])
	})

	test("should answer the route's own refusals in the app's codes", async () => {
		const resumable: ResumableStreams = {
			draining: false,
			start: async ({ stream }) => stream,
			reconnect: async () => null,
			stop: async () => false,
			close: async () => {}
		}
		const app = appWith({
			resumable,
			refusals: {
				not_found: { code: 'workspace_forbidden', status: 403 },
				invalid_request: { code: 'bad_body', status: 422 }
			}
		})
		const auth = { headers: { authorization: 'user' } }

		const stranger = await app.request('/chat/thread-2/stream', auth)
		const badBody = await app.request(post({ nope: true }))
		const noCaller = await app.request(
			new Request('http://test/chat', { method: 'POST' })
		)

		expect([stranger.status, await stranger.json()]).toEqual([
			403,
			{ error: 'workspace_forbidden' }
		])
		expect([badBody.status, await badBody.json()]).toEqual([
			422,
			{ error: 'bad_body' }
		])
		expect([noCaller.status, await noCaller.json()]).toEqual([
			401,
			{ error: 'unauthenticated' }
		])
	})
})
