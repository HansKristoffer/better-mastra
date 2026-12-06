import type { MastraMemory, StorageThreadType } from '@mastra/core/memory'
import type { UIMessage } from 'ai'
import { normalizeWhitespace } from 'hanzio'

import type { ThreadKey } from './types.js'

const TITLE_MAX_WORDS = 6
const TITLE_MAX_LENGTH = 64

/** The first user message's first six words, at most 64 characters, with `…` when cut; null without text. */
export function deriveThreadTitle(
	messages: readonly UIMessage[]
): string | null {
	const parts = messages
		.find((message) => message.role === 'user')
		?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
	const text = parts && normalizeWhitespace(parts.join(' '))

	if (!text) return null

	const words = text.split(' ')
	const wordLimited = words.slice(0, TITLE_MAX_WORDS).join(' ')
	const wasTruncated =
		words.length > TITLE_MAX_WORDS || wordLimited.length > TITLE_MAX_LENGTH
	const title = wordLimited.slice(0, TITLE_MAX_LENGTH - 1).trimEnd()

	return wasTruncated ? `${title}…` : title
}

/**
 * Whether the turn has a title the thread lacks (a later turn never renames
 * it) or a metadata value the thread does not hold yet. A thread that does
 * not exist needs whatever the turn gives.
 */
export function needsThreadMetadata(
	thread: StorageThreadType | null,
	title: string | null | undefined,
	metadata: Readonly<Record<string, unknown>> | undefined
): boolean {
	const needsTitle = Boolean(title) && !thread?.title?.trim()

	return (
		needsTitle ||
		Object.entries(metadata ?? {}).some(
			([key, value]) => thread?.metadata?.[key] !== value
		)
	)
}

/**
 * Fills in what the caller's thread keeps from its turns: a title, when it has
 * none yet, and the turn's metadata values (its model arm, its prompt version)
 * over the stored ones. Writes only when something is missing.
 */
export async function persistThreadMetadata(input: {
	readonly memory: Pick<MastraMemory, 'getThreadById' | 'updateThread'>
	readonly key: ThreadKey
	readonly title: string | null
	readonly metadata?: Readonly<Record<string, unknown>>
}): Promise<void> {
	const thread = await input.memory.getThreadById({
		threadId: input.key.threadId
	})

	if (
		!thread ||
		thread.resourceId !== input.key.resourceId ||
		!needsThreadMetadata(thread, input.title, input.metadata)
	) {
		return
	}

	await input.memory.updateThread({
		id: thread.id,
		title: thread.title?.trim() || input.title || '',
		metadata: { ...thread.metadata, ...input.metadata }
	})
}
