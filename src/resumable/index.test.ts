import { afterEach, expect, jest, test } from 'bun:test'
import { Redis } from '@upstash/redis'
import type { UIMessageChunk } from 'ai'
import {
	createResumableStreams,
	type ResumableLocator,
	type ResumableRedis,
	type ResumableStreams,
	type StreamEntry,
	type UpstashRedisLike,
	upstashRedis
} from './index'
import {
	REGISTER_RESOURCE_STREAM_SCRIPT,
	TAKE_RESOURCE_STREAMS_SCRIPT,
	UNREGISTER_RESOURCE_STREAM_SCRIPT
} from './redis'

/**
 * Shared in-memory Redis; each `client()` is one replica's connection with its
 * own op counter, and a locator in a key of its own (`resumable:loc:<thread>`).
 */
class FakeRedis {
	values = new Map<string, { value: string; expiresAt: number }>()
	hashes = new Map<string, { fields: Map<string, string>; expiresAt: number }>()
	streams = new Map<string, StreamEntry[]>()
	channels = new Map<string, Set<(message: string) => void>>()
	waiters = new Set<() => void>()
	seq = 0

	client() {
		/** `jitter` lands each command after a random delay, as concurrent HTTP requests may. */
		const view = { ops: 0, down: false, jitter: false }
		const op = async <T>(fn: () => T | Promise<T>): Promise<T> => {
			view.ops++
			if (view.jitter) await tick(Math.random() * 4)
			if (view.down) throw new Error('redis down')
			return fn()
		}
		const live = (key: string) => {
			const entry = this.values.get(key)
			if (entry && entry.expiresAt <= Date.now()) this.values.delete(key)
			return this.values.get(key)
		}
		const liveHash = (key: string) => {
			const entry = this.hashes.get(key)
			if (entry && entry.expiresAt <= Date.now()) this.hashes.delete(key)
			return this.hashes.get(key)
		}
		const after = (key: string, id: string) =>
			(this.streams.get(key) ?? []).filter((e) => Number(e.id) > Number(id))
		const locatorKey = (threadKey: string) => `resumable:loc:${threadKey}`
		const locator: ResumableLocator = {
			read: (threadKey) => op(() => live(locatorKey(threadKey))?.value ?? null),
			write: (threadKey, value, ttlMs) =>
				op(() => {
					const replaced = live(locatorKey(threadKey))?.value ?? null
					this.values.set(locatorKey(threadKey), {
						value,
						expiresAt: Date.now() + ttlMs
					})
					return replaced
				}),
			expire: (threadKey, ttlMs) =>
				op(() => {
					const entry = live(locatorKey(threadKey))
					if (entry) entry.expiresAt = Date.now() + ttlMs
				})
		}
		const redis: ResumableRedis = {
			get: (key) => op(() => live(key)?.value ?? null),
			eval: (script, [key = ''], args) =>
				op(() => {
					if (script === REGISTER_RESOURCE_STREAM_SCRIPT) {
						const [streamId, val, ttlMs] = args
						let entry = liveHash(key)
						if (!entry) {
							entry = { fields: new Map(), expiresAt: 0 }
							this.hashes.set(key, entry)
						}
						entry.fields.set(String(streamId), String(val))
						entry.expiresAt = Math.max(
							entry.expiresAt,
							Date.now() + Number(ttlMs)
						)
						return 1
					}
					if (script === UNREGISTER_RESOURCE_STREAM_SCRIPT) {
						const entry = liveHash(key)
						return entry?.fields.delete(String(args[0])) ? 1 : 0
					}
					if (script === TAKE_RESOURCE_STREAMS_SCRIPT) {
						const entry = liveHash(key)
						if (!entry) return []
						this.hashes.delete(key)
						const now = Number(args[0])
						const active: string[] = []
						for (const [sid, val] of entry.fields) {
							const sep = val.indexOf('|')
							if (sep === -1) continue
							const owner = val.slice(0, sep)
							const exp = Number(val.slice(sep + 1)) || 0
							if (exp > now) active.push(sid, owner)
						}
						return active
					}
					return Promise.reject(new Error('no scripts here'))
				}),
			expire: (_key, _seconds) => op(() => undefined),
			publish: (channel, message) =>
				op(() => {
					for (const handler of this.channels.get(channel) ?? [])
						queueMicrotask(() => handler(message))
				}),
			subscribe: (channel, onMessage) =>
				op(() => {
					const handlers = this.channels.get(channel) ?? new Set()
					this.channels.set(channel, handlers.add(onMessage))
					return async () => void handlers.delete(onMessage)
				}),
			xadd: (key, value) =>
				op(() => {
					this.streams.set(key, [
						...(this.streams.get(key) ?? []),
						{ id: String(++this.seq), value }
					])
					for (const wake of this.waiters) wake()
				}),
			reader: () =>
				op(() => {
					let closed: (() => void) | undefined
					return {
						xread: (key, afterId, blockMs) =>
							op(
								() =>
									new Promise<StreamEntry[]>((resolve, reject) => {
										const check = () => {
											const entries = after(key, afterId)
											if (!entries.length) return false
											done(() => resolve(entries))
											return true
										}
										const timer = setTimeout(
											() => done(() => resolve([])),
											blockMs
										)
										const done = (settle: () => void) => {
											clearTimeout(timer)
											this.waiters.delete(wake)
											closed = undefined
											settle()
										}
										const wake = () => void check()
										closed = () =>
											done(() => reject(new Error('connection closed')))
										if (!check()) this.waiters.add(wake)
									})
							),
						close: () => closed?.()
					}
				})
		}
		return { redis, locator, view }
	}
}

