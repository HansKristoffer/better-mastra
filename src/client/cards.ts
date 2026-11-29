/**
 * The card registry: which card a tool part draws, with its output checked
 * against the card's schema when it is drawn, never trusted. A thread stored
 * before a schema changed still opens: its card falls back to the generic
 * row. Lookups the model makes on its way to an answer are steps, which a
 * client folds into one activity list.
 */

import { getToolName } from 'ai'
import type { z } from 'zod'

import {
	type ToolPart,
	type ToolPartStatusOptions,
	toolPartStatus
} from './messages.js'

// TYPES

/** The output schema of each typed card, by kind. */
export type CardSchemas = Readonly<Record<string, z.ZodType>>

/** Which card a tool draws: a typed card, the generic row, or nothing. */
export type CardKindOf<S extends CardSchemas> =
	(keyof S & string) | 'generic' | 'silent'

/** What a client draws for one tool part. */
export type Card<S extends CardSchemas> =
	| {
			readonly [K in keyof S & string]:
				| {
						readonly kind: K
						readonly state: 'done'
						readonly data: z.output<S[K]>
						readonly part: ToolPart
				  }
				/** The call has no result yet: a card that shows its input can draw it. */
				| {
						readonly kind: K
						readonly state: 'running'
						readonly part: ToolPart
				  }
	  }[keyof S & string]
	| {
			readonly kind: 'generic'
			readonly toolName: string
			readonly part: ToolPart
	  }
	| { readonly kind: 'silent'; readonly part: ToolPart }

export interface CardRegistryOptions<S extends CardSchemas> {
	/** The output schema each typed card reads. */
	readonly schemas: S
	/** The card a tool draws, by its wire name; undefined for a tool the client does not know, which draws the generic row. */
	readonly toolCard: (toolName: string) => CardKindOf<S> | undefined
	/** The card-ready data inside a tool's output, such as the `projection` of a result envelope. The output as it is when left out. */
	readonly select?: (output: unknown, toolName: string) => unknown
	/** Kinds that are steps, folded into the turn's activity list; `generic` is a step unless listed false. */
	readonly steps?: Partial<Record<CardKindOf<S>, boolean>>
}

export interface CardRegistry<S extends CardSchemas> {
	readonly resolve: (part: ToolPart) => Card<S>
	readonly isStep: (card: Card<S>) => boolean
	/**
	 * Neighbouring tool parts in order, each run of adjacent steps folded into
	 * one `steps` group, even a run of one, so a run keeps its key as it grows.
	 * Silent tools draw nothing and never split a run. Pass the turn view, the
	 * message's id and `last` for each group's `working` and `failed`:
	 * `fold(parts, { ...view, messageId: message.id, last })`.
	 */
	readonly fold: (
		parts: readonly ToolPart[],
		options?: FoldOptions
	) => FoldedCards<S>
}

export interface FoldOptions extends Partial<ToolPartStatusOptions> {
	/**
	 * These parts end the message, so a run of steps at their end stays
	 * `working` while the turn is busy: between two steps nothing runs, but the
	 * model is deciding what to do next, and closing the list there flickers.
	 */
	readonly last?: boolean
}

export type FoldedCards<S extends CardSchemas> = readonly (
	| { readonly kind: 'card'; readonly key: string; readonly card: Card<S> }
	| {
			readonly kind: 'steps'
			readonly key: string
			readonly cards: readonly Card<S>[]
			/** The turn is busy and a step runs, or the run ends the message (`last`): an activity list says "Working on it". Always false without `busy`, and in an older answer than `latestAssistantId`. */
			readonly working: boolean
			/** How many steps failed (`toolPartStatus`). Without `busy`, a step without a result counts as running. */
			readonly failed: number
	  }
)[]

// FUNCTIONS

