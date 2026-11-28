/**
 * The chat's HTTP adapter: one `POST {path}` turns a request into a turn. It
 * authenticates, parses the body and hands the request to the injected turn,
 * whose stream it sends as SSE with a heartbeat. With `resumable`, the run is
 * no longer bound to the request: a disconnect leaves it running,
 * `GET {path}/:threadId/stream` reconnects to it and
 * `POST {path}/:threadId/stop` ends it.
 */

import { type Context, type Env, Hono } from 'hono'
import type { z } from 'zod'

import { parseChatTurnBody } from '../turn/body.js'
import { chatErrorResponse } from '../turn/errors.js'
import { SSE_HEARTBEAT_MS, toChatStreamResponse } from '../turn/response.js'
import type { ChatTurnRequest, ChatTurnResult } from '../turn/runChatTurn.js'
import type { ChatRefusal, ChatTurnBody } from '../turn/types.js'
import type { ResumableStreams } from '../resumable/index.js'
import { replayPrefixOf } from '../resumable/replay.js'
import { toUserFacingMessage } from '../turn/stream.js'

/**
 * `createChatRoute`'s options with a `parseBody` of the app's. An interface
 * an app's own options can extend; `ChatRouteSchemaOptions` is the variant
 * with `bodySchema`.
 */
export interface ChatRouteOptions<
	TAuth,
	TBody extends ChatTurnBody,
	E extends Env = Env
> extends ChatRouteBaseOptions<TAuth, TBody, E> {
	/** The checked body, or undefined for 400. A body that is not JSON arrives as undefined. */
	parseBody(
		json: unknown,
		auth: TAuth
	): Promise<TBody | undefined> | TBody | undefined
	readonly bodySchema?: never
}

/** `createChatRoute`'s options with a `bodySchema` in place of `parseBody`. */
export interface ChatRouteSchemaOptions<
	TAuth,
	TBody extends ChatTurnBody,
	E extends Env = Env
> extends ChatRouteBaseOptions<TAuth, TBody, E> {
	/** Shorthand for `parseBody: (json) => parseChatTurnBody(bodySchema, json)`. */
	readonly bodySchema: z.ZodType<TBody>
	readonly parseBody?: never
}

/** What `ChatRouteOptions` and `ChatRouteSchemaOptions` share. */
export interface ChatRouteBaseOptions<
	TAuth,
	TBody extends ChatTurnBody,
	E extends Env = Env
> {
	readonly path: string
	/** The caller, or null for 401. */
	auth(c: Context<E>): Promise<TAuth | null>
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
	readonly heartbeatMs?: number
	/**
	 * The refusals the route answers itself, in the app's codes: a caller
	 * without `auth` (`unauthenticated`), a body `parseBody` rejects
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
>(
	options:
		ChatRouteOptions<TAuth, TBody, E> | ChatRouteSchemaOptions<TAuth, TBody, E>
): Hono<E> {
	const app = new Hono<E>()
	const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS
	const { resumable } = options
	const { bodySchema } = options
	// Called as a method: an app's `parseBody` may read its own `this`.
	const parseBody = bodySchema
		? (json: unknown) => parseChatTurnBody(bodySchema, json)
		: (json: unknown, auth: TAuth) => options.parseBody!(json, auth)
	const refuse = (refusal: RouteRefusal) =>
		chatErrorResponse(options.refusals?.[refusal] ?? refusal)

	if (resumable && !options.ownsThread) {
		throw new Error('A resumable chat route needs ownsThread.')
	}

	app.post(options.path, async (c) => {
		const auth = await options.auth(c)

		if (!auth) return refuse('unauthenticated')

		const json: unknown = await c.req.raw.json().catch(() => undefined)
		const body = await parseBody(json, auth)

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

		return toChatStreamResponse(stream, heartbeatMs)
	})

	if (!resumable) return app

	const owned = async (c: Context<E>) => {
		const auth = await options.auth(c)
		const threadId = c.req.param('threadId')

		if (!auth) return { refusal: refuse('unauthenticated') }

		if (!threadId) return { refusal: refuse('not_found') }

		const owns = await options.ownsThread!(threadId, auth)

		if (owns === false) return { refusal: refuse('not_found') }

		return { threadId, exists: owns === true }
	}

	app.get(`${options.path}/:threadId/stream`, async (c) => {
		const { refusal, threadId, exists } = await owned(c)

		if (refusal) return refusal

		if (!exists) return new Response(null, { status: 204 })

		keepConnectionOpen(c)

		const stream = await resumable.reconnect(threadId, c.req.raw.signal)

		return stream
			? toChatStreamResponse(stream, heartbeatMs)
			: new Response(null, { status: 204 })
	})

	app.post(`${options.path}/:threadId/stop`, async (c) => {
		const { refusal, threadId, exists } = await owned(c)

		if (refusal) return refusal

		return c.json({ stopped: exists && (await resumable.stop(threadId)) })
	})

	return app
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
