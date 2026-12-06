/**
 * The Mastra-native path: `runEvals`, datasets and experiments are Mastra's;
 * this is the glue apps wrote around them. Reading a scorer run, datasets
 * kept equal to a case file by `externalId`, and chat turns copied into a
 * dataset with their tool results as mocks.
 */
import type { MastraDBMessage } from '@mastra/core/agent'
import type {
	Dataset,
	ToolMockMatcher,
	ToolMockResolution
} from '@mastra/core/datasets'
import type { MastraScorer, ScorerRunInputForAgent } from '@mastra/core/evals'
import type { Mastra } from '@mastra/core/mastra'
import type {
	DatasetItem,
	DatasetItemPayload,
	DatasetItemToolMock
} from '@mastra/core/storage'
import { isRecord, stableStringify, typedSwitch } from 'hanzio'
import type { EvalToolCall, EvalTrace } from './case.js'

/** The scorer type `runEvals` and experiments take. */
// biome-ignore lint/suspicious/noExplicitAny: runEvals and experiments take MastraScorer<any, any, any, any>, which a narrower scorer type does not satisfy
export type EvalScorer = MastraScorer<string, any, any, any>

/** The part of a Mastra agent scorer run the helpers read. */
export type ScorerRun = {
	input?: ScorerRunInputForAgent
	output: readonly MastraDBMessage[]
	groundTruth?: unknown
	requestContext?: unknown
}

type MessagePart = MastraDBMessage['content']['parts'][number]
type ToolInvocationPart = Extract<MessagePart, { type: 'tool-invocation' }>

export type RunToolResult = {
	toolName: string
	input: unknown
	output: unknown
	/** The text the model saw (`providerMetadata.mastra.modelOutput`), else the output as JSON. */
	displayText: string
	/** The call failed: it threw, or the run ended before it had a result. A call that waits for the user is not one. */
	isError: boolean
	/**
	 * The call waits for the user's approval, or suspended its run until the
	 * user resumes it. An eval never answers, so the run ends on it: it is the
	 * answer's proposal, not a failure.
	 */
	isWaiting: boolean
}

/**
 * The run's messages, each once. A follow-up turn's output repeats the earlier
 * turns' messages; each keeps the place it first appeared, with its latest copy.
 */
function uniqueMessages(output: readonly MastraDBMessage[]) {
	return [...new Map(output.map((message) => [message.id, message])).values()]
}

/**
 * An answer's text as `@mastra/evals` reads it (`extractAgentResponseMessages`):
 * the stored text, else its last text part. Read here so the evals entry
 * loads without that optional peer.
 */
function answerText(message: MastraDBMessage): string {
	const { content } = message

	if (typeof content.content === 'string' && content.content !== '') {
		return content.content
	}

	const texts = content.parts.flatMap((part) =>
		part.type === 'text' ? [part.text] : []
	)

	return texts.at(-1) ?? ''
}

function textOf(value: unknown): string {
	if (typeof value === 'string') return value
	const text = isRecord(value) ? value.value : undefined
	return typeof text === 'string' ? text : JSON.stringify(value)
}

/**
 * The ids of the calls a message left waiting for the user: Mastra lists
 * them in the metadata of the message that made them.
 */
function waitingCallIds(message: MastraDBMessage): string[] {
	const { metadata } = message.content
	return [metadata?.pendingToolApprovals, metadata?.suspendedTools]
		.filter(isRecord)
		.flatMap((calls) => Object.values(calls))
		.flatMap((call) =>
			isRecord(call) && typeof call.toolCallId === 'string'
				? [call.toolCallId]
				: []
		)
}

function toolResultOf(
	part: ToolInvocationPart,
	waiting: ReadonlySet<string> = new Set()
): RunToolResult {
	const invocation = part.toolInvocation
	const modelOutput = part.providerMetadata?.mastra?.modelOutput
	const output = 'result' in invocation ? invocation.result : undefined
	const isWaiting =
		invocation.state === 'call' && waiting.has(invocation.toolCallId)
	return {
		toolName: invocation.toolName,
		input: invocation.args,
		output,
		displayText:
			modelOutput === undefined
				? (JSON.stringify(output) ?? '')
				: textOf(modelOutput),
		isError:
			!isWaiting &&
			(invocation.state !== 'result' ||
				('isError' in invocation && invocation.isError === true)),
		isWaiting
	}
}

/** Every tool call of the run's messages, in order. */
function toolCallsOf(messages: readonly MastraDBMessage[]) {
	const waiting = new Set(messages.flatMap(waitingCallIds))
	return messages.flatMap((message) =>
		message.content.parts.flatMap((part) =>
			part.type === 'tool-invocation'
				? [{ part, result: toolResultOf(part, waiting) }]
				: []
		)
	)
}