export function createCardRegistry<const S extends CardSchemas>(
	options: CardRegistryOptions<S>
): CardRegistry<S> {
	const select = options.select ?? ((output: unknown) => output)
	const partCache = new WeakMap<ToolPart, Card<S>>()
	const parsedOutputCache = new WeakMap<
		object,
		Map<string, { readonly ok: boolean; readonly data: unknown }>
	>()

	const parseOutput = (
		schema: z.ZodType,
		kind: string,
		toolName: string,
		output: unknown
	): { readonly ok: boolean; readonly data: unknown } => {
		if (output !== null && typeof output === 'object') {
			let byKind = parsedOutputCache.get(output)
			const cached = byKind?.get(`${kind}\0${toolName}`)
			if (cached) return cached

			const parsed = schema.safeParse(select(output, toolName))
			const entry = parsed.success
				? { ok: true, data: parsed.data }
				: { ok: false, data: undefined }
			if (!byKind) {
				byKind = new Map()
				parsedOutputCache.set(output, byKind)
			}
			byKind.set(`${kind}\0${toolName}`, entry)
			return entry
		}

		const parsed = schema.safeParse(select(output, toolName))
		return parsed.success
			? { ok: true, data: parsed.data }
			: { ok: false, data: undefined }
	}

	const resolve = (part: ToolPart): Card<S> => {
		const cached = partCache.get(part)
		if (cached) return cached

		const toolName = getToolName(part)
		const kind = options.toolCard(toolName)

		let card: Card<S>
		if (kind === 'silent') {
			card = { kind: 'silent', part }
		} else {
			const schema =
				kind === undefined || kind === 'generic'
					? undefined
					: options.schemas[kind]

			if (kind === undefined || schema === undefined) {
				card = { kind: 'generic', toolName, part }
			} else if (
				part.state === 'output-error' ||
				part.state === 'output-denied'
			) {
				card = { kind: 'generic', toolName, part }
			} else if (part.state !== 'output-available') {
				card = { kind, state: 'running', part } as Card<S>
			} else {
				const parsed = parseOutput(schema, kind, toolName, part.output)
				// The schema of `kind` parsed the data, so it is that card's data.
				card = parsed.ok
					? ({ kind, state: 'done', data: parsed.data, part } as Card<S>)
					: { kind: 'generic', toolName, part }
			}
		}

		partCache.set(part, card)
		return card
	}

	const isStep = (card: Card<S>): boolean =>
		(options.steps?.[card.kind] as boolean | undefined) ??
		card.kind === 'generic'

	return {
		resolve,
		isStep,
		fold: (parts, options = {}) => {
			const folded: (
				| { kind: 'card'; key: string; card: Card<S> }
				| {
						kind: 'steps'
						key: string
						cards: Card<S>[]
						working: boolean
						failed: number
				  }
			)[] = []
			const { last, ...given } = options
			const status: ToolPartStatusOptions = {
				...given,
				busy: options.busy ?? true,
				waiting: options.waiting ?? false
			}
			// The turn's `busy` speaks for the newest answer only.
			const busy =
				options.busy === true &&
				(options.messageId === undefined ||
					options.latestAssistantId === undefined ||
					options.messageId === options.latestAssistantId)

			for (const part of parts) {
				const card = resolve(part)

				if (card.kind === 'silent') {
					continue
				}

				const previous = folded.at(-1)

				if (!isStep(card)) {
					folded.push({ kind: 'card', key: part.toolCallId, card })
				} else if (previous?.kind === 'steps') {
					previous.cards.push(card)
				} else {
					folded.push({
						kind: 'steps',
						key: part.toolCallId,
						cards: [card],
						working: false,
						failed: 0
					})
				}
			}

			for (const [index, item] of folded.entries()) {
				if (item.kind !== 'steps') continue

				const statuses = item.cards.map((card) =>
					toolPartStatus(card.part, status)
				)
				const endsMessage = last === true && index === folded.length - 1

				item.working = busy && (endsMessage || statuses.includes('running'))
				item.failed = statuses.filter((entry) => entry === 'failed').length
			}

			return folded
		}
	}
}

/**
 * An `onToolResult` that runs the refresh of each data namespace the tool's
 * manifest entry `invalidates`. Typed on the manifest: a namespace without a
 * refresh fails the typecheck, and so does a refresh no tool needs.
 */
export function createToolRefresh<
	M extends Readonly<
		Record<string, { readonly invalidates: readonly string[] }>
	>
>(
	manifest: M,
	refresh: Readonly<Record<M[keyof M]['invalidates'][number], () => void>>
): (result: { readonly toolName: string }) => void {
	return ({ toolName }) => {
		for (const namespace of manifest[toolName]?.invalidates ?? []) {
			;(refresh as Readonly<Record<string, () => void>>)[namespace]?.()
		}
	}
}
