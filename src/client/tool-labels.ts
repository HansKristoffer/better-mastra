/**
 * Words for a tool call: its name as a label people read, and its input as
 * the lines of an approval prompt. Confirming a change you cannot see is not
 * consent, so the prompt shows what the tool would run with.
 */

import { isRecord } from 'hanzio'

// TYPES

export interface DescribeToolInputOptions {
	/** The most lines (default 6). `Infinity` for every field. */
	readonly limit?: number
	/** The longest value, clipped with `…` (default 80 characters). `Infinity` never clips. */
	readonly maxLength?: number
	/** Fields to leave out, such as an idempotency key. */
	readonly omit?: readonly string[]
}

export interface HumanizeToolNameOptions {
	/**
	 * Splits a namespace off the name, as in `deal_getKanbanStats`, which reads
	 * "Get kanban stats". A bare verb keeps its namespace after it:
	 * `knowledgeReadiness_get` reads "Get knowledge readiness". Without it the
	 * separator is a space: `create_document` reads "Create document".
	 */
	readonly namespaceSeparator?: string
	/** Names with no namespace to split off, such as Mastra's tool-search tools. */
	readonly withoutNamespace?: ReadonlySet<string>
}

// CONSTANTS

const DEFAULT_LIMIT = 6
const DEFAULT_MAX_LENGTH = 80

// FUNCTIONS

/**
 * A tool's input as one `{ key, value }` line per field, in its order. Empty
 * values are left out: null, undefined, blank text and empty lists. A list of
 * text or numbers reads as `a, b, c`, other objects and lists as JSON, and a
 * value longer than `maxLength` is clipped. Input that is not an object
 * gives no lines.
 */
export function describeToolInput(
	input: unknown,
	options: DescribeToolInputOptions = {}
): { key: string; value: string }[] {
	if (!isRecord(input) || Array.isArray(input)) return []

	const limit = options.limit ?? DEFAULT_LIMIT
	const maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH
	const omit = new Set(options.omit)
	const lines: { key: string; value: string }[] = []

	for (const [key, value] of Object.entries(input)) {
		if (lines.length >= limit) break
		if (omit.has(key)) continue

		const text = describeValue(value)?.trim()

		if (text) lines.push({ key, value: clip(text, maxLength) })
	}

	return lines
}

/**
 * A tool's wire name as a label: `navigateToPage` reads "Navigate to page",
 * `vault_access_grant` "Vault access grant". See `namespaceSeparator` for
 * names such as `deal_getKanbanStats`.
 */
export function humanizeToolName(
	name: string,
	options: HumanizeToolNameOptions = {}
): string {
	const { namespaceSeparator } = options
	const at =
		namespaceSeparator === undefined || options.withoutNamespace?.has(name)
			? -1
			: name.indexOf(namespaceSeparator)
	const action =
		at > 0 ? name.slice(at + (namespaceSeparator?.length ?? 0)) : name
	const words =
		at > 0 && /^[a-z]+$/.test(action)
			? `${action} ${name.slice(0, at)}`
			: action
	const spaced = words
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/[_-]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase()

	return spaced === '' ? name : spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function describeValue(value: unknown): string | undefined {
	if (value === null || value === undefined) return undefined
	if (typeof value === 'string') return value
	if (
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint'
	) {
		return String(value)
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return undefined

		return value.every(
			(entry) => typeof entry === 'string' || typeof entry === 'number'
		)
			? value.join(', ')
			: json(value)
	}
	if (typeof value === 'object') {
		return Object.keys(value).length === 0 ? undefined : json(value)
	}

	return undefined
}

function json(value: unknown): string | undefined {
	try {
		return JSON.stringify(value)
	} catch {
		return undefined
	}
}

function clip(text: string, maxLength: number): string {
	return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}
