import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	mock,
	test
} from 'bun:test'
import { APICallError } from 'ai'
import { MockEmbeddingModelV4 } from 'ai/test'
import {
	createEmbedder,
	type EmbedderOptions,
	type EmbedManyBatch,
	type EmbeddingRequest,
	type EmbeddingUsage,
	type EmbedQueryResult
} from './embedder'

const doEmbed = mock(async ({ values }: { values: string[] }) => ({
	embeddings: values.map(() => [0.1, 0.2, 0.3]),
	usage: { tokens: 8 * values.length },
	warnings: []
}))
const model = new MockEmbeddingModelV4({
	modelId: 'text-embedding-3-small',
	maxEmbeddingsPerCall: 100,
	doEmbed: doEmbed as never
})
const cacheGet = mock(async () => null as string | null)
const cacheSet = mock(async () => 'OK')
const usage: EmbeddingUsage<string>[] = []

function embedder(options: Partial<EmbedderOptions<string>> = {}) {
	return createEmbedder<string>({
		model,
		cache: { get: cacheGet, set: cacheSet },
		usage: (entry) => usage.push(entry),
		...options
	})
}

beforeEach(() => {
	doEmbed.mockClear()
	cacheGet.mockReset()
	cacheGet.mockResolvedValue(null)
	cacheSet.mockClear()
	usage.length = 0
})

describe('embedQuery', () => {
	test('calls the model on a miss, writes the shared cache and reports the tokens', async () => {
		const result = await embedder().embedQuery('åbningstider', 'org_1')
		expect(result).toEqual({
			embedding: [0.1, 0.2, 0.3],
			tokens: 8,
			cached: false
		})
		expect(doEmbed).toHaveBeenCalledTimes(1)
		expect(cacheSet).toHaveBeenCalledTimes(1)
		expect(usage).toEqual([
			{ tokens: 8, modelId: 'text-embedding-3-small', context: 'org_1' }
		])
	})

	test('returns a shared-cache hit without calling the model', async () => {
		cacheGet.mockResolvedValueOnce(
			`f32:${Buffer.from(Float32Array.of(0.5, 0.25).buffer).toString('base64')}`
		)
		const result = await embedder().embedQuery('contact hours')
		expect(result).toEqual({ embedding: [0.5, 0.25], tokens: 0, cached: true })
		expect(doEmbed).not.toHaveBeenCalled()
		expect(usage).toEqual([])
	})

	test('the in-process cache skips the shared cache and the model on the second call', async () => {
		const queries = embedder()
		await queries.embedQuery('same query')
		const second = await queries.embedQuery('same query')
		expect(second).toMatchObject({ cached: true, tokens: 0 })
		expect(doEmbed).toHaveBeenCalledTimes(1)
		expect(cacheGet).toHaveBeenCalledTimes(1)
	})

	test('normalizes whitespace and case in the cache key', async () => {
		const queries = embedder()
		await queries.embedQuery('  Opening   Hours ')
		const second = await queries.embedQuery('opening hours')
		expect(second.cached).toBe(true)
		expect(doEmbed).toHaveBeenCalledTimes(1)
	})

	test('encodes shared-cache vectors as compact f32 base64 and round-trips them cleanly', async () => {
		const store = new Map<string, string>()
		const sharedCache = {
			get: async (key: string) => store.get(key) ?? null,
			set: async (key: string, value: string) => {
				store.set(key, value)
			}
		}
		await embedder({ cache: sharedCache }).embedQuery('compact vector')
		const stored = [...store.values()][0]
		expect(stored?.startsWith('f32:')).toBe(true)

		// A second embedder instance (cold in-process cache) reads the f32 payload back
		const hit = await embedder({ cache: sharedCache }).embedQuery(
			'compact vector'
		)
		expect(hit.cached).toBe(true)
		expect(hit.embedding).toHaveLength(3)
		expect(hit.embedding[0]).toBeCloseTo(0.1, 5)
		expect(hit.embedding[1]).toBeCloseTo(0.2, 5)
		expect(hit.embedding[2]).toBeCloseTo(0.3, 5)
		expect(doEmbed).toHaveBeenCalledTimes(1)
	})

	test('includes providerOptions in the query cache key so variants do not collide', async () => {
		const keys: string[] = []
		const trackingCache = {
			get: async (key: string) => {
				keys.push(key)
				return null
			},
			set: async () => {}
		}
		await embedder({ cache: trackingCache }).embedQuery('same')
		await embedder({
			cache: trackingCache,
			providerOptions: { google: { taskType: 'RETRIEVAL_QUERY' } }
		}).embedQuery('same')

		expect(keys).toHaveLength(2)
		expect(keys[0]).not.toBe(keys[1])
	})
})

