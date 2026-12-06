/**
 * One definition per agent tool: the Mastra tool itself (made here with
 * `createTool`'s options, or made elsewhere, such as by orpc-fn's
 * `createMastraTool`) and what the chat knows about it: its tier, its card,
 * the data a write invalidates, the inputs the turn fills in from the request
 * context instead of the model, and the compact text the model reads. The
 * turn's tool set and the client's manifest both derive from these.
 */

import type { RequestContext } from '@mastra/core/request-context'
import { createTool, type Tool } from '@mastra/core/tools'
import { omit, stableStringify } from 'hanzio'

import { dryRunResult, isDryRun, isDryRunResult } from './dryRun.js'
import { compactToolInputSchema, withHiddenInputs } from './toolInputSchema.js'

type CreateToolOptions = Parameters<typeof createTool>[0]

// biome-ignore lint/suspicious/noExplicitAny: any Mastra tool, whatever its schemas.
type AnyTool = Tool<any, any, any, any, any, any, any>

/**
 * A tier: `read` runs at once and in an eval run too, `write` runs at once
 * and answers with the dry-run marker in an eval run, `approval` waits for
 * the user's approval. Every tier but `read` runs dry in an eval. Apps may
 * add their own, such as `page` for a page action (`clientActionToolSet`).
 */
export type ToolTier = 'read' | 'write' | 'approval' | (string & {})

/** Where the tool runs: on the server, or without `execute` in the client (`addToolOutput`). */
export type ToolKind = 'server' | 'client'

/**
 * An error whose message the model may read as it is: input the tool cannot
 * act on, a missing permission. With `maskErrors`, every other error a tool
 * throws reaches the model as one fixed sentence.
 */
export class ToolRefusal extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'ToolRefusal'
	}
}

/** What the model reads for a masked error, unless the definition says otherwise. */
export const TOOL_ERROR_SENTENCE =
	'The tool failed for a reason on our side. Do not retry it; tell the user it did not work.'

/** What `maskErrors` does with an error that is not a `ToolRefusal`. */
export interface ToolErrorMasking {
	/** What the model reads instead. Default `TOOL_ERROR_SENTENCE`. */
	readonly sentence?: string
	/**
	 * Treats matching errors as user-facing refusals (their message reaches the
	 * model as-is), e.g. for `orpc-fn` tools that already throw formatted
	 * refusals as plain `Error`s.
	 */
	readonly isRefusal?: (error: unknown) => boolean
	/** The error the model does not see, for the log. */
	readonly onError?: (
		error: unknown,
		event: { readonly tool: string; readonly requestContext?: RequestContext }
	) => void
}

export interface ToolDefinition<
	TTier extends ToolTier = ToolTier,
	TCard extends string = string
> {
	/** The tool, or `createTool`'s options for it. */
	readonly tool: AnyTool | CreateToolOptions
	readonly tier: TTier
	/** How the client draws the result. Default `generic`. */
	readonly card?: TCard
	/** Data namespaces a write changes, which the client refetches. */
	readonly invalidates?: readonly string[]
	/**
	 * Inputs the model never sees, filled in from the run's request context:
	 * the value replaces anything the model sent. A value of undefined leaves
	 * the input out.
	 */
	readonly hiddenInputs?: Readonly<
		Record<string, (requestContext: RequestContext) => unknown>
	>
	/** The compact text the model reads instead of the full result; the client still gets the result. */
	readonly toModelOutput?: (output: never) => unknown
	/**
	 * For `tier: 'read'` tools: memoizes identical calls within the same turn's
	 * `requestContext` so repeated lookups avoid duplicate DB/API round trips.
	 * Automatically invalidated if any non-read tool runs in the same turn.
	 */
	readonly memoizePerTurn?: boolean
	/**
	 * Hides what the tool's errors say from the model, the stored thread and
	 * the client: a `ToolRefusal`'s message and an abort pass through, any
	 * other error becomes one fixed sentence. `true` uses the defaults.
	 */
	readonly maskErrors?: boolean | ToolErrorMasking
}

export interface DefinedTool<
	TTier extends ToolTier = ToolTier,
	TCard extends string = string
> {
	/** The name the model, the stream and the manifest know the tool by. */
	readonly name: string
	readonly tool: AnyTool
	readonly kind: ToolKind
	readonly tier: TTier
	readonly card: TCard | 'generic'
	readonly invalidates: readonly string[]
}

/** Per-turn read-tool result cache scoped to a requestContext; auto-invalidated on any write tool call. */
const turnReadCache = new WeakMap<object, Map<string, Promise<unknown>>>()

/**
 * Declares one tool. Tier `approval` asks for approval before `execute`
 * runs; a tool without `execute` is a client tool. In a dry run
 * (`markDryRun`) a tool of any tier but `read` answers with a marker.
 */
export function defineTool<
	const TTier extends ToolTier,
	const TCard extends string = 'generic'