/** Every tool call of the run's messages in chronological order, including failed and waiting calls. */
export function readRunToolCalls(
	output: readonly MastraDBMessage[]
): RunToolResult[] {
	return toolCallsOf(uniqueMessages(output)).map(({ result }) => result)
}

/**
 * What scorers read from a run: the answers in order, the tools called
 * (failed and waiting calls included), each successful tool result with the
 * text the model saw, the calls that failed, and the calls left waiting for
 * the user's approval or resume.
 */
export function readRunOutput(output: readonly MastraDBMessage[]) {
	const messages = uniqueMessages(output)
	const calls = toolCallsOf(messages).map(({ result }) => result)
	return {
		answers: messages
			.filter((message) => message.role === 'assistant')
			.map(answerText)
			.filter((answer) => answer.trim() !== ''),
		calledTools: calls.map((call) => call.toolName),
		toolResults: calls.filter((call) => !call.isError && !call.isWaiting),
		failedCalls: calls.filter((call) => call.isError),
		waitingCalls: calls.filter((call) => call.isWaiting)
	}
}

/** A scorer run as a one-turn trace, so the hard checks score Mastra runs too. */
export function traceOfRun(run: ScorerRun, modelId = 'unknown'): EvalTrace {
	const output = readRunOutput(run.output)
	const calls = toolCallsOf(uniqueMessages(run.output)).map(
		({ part, result }): EvalToolCall => ({
			name: result.toolName,
			state: part.toolInvocation.state,
			input: result.input,
			output: result.output ?? null,
			errorText: result.isError ? result.displayText : null
		})
	)
	return {
		caseId: '',
		modelId,
		turns: [
			{
				userText: '',
				replyText: output.answers.join('\n'),
				toolCalls: calls,
				heldForApproval: output.waitingCalls.map((call) => call.toolName),
				error: null,
				firstTextMs: null,
				durationMs: 0,
				steps: 0,
				inputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				outputTokens: 0,
				costUsd: null
			}
		]
	}
}

export type DatasetDefinition = {
	id: string
	name: string
	description: string
}
export type DatasetItemWithId = DatasetItemPayload & { externalId: string }

/** The dataset with the definition's id, created when it does not exist yet. */
export async function findOrCreateDataset(
	mastra: Mastra,
	definition: DatasetDefinition
): Promise<Dataset> {
	try {
		return await mastra.datasets.get({ id: definition.id })
	} catch (error) {
		const notFound = isRecord(error) && error.id === 'DATASET_NOT_FOUND'
		if (!notFound) throw error
		return mastra.datasets.create({ ...definition, targetType: 'agent' })
	}
}

const DATASET_PAGE_SIZE = 100
const MAX_DATASET_PAGES = 1_000

/** Every item of the dataset's latest version, paginating through all pages. */
export async function listDatasetItems(
	dataset: Dataset
): Promise<DatasetItem[]> {
	const { version } = await dataset.getDetails()
	const first = await dataset.listItems({
		version,
		page: 0,
		perPage: DATASET_PAGE_SIZE
	})
	if (Array.isArray(first)) return first

	const all = [...first.items]
	let page = 0
	let hasMore = first.pagination?.hasMore === true

	while (hasMore && page < MAX_DATASET_PAGES) {
		page += 1
		const next = await dataset.listItems({
			version,
			page,
			perPage: DATASET_PAGE_SIZE
		})
		if (Array.isArray(next)) {
			all.push(...next)
			break
		}
		if (next.items.length === 0) break
		all.push(...next.items)
		hasMore = next.pagination?.hasMore === true
	}

	return all
}

/** Keys sorted, because Postgres hands JSON back reordered. */
const comparable = (
	item: Pick<DatasetItem, 'input' | 'groundTruth' | 'metadata'>
) => stableStringify([item.input, item.groundTruth, item.metadata ?? null])

/** The changes that make the stored items match: new ones added, changed ones updated, the rest deleted. */
export function planDatasetSync(
	items: readonly DatasetItemWithId[],
	stored: readonly DatasetItem[]
) {
	const byExternalId = new Map(
		stored.flatMap((item) =>
			item.externalId ? [[item.externalId, item] as const] : []
		)
	)
	const ids = new Set(items.map((item) => item.externalId))
	return {
		add: items.filter((item) => !byExternalId.has(item.externalId)),
		update: items.flatMap((item) => {
			const old = byExternalId.get(item.externalId)
			return old && comparable(old) !== comparable(item)
				? [{ itemId: old.id, item }]
				: []
		}),
		remove: stored
			.filter((item) => !item.externalId || !ids.has(item.externalId))
			.map((item) => item.id)
	}
}

