import { afterAll, describe, expect, test } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { RedisClient } from 'bun'
import { bunRedis, createChatCoordinator } from './index'
import { CLAIM_SCRIPT, createLock, RELEASE_SCRIPT } from './lock'

const url = process.env.REDIS_URL

/** A turn's model stream that ends with an `abort` chunk when its signal fires. */
function source() {
	let controller!: ReadableStreamDefaultController<UIMessageChunk>
	const abort = new AbortController()
	abort.signal.addEventListener('abort', () => {
		controller.enqueue({ type: 'abort' })
		controller.close()
	})
	const stream = new ReadableStream<UIMessageChunk>({
		start(c) {
			controller = c
		}
	})
	return {
		stream,
		abort,
		write: (chunk: UIMessageChunk) => controller.enqueue(chunk)
	}
}

const textOf = (chunks: UIMessageChunk[]) =>
	chunks.map((c) => (c.type === 'text-delta' ? c.delta : '')).join('')

describe.skipIf(!url)('real Redis', () => {
	// One client per replica, as two processes would have.
	const ownerClient = new RedisClient(url)
	const readerClient = new RedisClient(url)
	afterAll(() => {
		ownerClient.close()
		readerClient.close()
	})

	test('createChatCoordinator: lock, cross-replica reconnect and stop, release into grace', async () => {
		const keyPrefix = `coordinator-test:${crypto.randomUUID()}:`
		const owner = createChatCoordinator({
			redis: bunRedis(ownerClient),
			keyPrefix
		})
		const reader = createChatCoordinator({
			redis: bunRedis(readerClient),
			keyPrefix
		})

		// One replica holds the thread; the other is refused.
		const release = await owner.lock({ threadId: 't' })
		expect(release).not.toBeNull()
		expect(await reader.lock({ threadId: 't' })).toBeNull()

		const turn = source()
		const response = await owner.resumable.start({
			threadKey: 't',
			resourceId: 'user-1',
			...turn
		})
		turn.write({ type: 'start' })
		turn.write({ type: 'text-start', id: 'x' })
		turn.write({ type: 'text-delta', id: 'x', delta: 'before ' })
		await Bun.sleep(50) // control SUBSCRIBE and the locator write land

		// The locator sits in the lock's value, after its token.
		const key = `${keyPrefix}turn:t`
		expect(await ownerClient.get(key)).toMatch(/^[0-9a-f-]{36}\|\{/)
		expect(await reader.resumable.resourceOf?.('t')).toBe('user-1')

		const resumed = await reader.resumable.reconnect('t')
		turn.write({ type: 'text-delta', id: 'x', delta: 'after' })
		await Bun.sleep(100)
		expect(await reader.resumable.stop('t')).toBe(true)

		const [original, remote] = await Promise.all([
			Array.fromAsync(response),
			Array.fromAsync(resumed!)
		])
		expect(textOf(original)).toBe('before after')
		expect(textOf(remote)).toBe('before after')
		expect(remote.at(-1)?.type).toBe('abort')

		// Released, the key keeps the locator as grace: the answer replays on the other replica.
		await release?.()
		expect(await ownerClient.get(key)).toStartWith('grace|{')
		const replay = await reader.resumable.reconnect('t')
		expect(textOf(await Array.fromAsync(replay!))).toBe('before after')

		// Grace never blocks the next turn's lock.
		const next = await reader.lock({ threadId: 't' })
		expect(next).not.toBeNull()
		await next?.()
		expect(await ownerClient.get(key)).toBeNull()

		await Promise.all([owner.close(), reader.close()])
	})

	test('a thread lock held across replicas', async () => {
		const keyPrefix = `thread-lock-test:${crypto.randomUUID()}:`
		const lockOn = (client: RedisClient) =>
			createLock({
				redis: bunRedis(client),
				keyPrefix,
				ttlMs: 300,
				graceMs: 0,
				label: 'thread lock'
			}).lock
		const holder = lockOn(ownerClient)
		const other = lockOn(readerClient)

		const release = await holder({ threadId: 't' })
		expect(release).not.toBeNull()
		expect(await other({ threadId: 't' })).toBeNull()

		// Past the TTL the renewal still holds it.
		await Bun.sleep(700)
		expect(await other({ threadId: 't' })).toBeNull()

		await release?.()
		const next = await other({ threadId: 't' })
		expect(next).not.toBeNull()

		// A release by one that no longer holds it changes nothing.
		const redis = bunRedis(ownerClient)
		await redis.eval(RELEASE_SCRIPT, [`${keyPrefix}t`], ['not-the-token', 0])
		expect(await holder({ threadId: 't' })).toBeNull()
		await next?.()
	})

	test('a key the previous lock claimed with SET NX holds the thread', async () => {
		const keyPrefix = `thread-lock-test:${crypto.randomUUID()}:`
		const key = `${keyPrefix}t`
		await ownerClient.send('SET', [key, 'old-token', 'NX', 'PX', '5000'])
		const redis = bunRedis(readerClient)

		expect(await redis.eval(CLAIM_SCRIPT, [key], ['new-token', 5000])).toBe(0)
		// The old release, a DEL while the key holds its token, still frees it.
		expect(await redis.eval(RELEASE_SCRIPT, [key], ['old-token', 0])).toBe(1)
		expect(await redis.eval(CLAIM_SCRIPT, [key], ['new-token', 5000])).toBe(1)
		await redis.eval(RELEASE_SCRIPT, [key], ['new-token', 0])
	})
})