function source() {
	let controller!: ReadableStreamDefaultController<UIMessageChunk>
	const stream = new ReadableStream<UIMessageChunk>({
		start(c) {
			controller = c
		}
	})
	const abort = new AbortController()
	abort.signal.addEventListener('abort', () => {
		controller.enqueue({ type: 'abort' })
		controller.close()
	})
	return {
		stream,
		abort,
		write: (chunk: UIMessageChunk) => controller.enqueue(chunk),
		text: (delta: string) =>
			controller.enqueue({ type: 'text-delta', id: 't1', delta }),
		begin: () => {
			controller.enqueue({ type: 'start', messageId: 'm1' })
			controller.enqueue({ type: 'text-start', id: 't1' })
		},
		end: () => {
			controller.enqueue({ type: 'text-end', id: 't1' })
			controller.enqueue({ type: 'finish' })
			controller.close()
		}
	}
}

async function collect(stream: ReadableStream<UIMessageChunk> | null) {
	if (!stream) throw new Error('expected a stream')
	return Array.fromAsync(stream)
}

const textOf = (chunks: UIMessageChunk[]) =>
	chunks.map((c) => (c.type === 'text-delta' ? c.delta : '')).join('')
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/** Moves fake timers on in small steps, letting the promises each step settles run. */
async function advance(ms: number, step = 10) {
	for (let passed = 0; passed < ms; passed += step) {
		jest.advanceTimersByTime(step)
		for (let i = 0; i < 20; i++) await Promise.resolve()
	}
}

const open: ResumableStreams[] = []
function setup(
	options: {
		locator?: ResumableLocator
		locatorTtlMs?: number
		drainTimeoutMs?: number
	} = {}
) {
	const fake = new FakeRedis()
	const replica = () => {
		const { redis, locator, view } = fake.client()
		const streams = createResumableStreams({
			redis,
			locator,
			logger: { warn() {} },
			...options
		})
		open.push(streams)
		return { streams, view }
	}
	return { fake, a: replica(), b: replica() }
}

afterEach(async () => {
	jest.useRealTimers()
	await Promise.all(open.splice(0).map((s) => s.close()))
})

test('same-replica reconnect replays from memory with zero Redis ops', async () => {
	const { a } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	await tick()
	const opsAfterStart = a.view.ops
	turn.begin()
	turn.text('Hel')
	turn.text('lo')
	await tick()
	const resumed = await a.streams.reconnect('t')
	turn.text(' world')
	turn.end()
	const [original, replay] = await Promise.all([
		collect(response),
		collect(resumed)
	])
	expect(a.view.ops - opsAfterStart).toBe(1) // only the finish PEXPIRE: nothing per chunk, nothing to reconnect
	expect(textOf(original)).toBe('Hello world')
	expect(textOf(replay)).toBe('Hello world')
	expect(
		replay
			.filter((c) => c.type === 'text-delta')
			.map((c) => c.type === 'text-delta' && c.delta)
	).toEqual(['Hello', ' world'])
})