/**
 * Keeps a Mastra dataset equal to the case file: datasets cannot live in
 * files, so the file is the source and each item is keyed by `externalId`.
 */
export async function syncDataset(
	mastra: Mastra,
	definition: DatasetDefinition,
	items: readonly DatasetItemWithId[]
) {
	const dataset = await findOrCreateDataset(mastra, definition)
	const plan = planDatasetSync(items, await listDatasetItems(dataset))
	if (plan.add.length) await dataset.addItems({ items: [...plan.add] })
	for (const { itemId, item } of plan.update) {
		await dataset.updateItem({
			itemId,
			input: item.input,
			groundTruth: item.groundTruth,
			...(item.metadata ? { metadata: item.metadata } : {})
		})
	}
	if (plan.remove.length) await dataset.deleteItems({ itemIds: plan.remove })
	return {
		dataset,
		added: plan.add.length,
		updated: plan.update.length,
		removed: plan.remove.length
	}
}

function messageText(message: MastraDBMessage) {
	return message.content.parts
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
}

/**
 * Chosen user turns of a stored thread as dataset items: the user's message
 * as input, that turn's tool results as tool mocks matched by name in the
 * recorded order (a replay asks for dates relative to its own run), every
 * other tool denied, and ground truth for a person to fill in.
 */
export function threadTurnsToDatasetItems(input: {
	messages: readonly MastraDBMessage[]
	messageIds: readonly string[]
	externalIdPrefix?: string
	groundTruth?: (externalId: string) => unknown
	metadata?: (userMessage: MastraDBMessage) => Record<string, unknown>
}): DatasetItemWithId[] {
	return input.messageIds.map((messageId) => {
		const index = input.messages.findIndex(({ id }) => id === messageId)
		const user = input.messages[index]
		if (user?.role !== 'user') {
			throw new Error(
				`Message ${messageId} is not a user message of the thread.`
			)
		}
		const rest = input.messages.slice(index + 1)
		const next = rest.findIndex(({ role }) => role === 'user')
		const answer = next === -1 ? rest : rest.slice(0, next)
		const externalId = `${input.externalIdPrefix ?? 'thread-turn:'}${messageId}`
		const metadata = input.metadata?.(user)
		return {
			externalId,
			input: [messageText(user)],
			groundTruth: input.groundTruth?.(externalId) ?? { caseId: externalId },
			toolMocks: answer.flatMap((message) =>
				message.content.parts.flatMap((part): DatasetItemToolMock[] => {
					if (part.type !== 'tool-invocation') return []
					const result = toolResultOf(part)
					if (result.isError) return []
					return [
						{
							toolName: result.toolName,
							args: (result.input ?? {}) as Record<string, unknown>,
							output: result.output,
							matchArgs: 'ignore'
						}
					]
				})
			),
			unmockedToolPolicy: 'deny',
			...(metadata ? { metadata } : {})
		}
	})
}

/**
 * Agent `generate`/`stream` options that serve an item's tool mocks with
 * Mastra's matcher: one call at a time, so mocks are used in order.
 */
export function toolMockOptions(matcher: ToolMockMatcher) {
	if (!matcher.hasMocks && matcher.unmockedToolPolicy !== 'deny') return {}
	return {
		toolCallConcurrency: 1,
		hooks: {
			beforeToolCall: ({
				toolName,
				input
			}: {
				toolName: string
				input: unknown
			}) => hookResult(matcher.resolve(toolName, input))
		}
	}
}

function hookResult(resolution: ToolMockResolution) {
	return typedSwitch(resolution, 'kind', {
		serve: (serve) => ({ proceed: false as const, output: serve.output }),
		fail: (fail) => ({
			proceed: false as const,
			output: { error: fail.code }
		}),
		live: () => undefined
	})
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Throws unless the app runs in development against a database on this
 * machine: datasets, experiments and copied chats hold message text.
 */
export function assertLocalDatabase(
	env: Readonly<Record<string, string | undefined>>,
	options: { databaseUrl?: string; appEnv?: string; development?: string } = {}
) {
	const appEnv = options.appEnv ?? 'APP_ENV'
	const development = options.development ?? 'development'
	if (env[appEnv] !== development) {
		throw new Error(`This script runs only with ${appEnv}=${development}.`)
	}
	const url = env[options.databaseUrl ?? 'DATABASE_URL']
	const host = url && URL.canParse(url) ? new URL(url).hostname : undefined
	if (!host || !LOOPBACK_HOSTS.has(host)) {
		throw new Error(
			'This script runs only against a database on this machine; the database URL names another host.'
		)
	}
}
