/**
 * The file part an uploaded attachment travels as. Its `url` is
 * `<scheme>:<id>` and cannot be fetched on purpose: the server resolves it,
 * for the uploader only, before the model sees it (`better-mastra/attachments`),
 * and a stored thread hands the same part back, so a reopened thread shows
 * the file. Shared by the composer and the server.
 */

import type { FileUIPart } from 'ai'

/** What a composer knows of one finished upload. */
export interface AttachmentRef {
	readonly id: string
	readonly name: string
	readonly mediaType: string
}

export interface AttachmentRefs {
	/** The url prefix, with its colon: `asset:`. */
	readonly prefix: string
	/** The file part one uploaded attachment becomes in a message. */
	part(input: AttachmentRef): FileUIPart
	/** The attachment id of a part's url, or null for any other url or an id `isId` refuses. */
	idOf(url: unknown): string | null
}

export interface AttachmentRefsOptions {
	/** The url scheme, with or without its colon: `asset` or `asset:`. */
	readonly scheme: string
	/** Whether a string is one of your ids. Default: 1 to 200 letters, digits, `_` or `-`. */
	readonly isId?: (id: string) => boolean
}

const DEFAULT_ID = /^[\w-]{1,200}$/

/**
 * The codec of an app's attachment urls.
 *
 * ```ts
 * export const attachmentUrls = attachmentRefs({ scheme: 'attachment:', isId: isUuid })
 * attachmentUrls.part({ id, name: 'Plan.pdf', mediaType: 'application/pdf' }) // { type: 'file', url: 'attachment:…', … }
 * attachmentUrls.idOf(part.url) // the id, or null
 * ```
 */
export function attachmentRefs(options: AttachmentRefsOptions): AttachmentRefs {
	const prefix = options.scheme.endsWith(':')
		? options.scheme
		: `${options.scheme}:`
	const isId = options.isId ?? ((id: string) => DEFAULT_ID.test(id))

	return {
		prefix,
		part: (input) => ({
			type: 'file',
			mediaType: input.mediaType,
			filename: input.name,
			url: `${prefix}${input.id}`
		}),
		idOf: (url) => {
			if (typeof url !== 'string' || !url.startsWith(prefix)) return null

			const id = url.slice(prefix.length)

			return isId(id) ? id : null
		}
	}
}