test('cross-replica reconnect mid-stream gets full ordered content once', async () => {
	const { a, b } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	for (let i = 0; i < 100; i++) turn.text(`${i},`)
	await tick()
	const resumed = await b.streams.reconnect('t')
	for (let i = 100; i < 200; i++) {
		turn.text(`${i},`)
		if (i % 20 === 0) await tick(5)
	}
	turn.end()
	const [original, remote] = await Promise.all([
		collect(response),
		collect(resumed)
	])
	const expected = Array.from({ length: 200 }, (_, i) => `${i},`).join('')
	expect(textOf(original)).toBe(expected)
	expect(textOf(remote)).toBe(expected)
	expect(remote[0]?.type).toBe('start')
	expect(remote.at(-1)?.type).toBe('finish')
})

test('a replay prefix follows the start for every reconnecting reader, never for the request that started the turn', async () => {
	const { a, b } = setup()
	const turn = source()
	const prefix: UIMessageChunk[] = [
		{ type: 'tool-input-start', toolCallId: 'call-1', toolName: 'write' },
		{
			type: 'tool-approval-request',
			approvalId: 'r::call-1',
			toolCallId: 'call-1'
		}
	]
	const response = await a.streams.start({
		threadKey: 't',
		...turn,
		replayPrefix: prefix
	})
	// One reader is there before the turn's first chunk, one comes after it, one from another replica
	const early = await a.streams.reconnect('t')
	turn.begin()
	turn.text('Done')
	await tick()
	const late = await a.streams.reconnect('t')
	const remote = await b.streams.reconnect('t')
	turn.end()
	const [original, ...replays] = await Promise.all([
		collect(response),
		collect(early),
		collect(late),
		collect(remote)
	])
	const types = (chunks: UIMessageChunk[]) => chunks.map((c) => c.type)

	expect(types(original)).toEqual([
		'start',
		'text-start',
		'text-delta',
		'text-end',
		'finish'
	])
	for (const replay of replays) {
		expect(types(replay)).toEqual([
			'start',
			'tool-input-start',
			'tool-approval-request',
			'text-start',
			'text-delta',
			'text-end',
			'finish'
		])
	}
})

test('reconnect after finish replays within grace, 204 after', async () => {
	jest.useFakeTimers()
	const { a, b } = setup()
	const turn = source()
	await collect(
		await a.streams.start({ threadKey: 't', ...turn }).then((s) => {
			turn.begin()
			turn.text('done')
			turn.end()
			return s
		})
	)
	expect(textOf(await collect(await a.streams.reconnect('t')))).toBe('done')
	expect(textOf(await collect(await b.streams.reconnect('t')))).toBe('done')
	jest.advanceTimersByTime(30_001)
	expect(await a.streams.reconnect('t')).toBeNull()
	expect(await b.streams.reconnect('t')).toBeNull()
})

test('stop from the other replica aborts the owner', async () => {
	const { a, b } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	await tick()
	expect(await b.streams.stop('t')).toBe(true)
	const chunks = await collect(response)
	expect(turn.abort.signal.aborted).toBe(true)
	expect(turn.abort.signal.reason).toBe('stop')
	expect(chunks.at(-1)?.type).toBe('abort')
	expect(await b.streams.stop('unknown')).toBe(false)
})

test('client disconnect does not abort the turn', async () => {
	const { a } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	await response.cancel()
	turn.begin()
	turn.text('still running')
	turn.end()
	expect(turn.abort.signal.aborted).toBe(false)
	expect(textOf(await collect(await a.streams.reconnect('t')))).toBe(
		'still running'
	)
})

