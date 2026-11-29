import { createHash } from 'node:crypto'
import {
	APICallError,
	type EmbeddingModel,
	embed,
	embedMany as aiEmbedMany,
	type TelemetryOptions
} from 'ai'
import {
	backgroundPromise,
	chunkArray,
	normalizeWhitespace,
	pMap,
	stableStringify
} from 'hanzio'
import { errorAttributes, type Logger, silentLogger } from '../models/route.js'
import { BoundedPromiseCache } from './bounded-promise-cache.js'

/** Provider-specific options passed through to AI SDK `embed` and `embedMany` (e.g. `{ openai: { dimensions: 1024 } }`). */
export type EmbeddingProviderOptions = Parameters<
	typeof embed
>[0]['providerOptions']

const FLOAT32_CACHE_PREFIX = 'f32:'

function encodeVector(vector: readonly number[]): string {
	const floats = Float32Array.from(vector)
	return (
		FLOAT32_CACHE_PREFIX +
		Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString(
			'base64'
		)
	)
}

function decodeVector(raw: string): number[] | null {
	if (raw.startsWith(FLOAT32_CACHE_PREFIX)) {
		const buf = Buffer.from(raw.slice(FLOAT32_CACHE_PREFIX.length), 'base64')
		if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null
		const copy = new Uint8Array(buf.byteLength)
		copy.set(buf)
		return Array.from(new Float32Array(copy.buffer))
	}
	const parsed: unknown = JSON.parse(raw)
	return Array.isArray(parsed) &&
		parsed.length > 0 &&
		parsed.every((value) => typeof value === 'number')
		? (parsed as number[])
		: null
}

/** A shared cache for query embeddings; Redis `get`/`setex` fit as they are. */
export type EmbeddingCache = {
	get: (key: string) => Promise<string | null>
	set: (key: string, value: string, ttlSeconds: number) => Promise<unknown>
}

/** Tokens an embedding call used, with the caller's context. */
export type EmbeddingUsage<TContext> = {
	tokens: number
	modelId: string
	context: TContext | undefined
}

/** One request to the provider, timed from sending to its answer or failure. */
export type EmbeddingRequest<TContext> = {
	kind: 'query' | 'documents'
	/** The inputs sent, after the caps. */
	inputs: string[]
	/** The AI SDK's retries included. */
	ms: number
	/** 1, or 2 for a query's hedged second request. */
	attempt: number
	context: TContext | undefined
	/** Why it failed: the provider's error, an abort (a hedge that lost, a timeout) or a refused vector. */
	error?: unknown
}

const SHARED_TTL_SECONDS = 24 * 60 * 60
const MEMORY_TTL_MS = 5 * 60 * 1000
const MEMORY_MAX_ENTRIES = 500
const PREWARM_QUERY = 'warmup'

function modelIdOf(model: EmbeddingModel) {
	return typeof model === 'string' ? model : model.modelId
}

/** Case and whitespace do not change what a search query means. */
export function queryEmbeddingCacheKey(
	modelId: string,
	query: string,
	prefix = 'qemb',
	variant?: string
) {
	const normalized = normalizeWhitespace(query.toLowerCase())
	const digest = createHash('sha256')
		.update(
			variant
				? `${modelId}:${variant}:${normalized}`
				: `${modelId}:${normalized}`
		)
		.digest('hex')
	return `${prefix}:${digest}`
}

/**
 * What `embedMany` does when the provider rejects a batch's input (HTTP 400:
 * too many tokens, text it can't read). One bad input fails its whole batch.
 */
export type RejectedInputPolicy =
	| 'throw'
	| {
			/**
			 * Split the batch in halves down to the input at fault, and give that
			 * input `null`, so the rest of the batch still gets its vectors. When
			 * every input of a batch of more than one comes back rejected, the
			 * batch's own error is thrown instead: the request, not the text, is
			 * wrong.
			 */
			kind: 'null'
			/** Try a rejected input once more, cut to this many characters, before giving it `null`. */
			retryChars?: number
	  }

/** A vector from `embedMany`; `null` marks an input the model rejected under `onRejectedInput: { kind: 'null' }`. */
export type EmbedManyVector<TRejected extends RejectedInputPolicy> =
	TRejected extends 'throw' ? number[] : number[] | null

/** One finished `embedMany` batch. */
export type EmbedManyBatch<TRejected extends RejectedInputPolicy = 'throw'> = {
	/** Where the batch's inputs sit in `values`. */
	indexes: number[]
	/** The batch's inputs as passed to `embedMany`, before the caps. */
	values: string[]
	embeddings: EmbedManyVector<TRejected>[]
}