describe('queryMaxRetries', () => {
	const overloaded = mock(async () => {
		throw new APICallError({
			message: 'Overloaded',
			url: 'https://api.example.com/v1/embeddings',
			requestBodyValues: {},
			statusCode: 503,
			// Retried at once, so the test doesn't wait out the backoff.
			responseHeaders: { 'retry-after-ms': '0' }
		})
	})
	const down = new MockEmbeddingModelV4({ doEmbed: overloaded as never })

	beforeEach(() => overloaded.mockClear())

	test("sets a query's retries on its own, and documents keep theirs", async () => {
		const queries = createEmbedder({ model: down, queryMaxRetries: 0 })
		await expect(queries.embedQuery('busy')).rejects.toThrow('Overloaded')
		expect(overloaded).toHaveBeenCalledTimes(1)

		overloaded.mockClear()
		await expect(queries.embedMany(['busy'])).rejects.toThrow('Overloaded')
		expect(overloaded).toHaveBeenCalledTimes(3)
	})

	test("defaults to the AI SDK's two retries", async () => {
		await expect(
			createEmbedder({ model: down }).embedQuery('busy')
		).rejects.toThrow('Overloaded')
		expect(overloaded).toHaveBeenCalledTimes(3)
	})
})

describe('embedQuery types', () => {
	test('ReturnType reads the signature without options, and each call resolves its own', async () => {
		type Queries = ReturnType<typeof embedder>
		type Equal<A, B> =
			(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
				? true
				: false
		const plain: Equal<
			ReturnType<Queries['embedQuery']>,
			Promise<EmbedQueryResult>
		> = true
		const params: Equal<
			Parameters<Queries['embedQuery']>,
			[value: string, context?: string | undefined]
		> = true
		const queries = embedder()
		const hedged: EmbedQueryResult = await queries.embedQuery('a', undefined, {
			hedgeAfterMs: 200
		})
		const withBudget: EmbedQueryResult | null = await queries.embedQuery(
			'a',
			undefined,
			{ budgetMs: 450 }
		)
		// @ts-expect-error a budget may resolve null
		const notNull: EmbedQueryResult = await queries.embedQuery('a', undefined, {
			budgetMs: 450
		})

		expect([plain, params]).toEqual([true, true])
		expect([hedged, withBudget, notNull].every(Boolean)).toBe(true)
	})
})

describe('embedMany', () => {
	test('embeds in batches, keeps the order and reports each batch', async () => {
		const values = Array.from({ length: 5 }, (_, index) => `doc ${index}`)
		const vectors = await embedder({ batchSize: 2 }).embedMany(values)
		expect(vectors).toHaveLength(5)
		expect(doEmbed.mock.calls.map(([call]) => call.values)).toEqual([
			['doc 0', 'doc 1'],
			['doc 2', 'doc 3'],
			['doc 4']
		])
		expect(usage.map((entry) => entry.tokens)).toEqual([16, 16, 8])
	})

	test('onBatch gets each batch as it finishes, with its indexes and values as passed', async () => {
		const batches: EmbedManyBatch<'throw'>[] = []
		const values = ['doc 0', 'doc 1 is long', 'doc 2']
		const vectors = await embedder({
			batchSize: 2,
			maxInputChars: 5
		}).embedMany(values, undefined, {
			onBatch: (batch) => void batches.push(batch)
		})
		expect(vectors).toHaveLength(3)
		expect(batches).toEqual([
			{
				indexes: [0, 1],
				values: ['doc 0', 'doc 1 is long'],
				embeddings: [
					[0.1, 0.2, 0.3],
					[0.1, 0.2, 0.3]
				]
			},
			{ indexes: [2], values: ['doc 2'], embeddings: [[0.1, 0.2, 0.3]] }
		])
	})

	test('embedMany waits for an async onBatch, and fails when it fails', async () => {
		const saved: number[] = []
		await embedder({ batchSize: 1 }).embedMany(['a', 'b'], undefined, {
			onBatch: async ({ indexes }) => {
				await Promise.resolve()
				saved.push(...indexes)
			}
		})
		expect(saved.sort()).toEqual([0, 1])

		await expect(
			embedder().embedMany(['a'], undefined, {
				onBatch: async () => {
					throw new Error('save failed')
				}
			})
		).rejects.toThrow('save failed')
	})

	test('refuses vectors of the wrong size', async () => {
		await expect(
			embedder({ dimensions: 1536 }).embedMany(['doc'])
		).rejects.toThrow('Embedding has 3 dimensions, expected 1536')
	})

	test.each([
		['NaN', Number.NaN],
		['Infinity', Number.POSITIVE_INFINITY],
		['a string', '0.2'],
		['null', null]
	])('refuses a vector holding %s', async (_, bad) => {
		doEmbed.mockImplementationOnce(async ({ values }) => ({
			embeddings: values.map(() => [0.1, bad as number, 0.3]),
			usage: { tokens: 8 * values.length },
			warnings: []
		}))
		await expect(embedder().embedMany(['doc'])).rejects.toThrow(
			'Embedding value 1 is not a finite number'
		)
	})

	test('onRequest reports each batch, and a hook that throws is only logged', async () => {
		const requests: EmbeddingRequest<string>[] = []
		const vectors = await embedder({
			batchSize: 2,
			onRequest: (request) => requests.push(request)
		}).embedMany(['a', 'b', 'c'], 'org_1')
		expect(vectors).toHaveLength(3)
		expect(requests).toMatchObject([
			{ kind: 'documents', inputs: ['a', 'b'], attempt: 1, context: 'org_1' },
			{ kind: 'documents', inputs: ['c'], attempt: 1, context: 'org_1' }
		])
		expect(requests.every((request) => request.ms >= 0)).toBe(true)

		const logged: string[] = []
		const result = await embedder({
			onRequest: () => {
				throw new Error('hook broke')
			},
			logger: { info: () => {}, warn: (message) => logged.push(message) }
		}).embedMany(['a'])
		expect(result).toHaveLength(1)
		expect(logged).toEqual(['Embedding onRequest failed'])
	})

	test('refuses a query vector holding NaN', async () => {
		doEmbed.mockImplementationOnce(async ({ values }) => ({
			embeddings: values.map(() => [Number.NaN, 0.2, 0.3]),
			usage: { tokens: 8 * values.length },
			warnings: []
		}))
		await expect(embedder().embedQuery('nan query')).rejects.toThrow(
			'Embedding value 0 is not a finite number'
		)
		expect(cacheSet).not.toHaveBeenCalled()
	})
})

describe('input caps', () => {
	test('maxInputChars cuts queries and documents, never inside a surrogate pair', async () => {
		const capped = embedder({ maxInputChars: 5 })
		await capped.embedMany(['abcdefgh', `abcd${'😀'}`])
		await capped.embedQuery('0123456789')
		expect(doEmbed.mock.calls.map(([call]) => call.values)).toEqual([
			['abcde', 'abcd'],
			['01234']
		])
	})

	test('maxInputBytes cuts by UTF-8 bytes, never inside a character', async () => {
		await embedder({ maxInputBytes: 8 }).embedMany([
			'abcdefghij',
			'æøåæøå',
			'åbn'
		])
		expect(doEmbed.mock.calls[0]?.[0].values).toEqual([
			'abcdefgh',
			'æøåæ',
			'åbn'
		])
	})

	test('a query differing only past the cap shares the cached vector', async () => {
		const capped = embedder({ maxInputChars: 4 })
		await capped.embedQuery('same tail one')
		expect(capped.hasCachedQuery('same tail two')).toBe(true)
		expect((await capped.embedQuery('same tail two')).cached).toBe(true)
		expect(doEmbed).toHaveBeenCalledTimes(1)
	})
})

describe('batchTokenBudget', () => {
	test('closes a batch by count or by estimated tokens, whichever comes first', async () => {
		const short = Array.from({ length: 5 }, (_, n) => `n${n}`)
		// 30 characters at 3 per token is 10 tokens each: after 4 short ones fill
		// a batch by count, `n4` (1 token) and two long ones fill the next.
		const long = Array.from({ length: 5 }, () => 'x'.repeat(30))
		const vectors = await embedder({
			batchSize: 4,
			batchTokenBudget: { tokens: 25 }
		}).embedMany([...short, ...long])
		expect(vectors).toHaveLength(10)
		expect(doEmbed.mock.calls.map(([call]) => call.values.length)).toEqual([
			4, 3, 2, 1
		])
	})

	test('charsPerToken changes the estimate, and one input over budget goes alone', async () => {
		const values = ['x'.repeat(20), 'x'.repeat(20), 'x'.repeat(80)]
		const batchSizes = () =>
			doEmbed.mock.calls.map(([call]) => call.values.length)

		// At 4 characters a token the two short inputs are 5 tokens each and fit
		// 10 together; the long one is over budget on its own.
		await embedder({
			batchTokenBudget: { tokens: 10, charsPerToken: 4 }
		}).embedMany(values)
		expect(batchSizes()).toEqual([2, 1])

		// At the default 3 they are 7 each, so each goes alone.
		doEmbed.mockClear()
		await embedder({ batchTokenBudget: { tokens: 10 } }).embedMany(values)
		expect(batchSizes()).toEqual([1, 1, 1])
	})
})

describe('onRejectedInput', () => {
	const rejected = () =>
		new APICallError({
			message: 'Invalid input',
			url: 'https://api.example.com/v1/embeddings',
			requestBodyValues: {},
			statusCode: 400
		})
	const pickyEmbed = mock(async ({ values }: { values: string[] }) => {
		if (values.some((value) => value.startsWith('unreadable'))) throw rejected()
		return {
			embeddings: values.map((value) => [value.length]),
			usage: { tokens: values.length },
			warnings: []
		}
	})
	const pickyModel = new MockEmbeddingModelV4({
		modelId: 'picky',
		maxEmbeddingsPerCall: 100,
		doEmbed: pickyEmbed as never
	})
	const sent = () => pickyEmbed.mock.calls.map(([call]) => call.values)

	beforeEach(() => pickyEmbed.mockClear())

	test('throws by default, failing the whole call', async () => {
		await expect(
			createEmbedder({ model: pickyModel }).embedMany(['one', 'unreadable'])
		).rejects.toThrow('Invalid input')
	})

	test("'null' halves the batch down to the input at fault and gives only it null", async () => {
		const logged: string[] = []
		const vectors = await createEmbedder({
			model: pickyModel,
			onRejectedInput: { kind: 'null' },
			logger: { info: () => {}, warn: (message) => logged.push(message) }
		}).embedMany(['one', 'two', 'unreadable', 'four'])
		expect(vectors).toEqual([[3], [3], null, [4]])
		expect(sent()).toEqual([
			['one', 'two', 'unreadable', 'four'],
			['one', 'two'],
			['unreadable', 'four'],
			['unreadable'],
			['four']
		])
		expect(logged).toEqual(['Embedding input rejected'])
	})

	test('retryChars tries the rejected input once more, cut short, before null', async () => {
		const vectors = await createEmbedder({
			model: pickyModel,
			onRejectedInput: { kind: 'null', retryChars: 12 }
		}).embedMany(['one', `unreadable ${'z'.repeat(50)}`])
		expect(vectors).toEqual([[3], null])
		expect(sent().map((values) => values.map((value) => value.length))).toEqual(
			[[3, 61], [3], [61], [12]]
		)
	})

	test('a cut input the model accepts gets its vector', async () => {
		const longReject = mock(async ({ values }: { values: string[] }) => {
			if (values.some((value) => value.length > 10)) throw rejected()
			return {
				embeddings: values.map((value) => [value.length]),
				usage: { tokens: values.length },
				warnings: []
			}
		})
		const vectors = await createEmbedder({
			model: new MockEmbeddingModelV4({ doEmbed: longReject as never }),
			onRejectedInput: { kind: 'null', retryChars: 10 }
		}).embedMany(['x'.repeat(40)])
		expect(vectors).toEqual([[10]])
	})

	test('a 400 about the request, not the text, throws at once', async () => {
		const unsupported = mock(async () => {
			throw new APICallError({
				message: 'This model does not support specifying dimensions.',
				url: 'https://api.example.com/v1/embeddings',
				requestBodyValues: {},
				statusCode: 400
			})
		})
		const call = createEmbedder({
			model: new MockEmbeddingModelV4({ doEmbed: unsupported as never }),
			onRejectedInput: { kind: 'null' }
		}).embedMany(['one', 'two', 'three', 'four'])

		await expect(call).rejects.toThrow('does not support specifying dimensions')
		expect(unsupported).toHaveBeenCalledTimes(1)
	})

	test('isRejectedInput decides which errors split the batch', async () => {
		const vectors = await createEmbedder({
			model: pickyModel,
			onRejectedInput: { kind: 'null' },
			isRejectedInput: (error) =>
				APICallError.isInstance(error) && error.message === 'Invalid input'
		}).embedMany(['one', 'unreadable'])
		expect(vectors).toEqual([[3], null])

		await expect(
			createEmbedder({
				model: pickyModel,
				onRejectedInput: { kind: 'null' },
				isRejectedInput: () => false
			}).embedMany(['one', 'unreadable'])
		).rejects.toThrow('Invalid input')
	})

	test('a batch whose every input is rejected throws its error, while a lone input gets null', async () => {
		const call = createEmbedder({
			model: pickyModel,
			onRejectedInput: { kind: 'null' }
		}).embedMany(['unreadable 1', 'unreadable 2', 'unreadable 3'])
		await expect(call).rejects.toThrow('Invalid input')

		const lone = await createEmbedder({
			model: pickyModel,
			batchSize: 1,
			onRejectedInput: { kind: 'null' }
		}).embedMany(['unreadable', 'one'])
		expect(lone).toEqual([null, [3]])
	})

	test('other failures still throw, so the job retries', async () => {
		const down = new MockEmbeddingModelV4({
			doEmbed: async () => {
				throw new APICallError({
					message: 'Bad key',
					url: 'https://api.example.com/v1/embeddings',
					requestBodyValues: {},
					statusCode: 401
				})
			}
		})
		await expect(
			createEmbedder({
				model: down,
				onRejectedInput: { kind: 'null' }
			}).embedMany(['a note'])
		).rejects.toThrow('Bad key')
	})
})

describe('embedQuery timing', () => {
	type Pending = {
		value: string
		signal: AbortSignal | undefined
		answer: (embedding?: number[]) => void
		fail: (error: unknown) => void
	}
	const pending: Pending[] = []
	/** A model that answers when the test says; like `fetch`, it fails once aborted, unless `deaf`. */
	const pendingModel = (deaf = false) =>
		new MockEmbeddingModelV4({
			modelId: 'slow',
			doEmbed: (({
				values,
				abortSignal
			}: {
				values: string[]
				abortSignal?: AbortSignal
			}) =>
				new Promise((resolve, reject) => {
					if (!deaf) {
						abortSignal?.addEventListener(
							'abort',
							() => reject(abortSignal.reason),
							{ once: true }
						)
					}
					pending.push({
						value: values[0] ?? '',
						signal: abortSignal,
						answer: (embedding = [pending.length, 0.5]) =>
							resolve({
								embeddings: [embedding],
								usage: { tokens: 4 },
								warnings: []
							}),
						fail: reject
					})
				})) as never
		})
	const slowModel = pendingModel()
	/** Lets the embedder's awaits (shared cache read, the AI SDK's own) run. */
	async function settle() {
		for (let turn = 0; turn < 50; turn++) await Promise.resolve()
	}
	const store = new Map<string, string>()
	const slow = (options: Partial<EmbedderOptions<string>> = {}) =>
		createEmbedder<string>({
			model: slowModel,
			cache: {
				get: async (key) => store.get(key) ?? null,
				set: async (key, value) => store.set(key, value)
			},
			usage: (entry) => usage.push(entry),
			...options
		})

	beforeEach(() => {
		jest.useFakeTimers()
		pending.length = 0
		store.clear()
	})
	afterEach(() => jest.useRealTimers())

	test('budgetMs resolves null in time, while the request runs on and fills both caches', async () => {
		const queries = slow()
		const first = queries.embedQuery('late answer', 'org_1', { budgetMs: 450 })
		await settle()
		jest.advanceTimersByTime(450)
		expect(await first).toBeNull()
		expect(pending).toHaveLength(1)
		expect(queries.hasCachedQuery('late answer')).toBe(true)

		pending[0]?.answer()
		await settle()
		expect(store.size).toBe(1)
		expect(usage).toEqual([{ tokens: 4, modelId: 'slow', context: 'org_1' }])

		const second = await queries.embedQuery('late answer', 'org_1', {
			budgetMs: 450
		})
		expect(second).toEqual({ embedding: [1, 0.5], tokens: 0, cached: true })
		expect(pending).toHaveLength(1)
	})

	test('budgetMs gives null for a failed request, and the next call asks again', async () => {
		const queries = slow()
		const first = queries.embedQuery('fails', undefined, { budgetMs: 450 })
		await settle()
		pending[0]?.fail(new Error('socket hang up'))
		expect(await first).toBeNull()
		void queries.embedQuery('fails', undefined, { budgetMs: 450 })
		await settle()
		expect(pending).toHaveLength(2)
	})

	test('without budgetMs a slow query still waits for its vector', async () => {
		const result = slow().embedQuery('patient')
		await settle()
		jest.advanceTimersByTime(60_000)
		pending[0]?.answer()
		expect(await result).toMatchObject({ embedding: [1, 0.5], cached: false })
	})

	test('hedgeAfterMs sends a second request only once the first is that late', async () => {
		const result = slow().embedQuery('hedged', undefined, {
			budgetMs: 450,
			hedgeAfterMs: 200
		})
		await settle()
		jest.advanceTimersByTime(199)
		await settle()
		expect(pending).toHaveLength(1)
		jest.advanceTimersByTime(1)
		await settle()
		expect(pending).toHaveLength(2)

		pending[1]?.answer()
		expect(await result).toMatchObject({ embedding: [2, 0.5], cached: false })
		expect(pending[0]?.signal?.aborted).toBe(true)
	})

	test('queryTimeoutMs fails a request the model never ends, and the next call asks again', async () => {
		const queries = slow({ model: pendingModel(true), queryTimeoutMs: 1_000 })
		const first = queries.embedQuery('stuck')
		await settle()
		jest.advanceTimersByTime(1_000)
		await expect(first).rejects.toThrow('timed out after 1000ms')
		expect(pending[0]?.signal?.aborted).toBe(true)

		void queries.embedQuery('stuck').catch(() => {})
		await settle()
		expect(pending).toHaveLength(2)
	})

	test('a hedged answer of the wrong size does not win over the valid one', async () => {
		const result = slow({ dimensions: 2 }).embedQuery('hedged', undefined, {
			hedgeAfterMs: 200
		})
		await settle()
		jest.advanceTimersByTime(200)
		await settle()
		expect(pending).toHaveLength(2)

		pending[0]?.answer([0.1, 0.2, 0.3])
		await settle()
		pending[1]?.answer([0.4, 0.5])
		expect(await result).toMatchObject({ embedding: [0.4, 0.5] })
	})

	test('onRequest times each query request, the hedged one too', async () => {
		const requests: EmbeddingRequest<string>[] = []
		const queries = slow({ onRequest: (request) => requests.push(request) })

		const plain = queries.embedQuery('timed', 'org_1')
		await settle()
		jest.advanceTimersByTime(120)
		pending[0]?.answer()
		await plain
		expect(requests).toEqual([
			{
				kind: 'query',
				inputs: ['timed'],
				ms: 120,
				attempt: 1,
				context: 'org_1'
			}
		])

		requests.length = 0
		const hedged = queries.embedQuery('hedged', 'org_1', { hedgeAfterMs: 200 })
		await settle()
		jest.advanceTimersByTime(200)
		await settle()
		jest.advanceTimersByTime(50)
		pending[2]?.answer()
		await hedged
		await settle()
		expect(requests).toMatchObject([
			{ inputs: ['hedged'], ms: 50, attempt: 2 },
			{ inputs: ['hedged'], ms: 250, attempt: 1, error: expect.anything() }
		])
		expect(requests[0]).not.toHaveProperty('error')
	})

	test('onRequest gets the error of a failed query', async () => {
		const requests: EmbeddingRequest<string>[] = []
		const result = slow({
			onRequest: (request) => requests.push(request)
		}).embedQuery('fails')
		await settle()
		jest.advanceTimersByTime(30)
		pending[0]?.fail(new Error('socket hang up'))
		await expect(result).rejects.toThrow('socket hang up')
		expect(requests).toMatchObject([
			{ kind: 'query', ms: 30, attempt: 1, error: new Error('socket hang up') }
		])
	})

	test('a first request answering before hedgeAfterMs sends no second', async () => {
		const result = slow().embedQuery('quick', undefined, { hedgeAfterMs: 200 })
		await settle()
		jest.advanceTimersByTime(150)
		pending[0]?.answer()
		expect(await result).toMatchObject({ embedding: [1, 0.5] })
		jest.advanceTimersByTime(1_000)
		await settle()
		expect(pending).toHaveLength(1)
	})
})