test('owner crash ends the cross-replica reader with an error chunk', async () => {
	jest.useFakeTimers()
	const { a, b } = setup({ locatorTtlMs: 60, drainTimeoutMs: 10 })
	const turn = source()
	await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('partial')
	await advance(10)
	const resumed = await b.streams.reconnect('t')
	a.view.down = true // owner stops renewing its locator and writing chunks
	const reading = collect(resumed)
	await advance(10_100) // the reader's idle check finds the locator expired
	const chunks = await reading
	expect(textOf(chunks)).toBe('partial')
	expect(chunks.at(-1)).toEqual({
		type: 'error',
		errorText: 'The stream owner stopped responding.'
	})
})

test('Redis down: the turn and same-replica reconnect still work, cross-replica returns null', async () => {
	const { a, b } = setup()
	a.view.down = true
	b.view.down = true
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('hi')
	const resumed = await a.streams.reconnect('t')
	expect(await b.streams.reconnect('t')).toBeNull()
	expect(await b.streams.stop('t')).toBe(false)
	turn.end()
	expect(textOf(await collect(response))).toBe('hi')
	expect(textOf(await collect(resumed))).toBe('hi')
})

test('buffer cap: turn keeps streaming but is no longer resumable', async () => {
	const { a, b } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	const past2Mb = 'x'.repeat(2_000_000)
	turn.text(past2Mb)
	await tick()
	expect(await a.streams.reconnect('t')).toBeNull()
	expect(await b.streams.reconnect('t')).toBeNull()
	turn.end()
	expect(textOf(await collect(response))).toBe(past2Mb)
})

test('close() waits for active turns', async () => {
	const { a } = setup()
	const turn = source()
	await a.streams.start({ threadKey: 't', ...turn })
	let closed = false
	const closing = a.streams.close().then(() => (closed = true))
	await tick(10)
	expect(closed).toBe(false)
	expect(a.streams.draining).toBe(true)
	turn.begin()
	turn.end()
	await closing
	expect(turn.abort.signal.aborted).toBe(false)
	await expect(
		a.streams.start({ threadKey: 'x', ...source() })
	).rejects.toThrow()
})

test('locator hook: the locator lives in the app lock value and dies with it', async () => {
	// The app's per-thread lock holds `token|locator`; releasing the lock drops the locator.
	const locks = new Map<string, string>()
	const locator = {
		read: async (threadKey: string) =>
			locks.get(threadKey)?.split('|')[1] ?? null,
		write: async (threadKey: string, value: string) => {
			const held = locks.get(threadKey)
			if (held) locks.set(threadKey, `${held.split('|')[0]}|${value}`)
		}
	}
	const { fake, a, b } = setup({ locator })
	locks.set('t', 'token-1')
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('Hello')
	await tick()
	expect(locks.get('t')).toStartWith('token-1|{')
	const resumed = await b.streams.reconnect('t')
	turn.text(' there')
	turn.end()
	expect(textOf(await collect(resumed))).toBe('Hello there')
	await collect(response)
	expect([...fake.values.keys()].some((key) => key.includes('loc:'))).toBe(
		false
	)
	locks.delete('t') // the turn releases its lock
	expect(await b.streams.reconnect('t')).toBeNull()
})

test('repeated cross-replica reconnects share one spill stream', async () => {
	const { fake, a, b } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('Hel')
	await tick()
	const first = await b.streams.reconnect('t')
	await first?.cancel() // a flaky client drops the stream and reconnects
	turn.text('lo')
	await tick(5)
	const second = await b.streams.reconnect('t')
	turn.text('!')
	turn.end()
	expect(textOf(await collect(second))).toBe('Hello!')
	await collect(response)
	expect([...fake.streams.keys()]).toHaveLength(1)
})

test('a silent owner answers a cross-replica reconnect with null quickly', async () => {
	const { fake, b } = setup()
	// The owner crashed; its locator has not expired yet.
	fake.values.set('resumable:loc:t', {
		value: JSON.stringify({ streamId: 's', owner: 'gone' }),
		expiresAt: Date.now() + 30_000
	})
	const started = Date.now()
	expect(await b.streams.reconnect('t')).toBeNull()
	expect(Date.now() - started).toBeLessThan(3_000)
})