export type EmbedManyOptions<TRejected extends RejectedInputPolicy = 'throw'> =
	{
		abortSignal?: AbortSignal
		/**
		 * Called as each batch finishes, so an indexer can save batch by batch.
		 * Awaited before the batch counts as done, so saves share `concurrency`;
		 * a save that throws fails the call.
		 */
		onBatch?: (batch: EmbedManyBatch<TRejected>) => void | Promise<void>
	}

export type EmbedderOptions<
	TContext,
	TRejected extends RejectedInputPolicy = 'throw'
> = {
	model: EmbeddingModel
	/** Shared query cache (Redis), kept 24 hours. */
	cache?: EmbeddingCache
	/** Prefix of the shared cache keys. */
	cachePrefix?: string
	/** Tokens per call that reached the provider; cache hits cost none. */
	usage?: (usage: EmbeddingUsage<TContext>) => void
	/** Every vector must have this length. */
	dimensions?: number
	/** Provider-specific options passed to `embed`/`embedMany` (e.g. `{ openai: { dimensions: 1024 } }`). */
	providerOptions?: EmbeddingProviderOptions
	/** Inputs per `embedMany` request. Default 100. */
	batchSize?: number
	/** `embedMany` requests in flight at once. Default 3. */
	concurrency?: number
	/**
	 * Cut every input, query or document, to this many characters before it
	 * is sent, so one long text can't fail its batch.
	 */
	maxInputChars?: number
	/**
	 * Cut every input to this many UTF-8 bytes, never inside a character. A
	 * token covers at least one byte, so this caps tokens in every language,
	 * where a character cap does not.
	 */
	maxInputBytes?: number
	/**
	 * Also close an `embedMany` batch once its estimated tokens would pass
	 * `tokens` (the provider's per-request cap, with room to spare). Tokens are
	 * estimated as characters / `charsPerToken`, default 3: prose runs about 4
	 * characters a token, code nearer 3.
	 */
	batchTokenBudget?: { tokens: number; charsPerToken?: number }
	/** Default `'throw'`. */
	onRejectedInput?: TRejected
	/**
	 * With `onRejectedInput: { kind: 'null' }`, whether an error says the
	 * provider rejected the input text, which is worth splitting the batch
	 * for. Anything else, such as a 400 for an unsupported `dimensions`,
	 * throws at once. Default `isRejectedEmbeddingInput`.
	 */
	isRejectedInput?: (error: unknown) => boolean
	/**
	 * AI SDK telemetry for every call. Unset, the AI SDK's defaults apply:
	 * traced when a telemetry integration is registered, inputs and outputs
	 * recorded. `{ recordInputs: false, recordOutputs: false }` keeps
	 * customer text and vectors out of traces.
	 */
	telemetry?: TelemetryOptions
	/**
	 * Abort a query's provider request (both attempts, when hedged) after this
	 * long, and fail it then even when the model ignores the abort, so the
	 * next call asks again. Concurrent calls for one query share its request,
	 * so one that never answers would hold every later call; set this with
	 * `budgetMs`.
	 */
	queryTimeoutMs?: number
	/**
	 * Retries of a query's request after a retryable failure (a 429 or 5xx),
	 * on top of the first try. Documents keep the AI SDK's own. Default 2, the
	 * AI SDK's.
	 */
	queryMaxRetries?: number
	/**
	 * Called as each provider request ends, with how long it took, so an app
	 * can log slow queries. A hook that throws is logged, not passed on.
	 */
	onRequest?: (request: EmbeddingRequest<TContext>) => void
	logger?: Logger
}

export type EmbedQueryResult = {
	embedding: number[]
	/** Tokens this call's request used; 0 on a cache hit or a shared request. */
	tokens: number
	cached: boolean
}

export type EmbedQueryOptions = {
	/**
	 * Resolve `null` when the vector isn't there within this many ms, or the
	 * request failed (logged), so the caller can go on without it. The
	 * request runs on and fills both caches, so the same query answers from
	 * memory next time.
	 */
	budgetMs?: number
	/**
	 * When the provider hasn't answered this long after the request went out,
	 * send a second one; the first answer wins and the other is aborted. Set
	 * near the request's p90, below `budgetMs`. The call that starts a query's
	 * request decides whether it hedges.
	 */
	hedgeAfterMs?: number
}

const textEncoder = new TextEncoder()

