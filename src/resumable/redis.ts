import { getErrorMessage, once, withTimeout } from 'hanzio'

export interface ResumableLogger {
	warn(message: string, attributes?: Record<string, unknown>): void
}

export const consoleLogger: ResumableLogger = {
	// biome-ignore lint/suspicious/noConsole: default logger
	warn: (message, attributes) => console.warn(message, attributes)
}

/** Upper bound on each Redis command, so a stalled socket never hangs a turn or a reconnect. */
export const COMMAND_TIMEOUT_MS = 2_000

/**
 * Redis failures (and stalls past `COMMAND_TIMEOUT_MS`) never fail a turn:
 * the command logs `<label>: redis <op> failed` and resolves undefined.
 */
export function softRedis(label: string, logger: ResumableLogger) {
	return <T>(op: string, work: Promise<T>): Promise<T | undefined> =>
		withTimeout(work, COMMAND_TIMEOUT_MS).catch((error) => {
			logger.warn(`${label}: redis ${op} failed`, {
				error: getErrorMessage(error)
			})
			return undefined
		})
}

/** One stream entry: its id and the single value stored under field `d`. */
export interface StreamEntry {
	id: string
	value: string
}

/** A dedicated connection for blocking reads, so `XREAD BLOCK` never stalls other commands. */
export interface BlockingReader {
	/** `XREAD BLOCK blockMs STREAMS key afterId`; resolves `[]` when the block times out. */
	xread(key: string, afterId: string, blockMs: number): Promise<StreamEntry[]>
	close(): void
}

/** The few Redis commands resumable streams and thread locks need. Use `bunRedis` or `upstashRedis`, or implement it. */
export interface ResumableRedis {
	get(key: string): Promise<string | null>
	expire(key: string, seconds: number): Promise<void>
	publish(channel: string, message: string): Promise<void>
	/** Subscribes on a separate connection. Resolves with an unsubscribe function. */
	subscribe(
		channel: string,
		onMessage: (message: string) => void
	): Promise<() => Promise<void>>
	xadd(key: string, value: string): Promise<void>
	/**
	 * Non-blocking `XREAD STREAMS key afterId` on the shared command client.
	 * When present, cross-replica reconnects multiplex over the replica's single
	 * control subscriber + non-blocking catch-up (O(1) Redis connections).
	 */
	xread?(key: string, afterId: string): Promise<StreamEntry[]>
	/** Runs a Lua script (`EVAL script numkeys keys... args...`): the thread lock and its locator. */
	eval(
		script: string,
		keys: readonly string[],
		args: readonly (string | number)[]
	): Promise<unknown>
	/** Opens a dedicated connection for one reader (fallback when `xread` is omitted). */
	reader(): Promise<BlockingReader>
}

/** Stands in when there is no Redis: no locator is ever found, so every turn stays on its own process. */
export const noRedis: ResumableRedis = {
	get: async () => null,
	expire: async () => {},
	publish: async () => {},
	subscribe: async () => async () => {},
	xadd: async () => {},
	eval: () => Promise.reject(new Error('resumable: no redis')),
	reader: () => Promise.reject(new Error('resumable: no redis'))
}

/** Registers an active stream in the resource's Redis hash (`streamId -> owner|expiresAtMs`) and ensures the key's TTL covers it. */
export const REGISTER_RESOURCE_STREAM_SCRIPT = `
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
local ttl = tonumber(ARGV[3])
local cur = redis.call('PTTL', KEYS[1])
if cur < ttl then
  redis.call('PEXPIRE', KEYS[1], ttl)
end
return 1
`

/** Removes a finished stream from the resource's Redis hash. */
export const UNREGISTER_RESOURCE_STREAM_SCRIPT = `
return redis.call('HDEL', KEYS[1], ARGV[1])
`

/** Atomically reads and clears a resource's active streams hash, returning `[streamId, owner, ...]` for non-expired entries. */
export const TAKE_RESOURCE_STREAMS_SCRIPT = `
local entries = redis.call('HGETALL', KEYS[1])
if #entries == 0 then return {} end
redis.call('DEL', KEYS[1])
local now = tonumber(ARGV[1])
local active = {}
for i = 1, #entries, 2 do
  local sid = entries[i]
  local val = entries[i + 1]
  local sep = string.find(val, '|', 1, true)
  if sep then
    local owner = string.sub(val, 1, sep - 1)
    local exp = tonumber(string.sub(val, sep + 1)) or 0
    if exp > now then
      active[#active + 1] = sid
      active[#active + 1] = owner
    end
  end
end
return active
`

type Send = (command: string, args: string[]) => Promise<unknown>

/** RESP2 replies are `[[key, entries]]`; Bun's RESP3 replies are `{ key: entries }`. */
function parseXread(reply: unknown): StreamEntry[] {
	if (!reply) return []
	const streams = Array.isArray(reply)
		? reply.map((s) => s[1])
		: Object.values(reply)
	const entries = (streams[0] ?? []) as [string, string[]][]
	return entries.map(([id, fields]) => ({ id, value: fields[1] ?? '' }))
}

