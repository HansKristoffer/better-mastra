/**
 * Mastra's API for Studio, on a developer's machine only: Mastra's routes on
 * a sub-app at `path` (served under `{path}/api/...`), for trying an agent,
 * reading traces and running datasets. The mount registers every Mastra
 * route, tool execution and memory included, so it never runs in production
 * and answers only requests from this machine.
 *
 * Studio's pages run on their own port and call this API across origins:
 *
 *     bunx mastra studio --port 3111 --server-port <API_PORT> --server-api-prefix <path>/api
 *
 * A chat agent runs only in a prepared turn, so the routes that start an agent
 * run hand Studio's request context form to `prepareRequestContext`, which
 * builds the run's request context (and its turn plan) as that user.
 */

import type { Mastra } from '@mastra/core/mastra'
import type { RequestContext } from '@mastra/core/request-context'
import type { MastraServer } from '@mastra/hono'
import {
	type Context,
	type Env,
	Hono,
	type MiddlewareHandler,
	type Next
} from 'hono'
import { cors } from 'hono/cors'

export interface MountStudioOptions {
	readonly mastra: Mastra
	/**
	 * The run's request context from Studio's form values, or a refusal shown
	 * in Studio. Called for the routes that start an agent run.
	 */
	prepareRequestContext(
		form: Readonly<Record<string, unknown>>,
		agentId: string
	): Promise<
		RequestContext | { readonly error: string; readonly status: 400 | 403 }
	>
	/** Where the sub-app is mounted. Default `/ai`. */
	readonly path?: string
	/** Studio's own port, the only origin CORS allows. Default 3111. */
	readonly studioPort?: number
	/** Whether to mount at all. Default: `NODE_ENV` is not `production`. */
	readonly enabled?: boolean
	/** The caller's address; the default reads Bun's server from Hono's env. */
	remoteAddress?(c: Context): string | undefined
}

/** The routes that start an agent run: stream and generate in every variant, and the message routes Studio's chat sends to. */
const AGENT_RUN_ROUTE =
	/\/api\/agents\/([^/]+)\/(stream|generate|send-message|queue-message)/

const STRICT_OCTET = /^(0|[1-9][0-9]{0,2})$/
const STRICT_PORT = /^[1-9][0-9]{0,4}$/
const STRICT_HEX_GROUP = /^[0-9a-f]{1,4}$/

/** The part of a message route's body that holds Studio's form. */
interface StudioMessageBody {
	readonly ifIdle?: {
		readonly streamOptions?: {
			readonly requestContext?: Readonly<Record<string, unknown>>
		}
	}
}

/** Mounts Studio's API on `app`; returns false, loading nothing, when not enabled. */
export async function mountStudio<E extends Env>(
	app: Hono<E>,
	options: MountStudioOptions
): Promise<boolean> {
	const enabled = options.enabled ?? process.env.NODE_ENV !== 'production'

	if (!enabled) return false

	const path = options.path ?? '/ai'
	const port = options.studioPort ?? 3111
	const remoteAddress = options.remoteAddress ?? bunRemoteAddress
	// Loaded on use, so a production bundle never carries the adapter.
	const { MastraServer } = (await import(
		'@mastra/hono' as string
	)) as typeof import('@mastra/hono')
	const studio = new Hono()

	studio.use('*', async (c, next) => {
		const address = remoteAddress(c)

		if (
			address === undefined ||
			!isLoopbackAddress(address) ||
			!hasOnlyLoopbackProxyHeaders(c.req.raw.headers)
		) {
			return c.json(
				{ error: 'Studio answers only requests from this machine.' },
				403
			)
		}

		return next()
	})
	studio.use(
		'*',
		cors({
			origin: [`http://localhost:${port}`, `http://127.0.0.1:${port}`],
			credentials: true
		})
	)

	const server = createStudioServer(MastraServer, {
		app: studio,
		mastra: options.mastra,
		prepare: options.prepareRequestContext
	})

	await server.init()
	app.route(path, studio)

	return true
}

/**
 * Mastra's Hono adapter with the bridge inside its context middleware: the
 * route handlers read the request context that middleware sets and never call
 * `next`, so a middleware of our own before it would be overwritten and one
 * after it would never run.
 */