/** The first `max` characters, without splitting a surrogate pair. */
function cutChars(value: string, max: number) {
	if (value.length <= max) return value
	const last = value.charCodeAt(max - 1)
	return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

/** The longest prefix of `value` that fits `max` UTF-8 bytes, never inside a character. */
function cutBytes(value: string, max: number) {
	// One UTF-16 code unit is at most 3 bytes.
	if (value.length * 3 <= max) return value
	const { read } = textEncoder.encodeInto(value, new Uint8Array(max))
	return value.slice(0, read)
}

/** What a provider's 400 says when the input text, not the request, is at fault. */
const INPUT_PROBLEM =
	/\binput|token|context.length|too (long|large|many)|exceed/i

/**
 * Whether an embedding error is the provider rejecting the input text: an
 * HTTP 400 whose message or body speaks of the input, its tokens or its
 * length. A 400 about the request (an unsupported `dimensions`, an unknown
 * parameter) is not.
 */
export function isRejectedEmbeddingInput(error: unknown): boolean {
	// A 400 after retried failures arrives as the AI SDK's RetryError.
	const cause =
		error instanceof Error && 'lastError' in error ? error.lastError : error
	if (!APICallError.isInstance(cause) || cause.statusCode !== 400) return false
	return INPUT_PROBLEM.test(`${cause.message} ${cause.responseBody ?? ''}`)
}

/** `promise`'s value, or `null` once `ms` pass first. `promise` runs on either way. */
async function withinBudget<T>(promise: Promise<T>, ms: number) {
	let timer: ReturnType<typeof setTimeout> | undefined
	const budget = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), ms)
	})
	try {
		return await Promise.race([promise, budget])
	} finally {
		clearTimeout(timer)
	}
}

/**
 * Query and document embeddings on one model. `embedQuery` is for the hot
 * path: an in-process cache in front of the shared one, and concurrent calls
 * for one query share a single request; with `budgetMs` it gives up waiting
 * without giving up the request, and with `hedgeAfterMs` it sends a second
 * request when the first is slow. `embedMany` is for indexing: batches of
 * `batchSize` (and `batchTokenBudget`) with `concurrency` requests at once,
 * and every vector checked before it is returned. Reuse one embedder per
 * model, so every call reuses the provider's connection.
 */
export function createEmbedder<
	TContext = undefined,
	const TRejected extends RejectedInputPolicy = 'throw'
