/**
 * The chat's HTTP adapter: one `POST {path}` turns a request into a turn. It
 * authenticates, parses the body with the app's schema and hands the request to the injected turn,
 * whose stream it sends as SSE with a heartbeat. With `resumable`, the run is
 * no longer bound to the request: a disconnect leaves it running,
 * `GET {path}/:threadId/stream` reconnects to it and
 * `POST {path}/:threadId/stop` ends it.
 */

import { type Context, type Env, Hono } from 'hono'
import type { z } from 'zod'

import { parseChatTurnBody } from '../turn/body.js'
import { chatErrorResponse, chatRefusal } from '../turn/errors.js'
import { toChatStreamResponse } from '../turn/response.js'
import type { ChatTurnRequest, ChatTurnResult } from '../turn/runChatTurn.js'
import type { ChatRefusal, ChatTurnBody } from '../turn/types.js'
import { toUserFacingMessage } from '../protocol/index.js'
import type { ResumableStreams } from '../resumable/index.js'
import { replayPrefixOf } from '../resumable/replay.js'

export interface ChatRouteOptions<
	TAuth,
	TBody extends ChatTurnBody,
	E extends Env = Env
> {
	readonly path: string
	/** The caller, or null for 401. */
	auth(c: Context<E>): Promise<TAuth | null>
	/**
	 * The app's body schema (`chatTurnBodySchema` with zod's `omit` and
	 * `extend`); a body that fails it, or `validateUIMessages`, is
	 * `invalid_request`. Its `refine` checks, async ones too, refuse it as well.
	 */
	readonly bodySchema: z.ZodType<TBody>
	runTurn(request: ChatTurnRequest<TAuth, TBody>): Promise<ChatTurnResult>
	/** Keeps a turn running past a disconnect, reachable again by its thread. */
	readonly resumable?: ResumableStreams
	/**
	 * Whether the thread is the caller's; required with `resumable`.
	 * `undefined` when no such thread exists yet, as for a thread the client
	 * opened but never sent to: reconnecting answers 204 and stop
	 * `{ stopped: false }`, while a thread of someone else is `not_found`.
	 */
	ownsThread?(threadId: string, auth: TAuth): Promise<boolean | undefined>
	/**
	 * Optional CSRF/origin guard applied across `POST {path}`,
	 * `GET {path}/:threadId/stream` and `POST {path}/:threadId/stop`.
	 * When provided, requests for which it returns `false` are refused with 403.
	 */
	isAllowedOrigin?(origin: string | undefined): boolean
	/**
	 * The refusals the route answers itself, in the app's codes: a caller
	 * without `auth` (`unauthenticated`), a body `bodySchema` rejects
	 * (`invalid_request`), a thread that is not the caller's on reconnect or
	 * stop (`not_found`). Each defaults to the built-in code.
	 */
	readonly refusals?: Partial<Record<RouteRefusal, ChatRefusal>>
}

/** The refusals `createChatRoute` answers without running a turn. */
export type RouteRefusal = 'unauthenticated' | 'invalid_request' | 'not_found'

/** The routes on a Hono app of their own; mount it with `app.route('/', createChatRoute(...))`. */
export function createChatRoute<
	TAuth,
	TBody extends ChatTurnBody,
	E extends Env = Env