function createStudioServer(
	Server: typeof MastraServer,
	input: {
		readonly app: Hono
		readonly mastra: Mastra
		readonly prepare: MountStudioOptions['prepareRequestContext']
	}
): MastraServer {
	class StudioServer extends Server {
		override createContextMiddleware(): MiddlewareHandler {
			const setRequestContext = super.createContextMiddleware()

			return (c, next) =>
				setRequestContext(c, () => bridgeAgentRun(c, next, input.prepare))
		}
	}

	return new StudioServer({ app: input.app, mastra: input.mastra })
}

async function bridgeAgentRun(
	c: Context,
	next: Next,
	prepare: MountStudioOptions['prepareRequestContext']
): Promise<void> {
	const agentId =
		c.req.method === 'POST' ? AGENT_RUN_ROUTE.exec(c.req.path)?.[1] : undefined

	if (!agentId) return next()

	const prepared = await prepare(await readStudioForm(c), agentId)

	if ('error' in prepared) {
		c.res = c.json({ error: prepared.error }, prepared.status)
		return
	}

	c.set('requestContext', prepared)
	return next()
}

/**
 * Studio's form values: the run routes carry them as the body's
 * `requestContext`, which Mastra has already read; the message routes carry
 * them in `ifIdle.streamOptions.requestContext`.
 */
async function readStudioForm(c: Context): Promise<Record<string, unknown>> {
	// A clone: Mastra reads the body again when it handles the route.
	const body = (await c.req.raw
		.clone()
		.json()
		.catch(() => ({}))) as StudioMessageBody
	const current = c.get('requestContext') as RequestContext | undefined

	return {
		...(current && Object.fromEntries(current.entries())),
		...body.ifIdle?.streamOptions?.requestContext
	}
}

interface BunRequestIpSource {
	requestIP?(request: Request): { address: string } | null
}

function bunRemoteAddress(c: Context): string | undefined {
	const env = c.env as
		(BunRequestIpSource & { readonly server?: BunRequestIpSource }) | undefined
	const source =
		typeof env?.requestIP === 'function'
			? env
			: typeof env?.server?.requestIP === 'function'
				? env.server
				: undefined

	return source?.requestIP?.(c.req.raw)?.address
}

function isValidPort(port: string): boolean {
	if (!STRICT_PORT.test(port)) return false
	const parsed = Number(port)
	return parsed >= 1 && parsed <= 65_535
}

function parseIpv4(ip: string): [number, number, number, number] | null {
	const parts = ip.split('.')
	if (parts.length !== 4) return null

	const octets: number[] = []
	for (const part of parts) {
		if (!STRICT_OCTET.test(part)) return null
		const n = Number(part)
		if (n < 0 || n > 255) return null
		octets.push(n)
	}
	return octets as [number, number, number, number]
}

function isLoopbackIpv4(ip: string): boolean {
	const octets = parseIpv4(ip)
	return octets !== null && octets[0] === 127
}

function parseIpv6Side(
	side: string,
	allowTrailingIpv4: boolean
): number[] | null {
	if (side === '') return []
	const tokens = side.split(':')
	const groups: number[] = []

	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]
		if (token === undefined || token === '') return null

		if (token.includes('.')) {
			if (!allowTrailingIpv4 || i !== tokens.length - 1) return null
			const octets = parseIpv4(token)
			if (!octets) return null
			groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
		} else {
			if (!STRICT_HEX_GROUP.test(token)) return null
			groups.push(Number.parseInt(token, 16))
		}
	}

	return groups
}

function parseIpv6(ip: string): number[] | null {
	if (ip === '' || ip.includes('%')) return null
	const halves = ip.split('::')
	if (halves.length > 2) return null

	if (halves.length === 1) {
		const groups = parseIpv6Side(halves[0]!, true)
		return groups && groups.length === 8 ? groups : null
	}

	const left = parseIpv6Side(halves[0]!, false)
	const right = parseIpv6Side(halves[1]!, true)
	if (!left || !right || left.length + right.length >= 8) return null

	const missing = 8 - left.length - right.length
	return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isLoopbackIpv6(ip: string): boolean {
	const groups = parseIpv6(ip)
	if (!groups) return false

	// ::1
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0 &&
		groups[6] === 0 &&
		groups[7] === 1
	) {
		return true
	}

	// ::ffff:127.0.0.0/104
	return (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0xffff &&
		groups[6]! >> 8 === 127
	)
}

