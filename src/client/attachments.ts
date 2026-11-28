/**
 * Files on the next message: each uploads the moment it is picked, pasted or
 * dropped, and the message carries the finished ones as file parts
 * (`attachmentRefs` in `better-mastra/protocol` builds them). The type and
 * size checks, the upload and every sentence the user reads stay in the app.
 */

import type { FileUIPart } from 'ai'

/** What the draft reads of a file: a browser `File`, or a React Native picker's asset. */
export interface DraftFile {
	readonly name: string
	readonly size: number
	readonly type?: string
}

export interface AttachmentDraftEntry {
	readonly key: string
	readonly name: string
	readonly mediaType: string
	readonly uploading: boolean
	/** The part to send, once the upload finished. */
	readonly part: FileUIPart | null
}

export interface AttachmentDraftOptions<TFile extends DraftFile = DraftFile> {
	/** The most files on one message; a file past it is refused with `tooMany`. */
	readonly maxCount: number
	/** Null to accept the file, or the sentence the user reads. */
	readonly refuse: (file: {
		readonly name: string
		readonly size: number
		readonly mediaType: string
	}) => string | null
	/** Uploads one file and answers the part to send, such as `refs.part({ id, name, mediaType })`. */
	readonly upload: (
		file: TFile,
		meta: { readonly name: string; readonly mediaType: string },
		signal: AbortSignal
	) => Promise<FileUIPart>
	/** Shows a refusal or a failed upload; `cause` is the upload's error. */
	readonly onError: (message: string, cause?: unknown) => void
	/** The sentence for a file past `maxCount`. */
	readonly tooMany: (max: number) => string
	/** The sentence for an upload that failed. */
	readonly uploadFailed: (name: string, cause: unknown) => string
	/** The file's name as shown and sent. Default: its own name, or `file`. */
	readonly name?: ((file: TFile) => string) | undefined
	/** Media types by extension, beside `mediaTypeOf`'s own. */
	readonly mediaTypes?: Readonly<Record<string, string>> | undefined
}

export interface AttachmentDraft<TFile extends DraftFile = DraftFile> {
	entries(): readonly AttachmentDraftEntry[]
	/** The parts to send: only the files that finished uploading. */
	parts(): readonly FileUIPart[]
	/** Whether a file is still uploading, so Send waits. */
	uploading(): boolean
	add(files: readonly TFile[]): void
	/** Takes a file off the message, cancelling its upload. */
	remove(key: string): void
	/** Empties the draft after a send, cancelling any upload. */
	reset(): void
	subscribe(listener: () => void): () => void
}

/** Browsers leave `type` empty for some files; the extension decides then. */
const MEDIA_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
	md: 'text/markdown',
	csv: 'text/csv',
	tsv: 'text/tab-separated-values',
	txt: 'text/plain',
	log: 'text/plain',
	ini: 'text/plain',
	yaml: 'application/yaml',
	yml: 'application/yaml',
	toml: 'application/toml',
	json: 'application/json',
	pdf: 'application/pdf',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	numbers: 'application/vnd.apple.numbers'
}

/** The file's media type: its own, else by its extension, else `application/octet-stream`. */
export function mediaTypeOf(
	file: { readonly name: string; readonly type?: string },
	extra?: Readonly<Record<string, string>>
): string {
	if (file.type) return file.type

	const extension = file.name.split('.').pop()?.toLowerCase() ?? ''

	return (
		extra?.[extension] ??
		MEDIA_TYPE_BY_EXTENSION[extension] ??
		'application/octet-stream'
	)
}

/**
 * The files on the next message, framework-free. Options are read when they
 * are used, so a binding may pass getters that follow the latest render.
 *
 * ```ts
 * const draft = createAttachmentDraft<File>({
 *   maxCount: 5,
 *   refuse: ({ name, size }) => (size > MAX_BYTES ? t('tooLarge', { name }) : null),
 *   upload: async (file, { name, mediaType }, signal) =>
 *     attachmentUrls.part({ id: await uploadFile(file, name, mediaType, signal), name, mediaType }),
 *   onError: toast,
 *   tooMany: (count) => t('tooMany', { count }),
 *   uploadFailed: (name) => t('uploadFailed', { name })
 * })
 * ```
 */
export function createAttachmentDraft<TFile extends DraftFile = DraftFile>(
	options: AttachmentDraftOptions<TFile>
): AttachmentDraft<TFile> {
	const listeners = new Set<() => void>()
	const uploads = new Map<string, AbortController>()
	let entries: readonly AttachmentDraftEntry[] = []
	let parts: readonly FileUIPart[] = []
	let sequence = 0

	const update = (next: readonly AttachmentDraftEntry[]) => {
		entries = next
		parts = next.flatMap((entry) => (entry.part ? [entry.part] : []))
		for (const listener of listeners) listener()
	}

	/** Takes the entries off the draft and cancels their uploads. */
	const drop = (keys: ReadonlySet<string>) => {
		update(entries.filter((entry) => !keys.has(entry.key)))

		for (const key of keys) {
			uploads.get(key)?.abort()
			uploads.delete(key)
		}
	}

	async function upload(
		file: TFile,
		entry: AttachmentDraftEntry,
		controller: AbortController
	) {
		const current = () => uploads.get(entry.key) === controller

		try {
			const part = await options.upload(
				file,
				{ name: entry.name, mediaType: entry.mediaType },
				controller.signal
			)

			if (!current()) return

			uploads.delete(entry.key)
			update(
				entries.map((item) =>
					item.key === entry.key ? { ...item, part, uploading: false } : item
				)
			)
		} catch (error) {
			if (!current()) return

			drop(new Set([entry.key]))
			options.onError(options.uploadFailed(entry.name, error), error)
		}
	}

	function add(files: readonly TFile[]) {
		for (const file of files) {
			if (entries.length >= options.maxCount) {
				options.onError(options.tooMany(options.maxCount))
				return
			}

			const name = options.name?.(file) ?? (file.name || 'file')
			const mediaType = mediaTypeOf(file, options.mediaTypes)
			const refused = options.refuse({ name, size: file.size, mediaType })

			if (refused) {
				options.onError(refused)
				continue
			}

			sequence += 1
			const entry: AttachmentDraftEntry = {
				key: `attachment-${sequence}`,
				name,
				mediaType,
				uploading: true,
				part: null
			}

			// Registered first, so a listener that resets on this change cancels it.
			const controller = new AbortController()
			uploads.set(entry.key, controller)
			update([...entries, entry])

			if (uploads.get(entry.key) === controller) {
				void upload(file, entry, controller)
			}
		}
	}

	return {
		entries: () => entries,
		parts: () => parts,
		uploading: () => entries.some((entry) => entry.uploading),
		add,
		remove: (key) => {
			if (entries.some((entry) => entry.key === key)) drop(new Set([key]))
		},
		reset: () => {
			if (entries.length > 0) drop(new Set(entries.map((entry) => entry.key)))
		},
		subscribe: (listener) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		}
	}
}