>(definition: ToolDefinition<TTier, TCard>): DefinedTool<TTier, TCard> {
	const base = isTool(definition.tool)
		? definition.tool
		: createTool(definition.tool)
	const hidden = definition.hiddenInputs ?? {}
	const hiddenNames = Object.keys(hidden)
	// Mastra's tool validates its input before it calls the function it wraps.
	// With hidden inputs that second pass is the only check of the filled
	// values, so it stays; without them the outer tool already validated the
	// same input, so the function the options name runs directly.
	const baseExecute =
		hiddenNames.length === 0 && !isTool(definition.tool)
			? definition.tool.execute
			: base.execute
	const toModelOutput = definition.toModelOutput
	// Only a read is safe to run in an eval's dry run.
	const honoursDryRun = definition.tier !== 'read'
	const memoizesReads =
		definition.tier === 'read' && definition.memoizePerTurn === true
	const masking =
		definition.maskErrors === true ? {} : definition.maskErrors || undefined
	const run = (
		input: unknown,
		context: { requestContext?: RequestContext }
	) => {
		if (honoursDryRun && isDryRun(context?.requestContext)) {
			return dryRunResult(base.id)
		}

		const requestContext = context?.requestContext
		if (honoursDryRun && requestContext) {
			// Any non-read tool invalidates memoized read results in the same turn.
			turnReadCache.delete(requestContext)
		}

		const filled = fillHiddenInputs(input, hidden, requestContext)
		const execute = () => baseExecute!(filled, context as never)

		if (memoizesReads && requestContext) {
			let cache = turnReadCache.get(requestContext)
			if (!cache) {
				cache = new Map()
				turnReadCache.set(requestContext, cache)
			}
			const cacheKey = `${base.id}\0${stableStringify(filled)}`
			const cached = cache.get(cacheKey)
			if (cached) return cached

			const pending = Promise.resolve().then(execute)
			cache.set(cacheKey, pending)
			pending.catch(() => {
				if (cache?.get(cacheKey) === pending) cache.delete(cacheKey)
			})
			return pending
		}

		return execute()
	}

	const compactInputSchema =
		base.inputSchema && compactToolInputSchema(base.inputSchema)
	const nextInputSchema =
		compactInputSchema && hiddenNames.length > 0
			? withHiddenInputs(compactInputSchema, hiddenNames)
			: compactInputSchema

	const tool = createTool({
		...(base as CreateToolOptions),
		...(nextInputSchema && { inputSchema: nextInputSchema }),
		requireApproval:
			definition.tier === 'approval' || base.requireApproval === true,
		...(baseExecute && {
			execute: masking
				? async (
						input: unknown,
						context: {
							requestContext?: RequestContext
							abortSignal?: AbortSignal
						}
					) => {
						try {
							return await run(input, context)
						} catch (error) {
							throw maskedError(error, base.id, context, masking)
						}
					}
				: run
		}),
		...(toModelOutput && {
			toModelOutput: (output: unknown) => {
				if (isDryRunResult(output)) {
					return { type: 'text', value: JSON.stringify(output) }
				}

				const text = toModelOutput(output as never)
				return typeof text === 'string' ? { type: 'text', value: text } : text
			}
		})
	} as CreateToolOptions) as AnyTool

	return {
		name: tool.id,
		tool,
		kind: baseExecute ? 'server' : 'client',
		tier: definition.tier,
		card: definition.card ?? 'generic',
		invalidates: definition.invalidates ?? []
	}
}

function maskedError(
	error: unknown,
	tool: string,
	context:
		{ requestContext?: RequestContext; abortSignal?: AbortSignal } | undefined,
	masking: ToolErrorMasking
): unknown {
	const aborted =
		context?.abortSignal?.aborted === true ||
		(error instanceof Error && error.name === 'AbortError')

	if (error instanceof ToolRefusal || aborted || masking.isRefusal?.(error)) {
		return error
	}

	masking.onError?.(error, {
		tool,
		...(context?.requestContext && { requestContext: context.requestContext })
	})

	return new ToolRefusal(masking.sentence ?? TOOL_ERROR_SENTENCE, {
		cause: error
	})
}

/** The Mastra tools of the definitions by name, and each one's tier, for a turn plan. */
export function toToolSet(definitions: readonly DefinedTool[]): {
	readonly tools: Record<string, AnyTool>
	readonly toolTiers: Record<string, string>
} {
	return {
		tools: Object.fromEntries(
			definitions.map((definition) => [definition.name, definition.tool])
		),
		toolTiers: Object.fromEntries(
			definitions.map((definition) => [definition.name, definition.tier])
		)
	}
}

/** A name with every `.` as `_`, as `toToolName` returns it. */
export type ToolName<T extends string> = T extends `${infer Head}.${infer Tail}`
	? `${Head}_${ToolName<Tail>}`
	: T

/** `budget.getBudget` becomes `budget_getBudget`, a name every provider accepts, in its type too. */
export function toToolName<const T extends string>(name: T): ToolName<T> {
	return name.replaceAll('.', '_') as ToolName<T>
}

function fillHiddenInputs(
	input: unknown,
	hidden: Readonly<Record<string, (requestContext: RequestContext) => unknown>>,
	requestContext: RequestContext | undefined
): unknown {
	const names = Object.keys(hidden)

	if (names.length === 0) return input

	if (!requestContext) {
		throw new Error('A tool with hidden inputs ran without a request context.')
	}

	const visible = omit((input ?? {}) as Record<string, unknown>, names)
	const filled = Object.fromEntries(
		names.flatMap((name) => {
			const value = hidden[name]?.(requestContext)

			return value === undefined ? [] : [[name, value]]
		})
	)

	return { ...visible, ...filled }
}

/** `createTool`'s options are a plain object; a tool is a class instance, from whichever copy of Mastra made it. */
function isTool(value: AnyTool | CreateToolOptions): value is AnyTool {
	return Object.getPrototypeOf(value) !== Object.prototype
}