function isLoopbackAddress(raw: string): boolean {
	const value = raw.trim().toLowerCase()
	if (value === '') return false

	if (value.startsWith('[')) {
		const close = value.indexOf(']')
		if (close === -1) return false

		const inner = value.slice(1, close)
		const rest = value.slice(close + 1)
		if (rest !== '') {
			if (!rest.startsWith(':') || !isValidPort(rest.slice(1))) return false
		}
		return isLoopbackIpv6(inner)
	}

	if (value.includes('[') || value.includes(']')) return false

	const firstColon = value.indexOf(':')
	if (firstColon === -1) return isLoopbackIpv4(value)

	const lastColon = value.lastIndexOf(':')
	if (firstColon === lastColon) {
		const host = value.slice(0, firstColon)
		const port = value.slice(firstColon + 1)
		return isValidPort(port) && isLoopbackIpv4(host)
	}

	return isLoopbackIpv6(value)
}

function splitOutsideQuotes(input: string, delimiter: string): string[] | null {
	const parts: string[] = []
	let current = ''
	let inQuotes = false
	let escaped = false

	for (let i = 0; i < input.length; i += 1) {
		const ch = input[i]!
		if (inQuotes) {
			if (escaped) {
				escaped = false
				current += ch
			} else if (ch === '\\') {
				escaped = true
				current += ch
			} else if (ch === '"') {
				inQuotes = false
				current += ch
			} else {
				current += ch
			}
		} else if (ch === '"') {
			inQuotes = true
			current += ch
		} else if (ch === delimiter) {
			parts.push(current)
			current = ''
		} else {
			current += ch
		}
	}

	if (inQuotes || escaped) return null
	parts.push(current)
	return parts
}

function unquoteHeaderValue(raw: string): string | null {
	if (!raw.startsWith('"')) {
		return raw.includes('"') ? null : raw
	}
	if (raw.length < 2 || !raw.endsWith('"')) return null

	let out = ''
	for (let i = 1; i < raw.length - 1; i += 1) {
		const ch = raw[i]!
		if (ch === '\\') {
			if (i + 1 >= raw.length - 1) return null
			out += raw[i + 1]!
			i += 1
		} else if (ch === '"') {
			return null
		} else {
			out += ch
		}
	}
	return out
}

function isLoopbackForwardedHeader(value: string): boolean {
	const elements = splitOutsideQuotes(value, ',')
	if (!elements || elements.length === 0) return false

	for (const element of elements) {
		if (element.trim() === '') return false
		const params = splitOutsideQuotes(element, ';')
		if (!params) return false

		let foundFor = false
		for (const rawParam of params) {
			const param = rawParam.trim()
			if (param === '') continue

			const eq = param.indexOf('=')
			if (eq <= 0) return false

			const name = param.slice(0, eq).trim().toLowerCase()
			const rawVal = param.slice(eq + 1).trim()
			if (rawVal === '') return false

			const unquoted = unquoteHeaderValue(rawVal)
			if (unquoted === null) return false

			if (name === 'for') {
				foundFor = true
				if (!isLoopbackAddress(unquoted)) return false
			}
		}

		if (!foundFor) return false
	}

	return true
}

function hasOnlyLoopbackProxyHeaders(headers: Headers): boolean {
	const xff = headers.get('x-forwarded-for')
	if (xff !== null) {
		const hops = xff.split(',')
		if (hops.length === 0 || !hops.every(isLoopbackAddress)) return false
	}

	const realIp = headers.get('x-real-ip')
	if (realIp !== null && !isLoopbackAddress(realIp)) return false

	const cfIp = headers.get('cf-connecting-ip')
	if (cfIp !== null && !isLoopbackAddress(cfIp)) return false

	const forwarded = headers.get('forwarded')
	if (forwarded !== null && !isLoopbackForwardedHeader(forwarded)) return false

	return true
}