>(options: ChatRouteOptions<TAuth, TBody, E>): Hono<E> {
	const app = new Hono<E>()
	const { resumable } = options
	const refuse = (refusal: RouteRefusal) =>
		chatErrorResponse(options.refusals?.[refusal] ?? refusal)
	const checkOrigin = (c: Context<E>) =>
		options.isAllowedOrigin && !options.isAllowedOrigin(c.req.header('origin'))
			? chatErrorResponse('forbidden')
			: undefined

	if (resumable && !options.ownsThread) {
		throw new Error('A resumable chat route needs ownsThread.')
	}

	app.post(options.path, async (c) => {
		const originRefusal = checkOrigin(c)

		if (originRefusal) return originRefusal

		const auth = await options.auth(c)

		if (!auth) return refuse('unauthenticated')

		if (!isJsonContentType(c.req.header('content-type'))) {
			const { code } = chatRefusal(
				options.refusals?.invalid_request ?? 'invalid_request'
			)
			return chatErrorResponse({ code, status: 415 })
		}

		const json: unknown = await c.req.raw.json().catch(() => undefined)
		const body = await parseChatTurnBody(options.bodySchema, json)

		if (!body) return refuse('invalid_request')

		// A turn started now would be cut off at the end of the drain: the client tries again on the next process.
		if (resumable?.draining) return drainingResponse()

		keepConnectionOpen(c)

		// With a resumable stream, Stop and the turn's own end abort the run, never a disconnect.
		const abort = resumable ? new AbortController() : undefined
		const result = await options.runTurn({
			auth,
			body,
			headers: c.req.raw.headers,
			signal: abort?.signal ?? c.req.raw.signal
		})

		if (result.kind === 'refused') return result.response

		let stream = result.stream

		if (resumable) {
			try {
				stream = await resumable.start({
					threadKey: result.threadKey.threadId,
					resourceId: result.threadKey.resourceId,
					stream: result.stream,
					abort: abort!,
					// A turn that goes on with an earlier answer streams only what it adds.
					replayPrefix: replayPrefixOf(body.messages.map(toUserFacingMessage))
				})
			} catch (error) {
				// The run is already going and nothing reads it: end it rather than leave it to the process's exit.
				abort!.abort('shutdown')
				await result.stream.cancel().catch(() => {})
				if (resumable.draining) return drainingResponse()
				throw error
			}
		}

		return toChatStreamResponse(stream)
	})

	if (!resumable) return app

	const owned = async (c: Context<E>, threadId: string) => {
		const auth = await options.auth(c)

		if (!auth) return { refusal: refuse('unauthenticated') }

		const owns = await options.ownsThread!(threadId, auth)

		if (owns === false) return { refusal: refuse('not_found') }

		return { exists: owns === true }
	}

	app.get(`${options.path}/:threadId/stream`, async (c) => {
		const originRefusal = checkOrigin(c)

		if (originRefusal) return originRefusal

		const threadId = c.req.param('threadId')
		const { refusal, exists } = await owned(c, threadId)

		if (refusal) return refusal

		if (!exists) return new Response(null, { status: 204 })

		keepConnectionOpen(c)

		const stream = await resumable.reconnect(threadId, c.req.raw.signal)

		return stream
			? toChatStreamResponse(stream)
			: new Response(null, { status: 204 })
	})

	app.post(`${options.path}/:threadId/stop`, async (c) => {
		const originRefusal = checkOrigin(c)

		if (originRefusal) return originRefusal

		const threadId = c.req.param('threadId')
		const { refusal, exists } = await owned(c, threadId)

		if (refusal) return refusal

		return c.json({ stopped: exists && (await resumable.stop(threadId)) })
	})

	return app
}

function isJsonContentType(header: string | undefined): boolean {
	if (!header) return false
	return header.split(';', 1)[0]?.trim().toLowerCase() === 'application/json'
}

/** What the chat client retries once on its own, after a second (`createChatFetch`'s `retry.draining`). */
function drainingResponse(): Response {
	return Response.json(
		{ status: 'draining' },
		{
			status: 503,
			headers: { 'Retry-After': '1', 'Cache-Control': 'no-store' }
		}
	)
}

/**
 * The answer streams for as long as the turn runs, so Bun's idle timeout
 * (Bun passes its server as Hono's env) must not close a quiet connection.
 */
function keepConnectionOpen(c: Context): void {
	const server = c.env as
		{ timeout?: (request: Request, seconds: number) => void } | undefined

	if (typeof server?.timeout === 'function') {
		server.timeout(c.req.raw, 0)
	}
}