test('no locator until the owner listens on its control channel', async () => {
	const fake = new FakeRedis()
	const { redis, locator } = fake.client()
	let failSubscribe = true
	const a = createResumableStreams({
		locator,
		redis: {
			...redis,
			subscribe: (channel, onMessage) =>
				failSubscribe
					? Promise.reject(new Error('subscribe failed'))
					: redis.subscribe(channel, onMessage)
		},
		logger: { warn() {} }
	})
	open.push(a)
	const turn = source()
	await a.start({ threadKey: 't', ...turn })
	await tick()
	expect(fake.values.has('resumable:loc:t')).toBe(false)
	turn.end()
	failSubscribe = false
	const next = source()
	await a.start({ threadKey: 'u', ...next }) // subscribing is retried
	await tick()
	expect(fake.values.has('resumable:loc:u')).toBe(true)
	next.end()
})

test('spill entries stay ordered on a client that reorders commands', async () => {
	const { a, b } = setup()
	const turn = source()
	const response = await a.streams.start({ threadKey: 't', ...turn })
	await tick(10)
	a.view.jitter = true
	turn.begin()
	for (let i = 0; i < 20; i++) turn.text(`${i},`)
	const resumed = await b.streams.reconnect('t')
	for (let i = 20; i < 60; i++) {
		turn.text(`${i},`)
		await tick(1)
	}
	turn.end()
	const expected = Array.from({ length: 60 }, (_, i) => `${i},`).join('')
	expect(textOf(await collect(resumed))).toBe(expected)
	await collect(response)
})

test('a new turn on the thread aborts the one still running', async () => {
	const { a } = setup()
	const old = source()
	const oldResponse = await a.streams.start({ threadKey: 't', ...old })
	old.begin()
	const next = source()
	await a.streams.start({ threadKey: 't', ...next })
	expect(old.abort.signal.aborted).toBe(true)
	expect(old.abort.signal.reason).toBe('superseded')
	expect((await collect(oldResponse)).at(-1)?.type).toBe('abort')
	expect(next.abort.signal.aborted).toBe(false)
	next.end()
})

test("a superseded turn's end leaves the locator of the turn that replaced it alone", async () => {
	// Given a locator kept in the app's thread lock, so its lifetime is the lock's
	const expired: number[] = []
	const { a } = setup({
		locatorTtlMs: 90_000,
		locator: {
			read: async () => null,
			write: async () => {},
			expire: async (_threadKey, ttlMs) => void expired.push(ttlMs)
		}
	})
	const old = source()
	const oldResponse = await a.streams.start({ threadKey: 't', ...old })
	old.begin()

	// When a new turn takes the thread and the old one ends
	const next = source()
	const nextResponse = await a.streams.start({ threadKey: 't', ...next })
	await collect(oldResponse)
	await tick()

	// Then the old turn has not shortened the lock the new turn runs under
	expect(expired).toEqual([])

	// And the new turn's own end still starts the grace period
	next.begin()
	next.end()
	await collect(nextResponse)
	await tick()
	expect(expired).toEqual([30_000])
})

test('reasoning and tool input deltas are merged in the replay', async () => {
	const { a } = setup()
	const turn = source()
	await a.streams.start({ threadKey: 't', ...turn })
	turn.write({ type: 'reasoning-start', id: 'r' })
	for (const delta of ['thi', 'nk'])
		turn.write({ type: 'reasoning-delta', id: 'r', delta })
	turn.write({ type: 'tool-input-start', toolCallId: 'c', toolName: 'x' })
	for (const inputTextDelta of ['{"a"', ':1}'])
		turn.write({ type: 'tool-input-delta', toolCallId: 'c', inputTextDelta })
	turn.end()
	await tick()
	const replay = await collect(await a.streams.reconnect('t'))
	expect(replay.filter((c) => c.type === 'reasoning-delta')).toEqual([
		{ type: 'reasoning-delta', id: 'r', delta: 'think' }
	])
	expect(replay.filter((c) => c.type === 'tool-input-delta')).toEqual([
		{ type: 'tool-input-delta', toolCallId: 'c', inputTextDelta: '{"a":1}' }
	])
})