function fromSend(
	send: Send,
	rest: Pick<ResumableRedis, 'subscribe' | 'reader'>
): ResumableRedis {
	return {
		get: async (key) => ((await send('GET', [key])) as string | null) ?? null,
		expire: async (key, seconds) =>
			void (await send('EXPIRE', [key, String(seconds)])),
		publish: async (channel, message) =>
			void (await send('PUBLISH', [channel, message])),
		xadd: async (key, value) =>
			void (await send('XADD', [key, '*', 'd', value])),
		xread: async (key, afterId) =>
			parseXread(await send('XREAD', ['STREAMS', key, afterId])),
		eval: async (script, keys, args) =>
			send('EVAL', [script, String(keys.length), ...keys, ...args.map(String)]),
		...rest
	}
}

const xreadArgs = (key: string, afterId: string, blockMs: number) => [
	'BLOCK',
	String(blockMs),
	'STREAMS',
	key,
	afterId
]

interface BunRedisLike {
	send(command: string, args: string[]): Promise<unknown>
	duplicate(): Promise<BunRedisLike>
	subscribe(
		channel: string,
		listener: (message: string) => void
	): Promise<unknown>
	close(): void
}

/** A connection of its own, for one subscriber or one blocking reader. */
type BunRedisConnection = Omit<BunRedisLike, 'duplicate'>

/**
 * Adapter for Bun's built-in `RedisClient`. Commands go on `client`, and each
 * subscriber and cross-replica reader gets a connection of its own: by
 * default `client.duplicate()`, or `connect` for a command client that cannot
 * duplicate itself, such as one wrapped to time its commands out.
 */
export function bunRedis(client: BunRedisLike): ResumableRedis
export function bunRedis(
	client: Pick<BunRedisLike, 'send'>,
	options: { connect(): Promise<BunRedisConnection> }
): ResumableRedis
export function bunRedis(
	client: Pick<BunRedisLike, 'send'> & Partial<Pick<BunRedisLike, 'duplicate'>>,
	options?: { connect(): Promise<BunRedisConnection> }
): ResumableRedis {
	const connect = async (): Promise<BunRedisConnection> => {
		if (options) return options.connect()
		if (!client.duplicate) {
			throw new Error('bunRedis needs a client with duplicate(), or connect')
		}
		return client.duplicate()
	}

	return fromSend((command, args) => client.send(command, args), {
		async subscribe(channel, onMessage) {
			const subscriber = await connect()
			await subscriber.subscribe(channel, onMessage)
			return async () => subscriber.close()
		},
		async reader() {
			const connection = await connect()
			return {
				xread: async (key, afterId, blockMs) =>
					parseXread(
						await connection.send('XREAD', xreadArgs(key, afterId, blockMs))
					),
				close: () => connection.close()
			}
		}
	})
}

/** The `@upstash/redis` `Redis` methods the adapter uses. */
export interface UpstashRedisLike {
	get(key: string): Promise<unknown>
	eval(script: string, keys: string[], args: string[]): Promise<unknown>
	expire(key: string, seconds: number): Promise<unknown>
	publish(channel: string, message: string): Promise<unknown>
	subscribe(channel: string): {
		on(
			type: 'message',
			listener: (event: { channel: string; message: unknown }) => void
		): void
		unsubscribe(): Promise<void>
	}
	xadd(key: string, id: '*', entries: Record<string, string>): Promise<unknown>
	xread(key: string, id: string): Promise<unknown>
}

/**
 * With `automaticDeserialization` on (Upstash's default) a JSON value comes
 * back parsed; the streams want the text they wrote.
 */
const asText = (value: unknown): string | null =>
	value === null || value === undefined
		? null
		: typeof value === 'string'
			? value
			: JSON.stringify(value)

const POLL_MS = 200

/**
 * Adapter for `@upstash/redis`. Upstash speaks HTTP and has no blocking
 * `XREAD`, so a cross-replica reader polls every 200 ms.
 * Pass a function to create the client on first use, so a process without
 * Upstash credentials still runs turns (only not resumable across replicas).
 */
export function upstashRedis(
	client: UpstashRedisLike | (() => UpstashRedisLike)
): ResumableRedis {
	const redis = once(() => (typeof client === 'function' ? client() : client))
	return {
		get: async (key) => asText(await redis().get(key)),
		expire: async (key, seconds) => void (await redis().expire(key, seconds)),
		publish: async (channel, message) =>
			void (await redis().publish(channel, message)),
		async subscribe(channel, onMessage) {
			const subscriber = redis().subscribe(channel)
			subscriber.on('message', ({ message }) =>
				onMessage(asText(message) ?? '')
			)
			return () => subscriber.unsubscribe()
		},
		xadd: async (key, value) =>
			void (await redis().xadd(key, '*', { d: value })),
		eval: async (script, keys, args) =>
			redis().eval(script, [...keys], args.map(String)),
		async reader() {
			let closed = false
			let wake: (() => void) | undefined
			return {
				async xread(key, afterId, blockMs) {
					const deadline = Date.now() + blockMs
					while (!closed) {
						const entries = parseXread(await redis().xread(key, afterId)).map(
							(entry) => ({ ...entry, value: asText(entry.value) ?? '' })
						)
						if (entries.length || Date.now() >= deadline) return entries
						await new Promise<void>((resolve) => {
							wake = resolve
							setTimeout(resolve, Math.min(POLL_MS, deadline - Date.now()))
						})
					}
					return []
				},
				close() {
					closed = true
					wake?.()
				}
			}
		}
	}
}