>(input: EmbedderOptions<TContext, TRejected>) {
	const modelId = modelIdOf(input.model)
	const batchSize = input.batchSize ?? 100
	const concurrency = input.concurrency ?? 3
	const logger = input.logger ?? silentLogger
	const rejectedPolicy: RejectedInputPolicy = input.onRejectedInput ?? 'throw'
	const isRejectedInput = input.isRejectedInput ?? isRejectedEmbeddingInput
	const cacheVariant = input.providerOptions
		? stableStringify(input.providerOptions)
		: undefined
	const callOptions = {
		...(input.providerOptions && { providerOptions: input.providerOptions }),
		...(input.telemetry && { telemetry: input.telemetry })
	}
	const memory = new BoundedPromiseCache<string, number[]>({
		freshMs: MEMORY_TTL_MS,
		maxEntries: MEMORY_MAX_ENTRIES
	})

	function capped(value: string) {
		let result = value
		if (input.maxInputChars !== undefined) {
			result = cutChars(result, input.maxInputChars)
		}
		if (input.maxInputBytes !== undefined) {
			result = cutBytes(result, input.maxInputBytes)
		}
		return result
	}

	function queryKey(query: string) {
		return queryEmbeddingCacheKey(
			modelId,
			query,
			input.cachePrefix,
			cacheVariant
		)
	}

	function checked(vector: number[]) {
		if (
			vector.length === 0 ||
			(input.dimensions !== undefined && vector.length !== input.dimensions)
		) {
			throw new Error(
				`Embedding has ${vector.length} dimensions, expected ${input.dimensions ?? 'more than 0'}`
			)
		}
		const bad = vector.findIndex((value) => !Number.isFinite(value))
		if (bad !== -1) {
			throw new Error(`Embedding value ${bad} is not a finite number`)
		}
		return vector
	}

	function report(tokens: number, context: TContext | undefined) {
		if (tokens > 0) input.usage?.({ tokens, modelId, context })
	}

	/** `send()`, reported to `onRequest` as it ends. */
	async function timed<T>(
		request: Omit<EmbeddingRequest<TContext>, 'ms' | 'error'>,
		send: () => Promise<T>
	) {
		const { onRequest } = input
		if (!onRequest) return send()
		const started = performance.now()
		let failure: { error: unknown } | undefined
		try {
			return await send()
		} catch (error) {
			failure = { error }
			throw error
		} finally {
			try {
				onRequest({ ...request, ms: performance.now() - started, ...failure })
			} catch (error) {
				logger.warn('Embedding onRequest failed', errorAttributes(error))
			}
		}
	}

	async function readShared(key: string) {
		if (!input.cache) return null
		try {
			const raw = await input.cache.get(key)
			if (!raw) return null
			return decodeVector(raw)
		} catch (error) {
			logger.warn('Query embedding cache read failed', errorAttributes(error))
			return null
		}
	}

	/**
	 * One request, and a second once the first is `hedgeAfterMs` late; the
	 * first answer wins. Past `queryTimeoutMs` it fails, answered or not.
	 */
	async function requestQuery(
		value: string,
		hedgeAfterMs: number | undefined,
		context: TContext | undefined
	) {
		const settled = new AbortController()
		const deadline = new AbortController()
		const timeoutMs = input.queryTimeoutMs
		const timer =
			timeoutMs === undefined
				? undefined
				: setTimeout(
						() =>
							deadline.abort(
								new Error(`Query embedding timed out after ${timeoutMs}ms`)
							),
						timeoutMs
					)
		const signals = [
			...(hedgeAfterMs === undefined ? [] : [settled.signal]),
			...(timeoutMs === undefined ? [] : [deadline.signal])
		]
		// Each answer is checked before it can win, so a malformed one leaves the race to the other.
		const send = (attempt: number) =>
			timed({ kind: 'query', inputs: [value], attempt, context }, async () => {
				const result = await embed({
					model: input.model,
					value,
					...callOptions,
					...(input.queryMaxRetries !== undefined && {
						maxRetries: input.queryMaxRetries
					}),
					...(signals.length > 0 && { abortSignal: AbortSignal.any(signals) })
				})
				checked(result.embedding)
				return result
			})
		const attempts = async () => {
			const first = send(1)
			if (hedgeAfterMs === undefined) return first
			const answered = await withinBudget(
				first.then(
					() => true,
					() => true
				),
				hedgeAfterMs
			)
			if (answered) return first
			return Promise.any([first, send(2)])
		}

		const work = attempts()
		try {
			if (timeoutMs === undefined) return await work
			// The deadline holds even for a model that ignores the abort.
			return await Promise.race([
				work,
				new Promise<never>((_, reject) => {
					deadline.signal.addEventListener(
						'abort',
						() => reject(deadline.signal.reason),
						{ once: true }
					)
				})
			])
		} catch (error) {
			throw error instanceof AggregateError ? error.errors[0] : error
		} finally {
			work.catch(() => {})
			clearTimeout(timer)
			settled.abort()
		}
	}

	function embedQuery(
		value: string,
		context: TContext | undefined,
		options: { budgetMs?: never; hedgeAfterMs?: number }
	): Promise<EmbedQueryResult>
	function embedQuery(
		value: string,
		context: TContext | undefined,
		options: EmbedQueryOptions
	): Promise<EmbedQueryResult | null>
	// Last, so `ReturnType` and `Parameters` read the signature before 0.12.0.
	function embedQuery(
		value: string,
		context?: TContext
	): Promise<EmbedQueryResult>
	async function embedQuery(
		value: string,
		context?: TContext,
		options: EmbedQueryOptions = {}
	): Promise<EmbedQueryResult | null> {
		const query = capped(value)
		const key = queryKey(query)
		let tokens = 0
		let cached = true
		const loading = memory.getOrLoad(key, async () => {
			const shared = await readShared(key)
			if (shared) return shared
			cached = false
			const result = await requestQuery(query, options.hedgeAfterMs, context)
			// Reported when the request ends, even past the caller's budget.
			tokens = result.usage.tokens ?? 0
			report(tokens, context)
			const vector = result.embedding
			backgroundPromise(async () =>
				input.cache?.set(key, encodeVector(vector), SHARED_TTL_SECONDS)
			)
			return vector
		})

		if (options.budgetMs === undefined) {
			return { embedding: await loading, tokens, cached }
		}
		const embedding = await withinBudget(
			loading.catch((error: unknown) => {
				logger.warn('Query embedding failed', errorAttributes(error))
				return null
			}),
			options.budgetMs
		)
		return embedding ? { embedding, tokens, cached } : null
	}

	/** Consecutive runs of `values` that fit one request by count and estimated tokens. */
	function batchesOf(values: string[]) {
		const budget = input.batchTokenBudget
		if (!budget) return chunkArray(values, batchSize)
		const charsPerToken = budget.charsPerToken ?? 3
		const batches: string[][] = []
		let batch: string[] = []
		let tokens = 0
		for (const value of values) {
			const estimate = Math.ceil(value.length / charsPerToken)
			const full =
				batch.length === batchSize ||
				(batch.length > 0 && tokens + estimate > budget.tokens)
			if (full) {
				batches.push(batch)
				batch = []
				tokens = 0
			}
			batch.push(value)
			tokens += estimate
		}
		if (batch.length > 0) batches.push(batch)
		return batches
	}

	async function requestBatch(
		batch: string[],
		context: TContext | undefined,
		abortSignal: AbortSignal | undefined
	) {
		const request = { inputs: batch, attempt: 1, context }
		return timed({ kind: 'documents', ...request }, async () => {
			const result = await aiEmbedMany({
				model: input.model,
				values: batch,
				...callOptions,
				...(abortSignal && { abortSignal })
			})
			if (result.embeddings.length !== batch.length) {
				throw new Error(
					`Incomplete embedding batch: ${result.embeddings.length} of ${batch.length}`
				)
			}
			const embeddings = result.embeddings.map(checked)
			report(result.usage.tokens ?? 0, context)
			return embeddings
		})
	}

	/**
	 * A batch the model rejects is halved down to the input at fault, which is
	 * retried shorter, then given `null`. A whole batch (`whole`, as
	 * `embedMany` formed it) whose every input is rejected throws its error.
	 */
	async function embedBatch(
		batch: string[],
		context: TContext | undefined,
		abortSignal: AbortSignal | undefined,
		whole = false
	): Promise<(number[] | null)[]> {
		if (rejectedPolicy === 'throw') {
			return requestBatch(batch, context, abortSignal)
		}
		try {
			return await requestBatch(batch, context, abortSignal)
		} catch (error) {
			if (!isRejectedInput(error)) throw error
			if (batch.length > 1) {
				const half = Math.ceil(batch.length / 2)
				const first = await embedBatch(
					batch.slice(0, half),
					context,
					abortSignal
				)
				const second = await embedBatch(batch.slice(half), context, abortSignal)
				const vectors = [...first, ...second]
				if (whole && vectors.every((vector) => vector === null)) throw error
				return vectors
			}
			const [value = ''] = batch
			const { retryChars } = rejectedPolicy
			if (retryChars !== undefined && value.length > retryChars) {
				return embedBatch([cutChars(value, retryChars)], context, abortSignal)
			}
			logger.warn('Embedding input rejected', {
				input_chars: value.length,
				...errorAttributes(error)
			})
			return [null]
		}
	}

	async function embedMany(
		values: readonly string[],
		context?: TContext,
		options: EmbedManyOptions<TRejected> = {}
	): Promise<EmbedManyVector<TRejected>[]> {
		const { abortSignal, onBatch } = options
		const batches = batchesOf(values.map(capped))
		const starts: number[] = []
		let start = 0
		for (const batch of batches) {
			starts.push(start)
			start += batch.length
		}
		const results = await pMap(
			batches,
			async (batch, index) => {
				const embeddings = (await embedBatch(
					batch,
					context,
					abortSignal,
					true
				)) as EmbedManyVector<TRejected>[]
				if (onBatch) {
					const first = starts[index] ?? 0
					const indexes = batch.map((_, offset) => first + offset)
					await onBatch({
						indexes,
						values: indexes.map((at) => values[at] ?? ''),
						embeddings
					})
				}
				return embeddings
			},
			{ concurrency }
		)
		return results.flat()
	}

	/** Best-effort connection warm, so the first real query skips the handshake. */
	async function prewarm() {
		try {
			await embedQuery(PREWARM_QUERY)
		} catch (error) {
			logger.warn('Embedding connection prewarm failed', errorAttributes(error))
		}
	}

	return {
		modelId,
		embedQuery,
		embedMany,
		prewarm,
		/**
		 * Whether `embedQuery(value)` answers from this process, without
		 * waiting on the shared cache or the provider: a remembered vector or
		 * a request already in flight.
		 */
		hasCachedQuery: (value: string) => memory.has(queryKey(capped(value))),
		/** Drops the in-process query cache. */
		clearCache: () => memory.clear()
	}
}

export type Embedder<
	TContext = undefined,
	TRejected extends RejectedInputPolicy = 'throw'
> = ReturnType<typeof createEmbedder<TContext, TRejected>>