test('without redis: one process resumes and stops its own turns', async () => {
	const streams = createResumableStreams({ logger: { warn() {} } })
	open.push(streams)
	const turn = source()
	await streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('hi')
	await tick()
	const resumed = await streams.reconnect('t')
	expect(await streams.reconnect('other')).toBeNull()
	expect(await streams.stop('t')).toBe(true)
	const chunks = await collect(resumed)
	expect(textOf(chunks)).toBe('hi')
	expect(chunks.at(-1)?.type).toBe('abort')
})

test('a new turn on another replica aborts the one still running', async () => {
	const { a, b } = setup()
	const old = source()
	const oldResponse = await a.streams.start({ threadKey: 't', ...old })
	old.begin()
	await tick()
	const next = source()
	await b.streams.start({ threadKey: 't', ...next })
	expect((await collect(oldResponse)).at(-1)?.type).toBe('abort')
	expect(old.abort.signal.reason).toBe('superseded')
	expect(next.abort.signal.aborted).toBe(false)
	next.end()
})

test('a stop that reaches a finished turn leaves its signal alone', async () => {
	const { a, b } = setup()
	const turn = source()
	await collect(
		await a.streams.start({ threadKey: 't', ...turn }).then((s) => {
			turn.begin()
			turn.end()
			return s
		})
	)
	expect(await b.streams.stop('t')).toBe(true)
	await tick()
	expect(turn.abort.signal.aborted).toBe(false)
})

test('a stopped turn whose stream ignores the abort ends after 5 s', async () => {
	jest.useFakeTimers()
	const { a } = setup()
	let controller!: ReadableStreamDefaultController<UIMessageChunk>
	const stream = new ReadableStream<UIMessageChunk>({
		start(c) {
			controller = c
		}
	})
	const abort = new AbortController()
	const response = await a.streams.start({ threadKey: 't', stream, abort })
	controller.enqueue({ type: 'start' })
	await a.streams.stop('t') // a tool that ignores the signal keeps the stream open
	const reading = collect(response)
	await advance(5_000, 100)
	const chunks = await reading
	expect(chunks.map((c) => c.type)).toEqual(['start', 'abort'])
})

test('a failed liveness read keeps a cross-replica reader waiting', async () => {
	const values = new Map<string, string>()
	let failReads = false
	const locator = {
		read: async (threadKey: string) => {
			if (failReads) throw new Error('redis blip')
			return values.get(threadKey) ?? null
		},
		write: async (threadKey: string, value: string) => {
			const replaced = values.get(threadKey) ?? null
			values.set(threadKey, value)
			return replaced
		}
	}
	jest.useFakeTimers()
	const { a, b } = setup({ locator })
	const turn = source()
	await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('Hel')
	await advance(10)
	const reading = collect(await b.streams.reconnect('t'))
	failReads = true
	await advance(30_000, 100) // several idle checks fail
	failReads = false
	turn.text('lo')
	turn.end()
	const chunks = await reading
	expect(textOf(chunks)).toBe('Hello')
	expect(chunks.at(-1)?.type).toBe('finish')
})

test('a failed cross-replica read ends the stream with an error chunk', async () => {
	const { a, b } = setup()
	const turn = source()
	await a.streams.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('Hel')
	await tick()
	const resumed = await b.streams.reconnect('t')
	b.view.down = true // the reader's XREAD fails
	const chunks = await collect(resumed)
	expect(textOf(chunks)).toBe('Hel')
	expect(chunks.at(-1)).toEqual({
		type: 'error',
		errorText: 'The resumed stream was interrupted.'
	})
	turn.end()
})

