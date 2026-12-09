/**
 * One turn per thread: the lock `runChatTurn` and `createThreadHandlers` take
 * as their `lock` port. A claim is a key only its holder can release, renewed
 * while it is held and left to expire if the process dies, so a crash blocks
 * the thread for at most its TTL.
 *
 * It follows the resumable streams' rule that Redis never fails a turn: when
 * Redis does not answer, the claim is logged and the turn runs under the
 * process's own lock alone, which still keeps two turns of one thread apart
 * on this replica.
 *
 * The key holds the holder's token, or `token|locator` once
 * `createChatCoordinator` has written where the turn's stream runs, or
 * `grace|locator` after the coordinator released it: a finished turn that
 * stays resumable without blocking the next claim.
 */

import { safeJsonParse } from 'hanzio'

import {
	consoleLogger,
	type ResumableLogger,
	type ResumableRedis,
	softRedis
} from './redis.js'

/** Takes the key when it is free or only holds a finished turn's grace locator. */
export const CLAIM_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if not v or string.sub(v, 1, 6) == 'grace|' then
  local next = ARGV[3] and #ARGV[3] > 0 and (ARGV[1] .. '|' .. ARGV[3]) or ARGV[1]
  redis.call('SET', KEYS[1], next, 'PX', ARGV[2])
  return 1
end
return 0
`
/** Extends the key's TTL while it holds the token. */
export const RENEW_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v and (v == ARGV[1] or string.sub(v, 1, #ARGV[1] + 1) == ARGV[1] .. '|') then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`
/** Frees the key while it holds the token; a written stream locator stays `ARGV[2]` ms as `grace|locator`. */
export const RELEASE_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
if v == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
if string.sub(v, 1, #ARGV[1] + 1) == ARGV[1] .. '|' then
  local loc = string.sub(v, #ARGV[1] + 2)
  if tonumber(ARGV[2]) > 0 and #loc > 0 and string.find(loc, '"streamId"', 1, true) then
    redis.call('SET', KEYS[1], 'grace|' .. loc, 'PX', ARGV[2])
  else
    redis.call('DEL', KEYS[1])
  end
  return 1
end
return 0
`

const TTL_MS = 30_000

export interface ThreadLockOptions {
	/**
	 * Shares the lock across replicas: `bunRedis` or `upstashRedis`.
	 * Leave it out for one process (local development, a single instance).
	 */
	readonly redis?: Pick<ResumableRedis, 'eval'> &
		Partial<Pick<ResumableRedis, 'get'>>
	readonly keyPrefix?: string
	readonly logger?: ResumableLogger
}

/** Claims a thread: its release, or null while another turn holds it. */
export type ThreadLock = ((thread: {
	readonly threadId: string
	readonly resourceId?: string
}) => Promise<(() => Promise<void>) | null>) & {
	/** The `resourceId` currently holding `threadId`, or `null` when free or unknown. */
	readonly resourceOf?: (threadId: string) => Promise<string | null>
}

/** A thread lock for `runChatTurn`'s and `createThreadHandlers`' `lock`. */
export function createThreadLock(options: ThreadLockOptions = {}): ThreadLock {
	return createLock({
		...options,
		keyPrefix: options.keyPrefix ?? 'thread-lock:',
		ttlMs: TTL_MS,
		graceMs: 0,
		label: 'thread lock'
	}).lock
}

/**
 * The lock behind `createThreadLock` and `createChatCoordinator`, with the
 * token of each thread this process holds, which the coordinator's locator
 * write checks against the key.
 */
export function createLock(options: {
	readonly redis?:
		| (Pick<ResumableRedis, 'eval'> & Partial<Pick<ResumableRedis, 'get'>>)
		| undefined
	readonly keyPrefix: string
	/** How long a claim lives without renewal, which happens every third of it. */
	readonly ttlMs: number
	/** How long a released key keeps its locator for reconnects; 0 deletes it. */
	readonly graceMs: number
	/** Starts every log message. */
	readonly label: string
	readonly logger?: ResumableLogger | undefined
}): {
	lock: ThreadLock
	tokenOf(threadId: string): string | undefined
	resourceOf(threadId: string): Promise<string | null>
} {
	const {
		redis,
		keyPrefix,
		ttlMs,
		graceMs,
		label,
		logger = consoleLogger
	} = options
	const soft = softRedis(label, logger)
	/** The threads this process holds, so two turns here never both ask Redis. */
	const tokens = new Map<string, string>()
	/** The owner resource id for each thread currently held by this process. */
	const resources = new Map<string, string>()

	const resourceOf = async (threadId: string): Promise<string | null> => {
		const local = resources.get(threadId)
		if (local !== undefined) return local
		if (!redis?.get) return null
		const raw = await soft('get', redis.get(keyPrefix + threadId))
		if (!raw || raw.startsWith('grace|')) return null
		const sep = raw.indexOf('|')
		if (sep === -1) return null
		const meta = safeJsonParse<{ resourceId?: unknown }>(
			raw.slice(sep + 1)
		).data
		return typeof meta?.resourceId === 'string' ? meta.resourceId : null
	}

	const lockFn = async ({
		threadId,
		resourceId
	}: {
		readonly threadId: string
		readonly resourceId?: string
	}) => {
		// Taken before any await, so two claims in one tick cannot both pass.
		if (tokens.has(threadId)) return null
		const token = crypto.randomUUID()
		tokens.set(threadId, token)
		if (resourceId !== undefined) resources.set(threadId, resourceId)

		const free = () => {
			if (tokens.get(threadId) === token) {
				tokens.delete(threadId)
				resources.delete(threadId)
			}
		}
		if (!redis) return async () => free()

		const key = keyPrefix + threadId
		const args: (string | number)[] =
			resourceId !== undefined
				? [token, ttlMs, JSON.stringify({ resourceId })]
				: [token, ttlMs]
		const claimed = await soft('claim', redis.eval(CLAIM_SCRIPT, [key], args))

		if (claimed === 0) {
			free()
			return null
		}

		// A claim that never answered runs unrenewed: this process cannot tell
		// whether it holds the key.
		const renewal =
			claimed === 1
				? setInterval(async () => {
						const renewed = await soft(
							'renewal',
							redis.eval(RENEW_SCRIPT, [key], [token, ttlMs])
						)
						if (renewed === 0) {
							// Expired and possibly taken: nothing here can take it back.
							clearInterval(renewal)
							logger.warn(`${label}: the claim was lost before its release`, {
								threadId
							})
						}
					}, ttlMs / 3)
				: undefined
		renewal?.unref?.()

		return async () => {
			clearInterval(renewal)
			free()
			// Also after a claim that never answered: it may have gone through.
			await soft('release', redis.eval(RELEASE_SCRIPT, [key], [token, graceMs]))
		}
	}

	const lock: ThreadLock = Object.assign(lockFn, { resourceOf })

	return { lock, tokenOf: (threadId) => tokens.get(threadId), resourceOf }
}
