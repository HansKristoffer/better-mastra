import { describe, expect, test } from 'bun:test'

import {
	CLAIM_SCRIPT,
	createLock,
	createThreadLock,
	RELEASE_SCRIPT,
	RENEW_SCRIPT
} from './lock'
import { type ResumableRedis, upstashRedis } from './redis'

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const quiet = { warn() {} }

/**
 * One Redis shared by every lock made from it, with keys that expire. Its
 * `eval` runs the lock's three scripts for a key that only ever holds a token;
 * redis.integration.test.ts runs the real scripts.
 */
function fakeRedis() {
	const values = new Map<string, { value: string; expiresAt: number }>()
	const state = { down: false }
	const live = (key: string) => {
		const entry = values.get(key)
		if (entry && entry.expiresAt <= Date.now()) values.delete(key)
		return values.get(key)
	}
	const redis: Pick<ResumableRedis, 'eval' | 'get'> = {
		get: async (key) => {
			if (state.down) throw new Error('redis down')
			return live(key)?.value ?? null
		},
		eval: async (script, [key = ''], [token, ms, meta]) => {
			if (state.down) throw new Error('redis down')
			const entry = live(key)
			if (script === CLAIM_SCRIPT) {
				if (entry) return 0
				values.set(key, {
					value: meta ? `${String(token)}|${String(meta)}` : String(token),
					expiresAt: Date.now() + Number(ms)
				})
				return 1
			}
			const expectedPrefix = `${String(token)}|`
			if (
				!entry ||
				(entry.value !== token && !entry.value.startsWith(expectedPrefix))
			)
				return 0
			if (script === RENEW_SCRIPT) entry.expiresAt = Date.now() + Number(ms)
			if (script === RELEASE_SCRIPT) values.delete(key)
			return 1
		}
	}
	const lockWithTtl = (ttlMs: number) =>
		createLock({
			redis,
			keyPrefix: 'thread-lock:',
			ttlMs,
			graceMs: 0,
			label: 'thread lock',
			logger: quiet
		}).lock

	return {
		redis,
		state,
		lockWithTtl
	}
}

describe('createThreadLock', () => {
	test('should fall back to the process lock when an Upstash client cannot be built', async () => {
		// Given a lazy client whose credentials are missing
		const lock = createThreadLock({
			redis: upstashRedis(() => {
				throw new Error('no credentials')
			}),
			logger: quiet
		})

		// Then the turn still runs, one at a time in this process
		const release = await lock({ threadId: 't' })
		expect(release).not.toBeNull()
		expect(await lock({ threadId: 't' })).toBeNull()
		await release?.()
	})

	test('should hold a thread for one turn at a time on every replica, and free it on release', async () => {
		// Given two replicas on one Redis
		const { redis } = fakeRedis()
		const a = createThreadLock({ redis, logger: quiet })
		const b = createThreadLock({ redis, logger: quiet })

		// When one holds the thread
		const release = await a({ threadId: 't' })

		// Then neither replica gets it, and another thread is free
		expect(release).not.toBeNull()
		expect(await a({ threadId: 't' })).toBeNull()
		expect(await b({ threadId: 't' })).toBeNull()
		expect(await b({ threadId: 'other' })).not.toBeNull()

		// And after the release the next turn gets it
		await release?.()
		expect(await b({ threadId: 't' })).not.toBeNull()
	})

	test('should give the thread to one of two claims made at the same moment', async () => {
		const { redis } = fakeRedis()
		const lock = createThreadLock({ redis, logger: quiet })

		const claims = await Promise.all([
			lock({ threadId: 't' }),
			lock({ threadId: 't' })
		])

		expect(claims.filter((claim) => claim !== null)).toHaveLength(1)
	})

	test('should keep a long turn held past the TTL', async () => {
		// Given a short TTL
		const { lockWithTtl } = fakeRedis()
		const lock = lockWithTtl(60)
		const other = lockWithTtl(60)

		// When a turn runs for several TTLs
		await lock({ threadId: 't' })
		await tick(200)

		// Then it still holds the thread
		expect(await other({ threadId: 't' })).toBeNull()
	})

	test("should leave another holder's claim alone when a release comes after its own expired", async () => {
		// Given a claim that expired because its renewals could not reach Redis
		const { redis, state, lockWithTtl } = fakeRedis()
		const lock = lockWithTtl(45)
		const other = lockWithTtl(10_000)
		const release = await lock({ threadId: 't' })
		state.down = true
		await tick(80)
		state.down = false

		// When another replica has taken the thread and the first one releases late
		const taken = await other({ threadId: 't' })
		await release?.()

		// Then the thread is still the second holder's
		expect(taken).not.toBeNull()
		expect(await createThreadLock({ redis })({ threadId: 't' })).toBeNull()
	})

	test('should run the turn under the process lock alone when Redis does not answer', async () => {
		// Given a Redis that is down
		const { redis, state } = fakeRedis()
		const warnings: string[] = []
		const lock = createThreadLock({
			redis,
			logger: { warn: (message) => warnings.push(message) }
		})
		state.down = true

		// When a turn claims its thread
		const release = await lock({ threadId: 't' })

		// Then it runs, a second turn here still waits its turn, and the outage is logged
		expect(release).not.toBeNull()
		expect(await lock({ threadId: 't' })).toBeNull()
		expect(warnings).toContain('thread lock: redis claim failed')
		await release?.()
		expect(await lock({ threadId: 't' })).not.toBeNull()
	})

	test('should lock within one process without Redis', async () => {
		const lock = createThreadLock()

		const release = await lock({ threadId: 't' })

		expect(await lock({ threadId: 't' })).toBeNull()
		await release?.()
		expect(await lock({ threadId: 't' })).not.toBeNull()
	})

	test('should report the holding resourceId locally and across replicas via resourceOf', async () => {
		const { redis } = fakeRedis()
		const a = createThreadLock({ redis, logger: quiet })
		const b = createThreadLock({ redis, logger: quiet })

		expect(await a.resourceOf?.('t')).toBeNull()
		const release = await a({ threadId: 't', resourceId: 'user-1' })

		expect(await a.resourceOf?.('t')).toBe('user-1')
		expect(await b.resourceOf?.('t')).toBe('user-1')

		await release?.()
		expect(await a.resourceOf?.('t')).toBeNull()
		expect(await b.resourceOf?.('t')).toBeNull()
	})
})