/** `@upstash/redis` with its default `automaticDeserialization`: JSON values come back parsed. */
function fakeUpstash() {
	const values = new Map<string, string>()
	const streams = new Map<string, [string, string[]][]>()
	const channels = new Map<string, Set<(message: unknown) => void>>()
	let seq = 0
	let xreads = 0
	const parsed = (value: string): unknown => {
		try {
			return JSON.parse(value)
		} catch {
			return value
		}
	}
	const client = (): UpstashRedisLike => ({
		get: async (key) => {
			const value = values.get(key)
			return value === undefined ? null : parsed(value)
		},
		eval: async () => 0,
		expire: async () => 1,
		publish: async (channel, message) => {
			for (const handler of channels.get(channel) ?? [])
				queueMicrotask(() => handler(parsed(message)))
		},
		subscribe: (channel) => {
			const handlers = channels.get(channel) ?? new Set()
			channels.set(channel, handlers)
			let handler: ((message: unknown) => void) | undefined
			return {
				on: (_type, listener) => {
					handler = (message) => listener({ channel, message })
					handlers.add(handler)
				},
				unsubscribe: async () => void (handler && handlers.delete(handler))
			}
		},
		xadd: async (key, _id, entries) => {
			streams.set(key, [
				...(streams.get(key) ?? []),
				[`${++seq}-0`, ['d', entries.d ?? '']]
			])
		},
		xread: async (key, id) => {
			xreads++
			const after = Number(id.split('-')[0])
			const entries = (streams.get(key) ?? [])
				.filter(([entryId]) => Number(entryId.split('-')[0]) > after)
				.map(([entryId, [field, value]]) => [
					entryId,
					[field, parsed(value ?? '')]
				])
			return entries.length ? [[key, entries]] : []
		}
	})
	return { client, xreads: () => xreads }
}

test('upstashRedis takes an @upstash/redis client as is', () => {
	// Constructing the client sends nothing; this pins the structural type.
	expect(
		upstashRedis(new Redis({ url: 'https://example.invalid', token: 't' }))
	).toBeDefined()
})

test('upstashRedis: cross-replica reconnect and stop by polling', async () => {
	const upstash = fakeUpstash()
	const locators = new Map<string, string>()
	const locator: ResumableLocator = {
		read: async (threadKey) => locators.get(threadKey) ?? null,
		write: async (threadKey, value) => {
			const replaced = locators.get(threadKey) ?? null
			locators.set(threadKey, value)
			return replaced
		}
	}
	let created = 0
	const replica = () => {
		const streams = createResumableStreams({
			redis: upstashRedis(() => {
				created++
				return upstash.client()
			}),
			locator,
			logger: { warn() {} }
		})
		open.push(streams)
		return streams
	}
	const a = replica()
	const b = replica()
	expect(created).toBe(0) // the client is created on first use
	const turn = source()
	const response = await a.start({ threadKey: 't', ...turn })
	turn.begin()
	turn.text('Hel')
	await tick()
	const reading = collect(await b.reconnect('t'))
	const pollsBefore = upstash.xreads()
	await tick(650)
	expect(upstash.xreads()).toBeGreaterThan(pollsBefore + 2) // no blocking XREAD: it polls every 200 ms
	turn.text('lo')
	turn.end()
	const chunks = await reading
	expect(textOf(chunks)).toBe('Hello')
	expect(chunks.at(-1)?.type).toBe('finish')
	await collect(response)

	const second = source()
	const running = await a.start({ threadKey: 'u', ...second })
	second.begin()
	await tick()
	expect(await b.stop('u')).toBe(true)
	expect((await collect(running)).at(-1)?.type).toBe('abort')
})

test('close() aborts a turn still running after the drain window as a shutdown', async () => {
	const streams = createResumableStreams({ drainTimeoutMs: 10 })
	const turn = source()
	await streams.start({ threadKey: 't', ...turn })
	turn.begin()
	expect(streams.draining).toBe(false)
	await streams.close()
	expect(turn.abort.signal.reason).toBe('shutdown')
})

test('multiplexed cross-replica streaming (xread) opens zero per-reconnect reader connections', async () => {
	const bus = new FakeRedis()
	let readerOpens = 0
	const withXread = () => {
		const { redis: base, locator } = bus.client()
		const redis: ResumableRedis = {
			...base,
			xread: async (key, afterId) =>
				(bus.streams.get(key) ?? []).filter(
					(entry) => Number(entry.id) > Number(afterId)
				),
			reader: async () => {
				readerOpens += 1
				return base.reader()
			}
		}
		return createResumableStreams({ redis, locator, logger: { warn() {} } })
	}
	const a = withXread()
	const b = withXread()
	open.push(a, b)

	const turn = source()
	const primary = await a.start({
		threadKey: 'mux-t',
		resourceId: 'user-1',
		...turn
	})
	turn.begin()
	turn.text('Hel')
	await tick()

	expect(await b.resourceOf?.('mux-t')).toBe('user-1')

	// Three concurrent cross-replica reconnects share the single control Pub/Sub connection
	const [r1, r2, r3] = await Promise.all([
		b.reconnect('mux-t'),
		b.reconnect('mux-t'),
		b.reconnect('mux-t')
	])
	expect(readerOpens).toBe(0)

	const p1 = collect(r1)
	const p2 = collect(r2)
	const p3 = collect(r3)
	turn.text('lo!')
	turn.end()

	const [c1, c2, c3] = await Promise.all([p1, p2, p3, collect(primary)])
	expect(textOf(c1)).toBe('Hello!')
	expect(textOf(c2)).toBe('Hello!')
	expect(textOf(c3)).toBe('Hello!')
	expect(readerOpens).toBe(0)
})

test('stopByResource aborts all active turns for a resource locally without touching other resources or finished turns', async () => {
	const streams = createResumableStreams({ logger: { warn() {} } })
	open.push(streams)

	const t1 = source()
	const t2 = source()
	const doneTurn = source()
	const other = source()

	const r1 = await streams.start({
		threadKey: 't1',
		resourceId: 'user-1',
		...t1
	})
	const r2 = await streams.start({
		threadKey: 't2',
		resourceId: 'user-1',
		...t2
	})
	const rDone = await streams.start({
		threadKey: 't-done',
		resourceId: 'user-1',
		...doneTurn
	})
	const rOther = await streams.start({
		threadKey: 't-other',
		resourceId: 'user-2',
		...other
	})

	doneTurn.begin()
	doneTurn.end()
	await collect(rDone)

	expect(await streams.stopByResource('')).toBe(0)
	expect(await streams.stopByResource('user-1')).toBe(2)

	expect(t1.abort.signal.aborted).toBe(true)
	expect(t1.abort.signal.reason).toBe('stop')
	expect(t2.abort.signal.aborted).toBe(true)
	expect(t2.abort.signal.reason).toBe('stop')
	expect(doneTurn.abort.signal.aborted).toBe(false)
	expect(other.abort.signal.aborted).toBe(false)

	expect((await collect(r1)).at(-1)?.type).toBe('abort')
	expect((await collect(r2)).at(-1)?.type).toBe('abort')

	// Subsequent call finds nothing left to stop
	expect(await streams.stopByResource('user-1')).toBe(0)

	other.begin()
	other.end()
	expect((await collect(rOther)).at(-1)?.type).toBe('finish')
})

test('stopByResource stops active turns for a resource across replicas via Redis', async () => {
	const { a, b } = setup()
	const a1 = source()
	const a2 = source()
	const aOther = source()
	const b1 = source()

	const ra1 = await a.streams.start({
		threadKey: 'a1',
		resourceId: 'user-1',
		...a1
	})
	const ra2 = await a.streams.start({
		threadKey: 'a2',
		resourceId: 'user-1',
		...a2
	})
	const raOther = await a.streams.start({
		threadKey: 'a-other',
		resourceId: 'user-2',
		...aOther
	})
	const rb1 = await b.streams.start({
		threadKey: 'b1',
		resourceId: 'user-1',
		...b1
	})
	await tick()

	// Stopping from replica B aborts its own turn AND both turns on replica A, leaving user-2 alone
	expect(await b.streams.stopByResource('user-1')).toBe(3)
	await tick()

	expect(a1.abort.signal.aborted).toBe(true)
	expect(a1.abort.signal.reason).toBe('stop')
	expect(a2.abort.signal.aborted).toBe(true)
	expect(b1.abort.signal.aborted).toBe(true)
	expect(aOther.abort.signal.aborted).toBe(false)

	expect((await collect(ra1)).at(-1)?.type).toBe('abort')
	expect((await collect(ra2)).at(-1)?.type).toBe('abort')
	expect((await collect(rb1)).at(-1)?.type).toBe('abort')

	aOther.begin()
	aOther.end()
	expect((await collect(raOther)).at(-1)?.type).toBe('finish')
})
