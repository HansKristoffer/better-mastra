import { describe, expect, test } from 'bun:test'
import type { FileUIPart } from 'ai'

import { attachmentRefs } from '../protocol/index.js'
import {
	type AttachmentDraftOptions,
	createAttachmentDraft,
	type DraftFile,
	mediaTypeOf
} from './attachments.js'

const refs = attachmentRefs({ scheme: 'attachment:' })

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

function setup(overrides: Partial<AttachmentDraftOptions> = {}) {
	const errors: [string, unknown][] = []
	const uploads: {
		file: DraftFile
		meta: { name: string; mediaType: string }
		signal: AbortSignal
		done: ReturnType<typeof deferred<FileUIPart>>
	}[] = []
	const draft = createAttachmentDraft({
		maxCount: 2,
		refuse: ({ name, size }) => (size > 100 ? `${name} is too large` : null),
		upload: (file, meta, signal) => {
			const done = deferred<FileUIPart>()
			uploads.push({ file, meta, signal, done })
			return done.promise
		},
		onError: (message, cause) => errors.push([message, cause]),
		tooMany: (max) => `At most ${max} files`,
		uploadFailed: (name) => `${name} could not be attached`,
		...overrides
	})
	let changes = 0
	draft.subscribe(() => {
		changes += 1
	})

	return { draft, errors, uploads, changes: () => changes }
}

const file = (name: string, size = 10, type = '') => ({ name, size, type })
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('mediaTypeOf', () => {
	test("keeps the file's own type, else reads the extension", () => {
		expect(mediaTypeOf({ name: 'a.md', type: 'text/x-custom' })).toBe(
			'text/x-custom'
		)
		expect(mediaTypeOf({ name: 'Notes.MD' })).toBe('text/markdown')
		expect(mediaTypeOf({ name: 'sheet.xlsx', type: '' })).toBe(
			'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		)
		expect(mediaTypeOf({ name: 'noextension' })).toBe(
			'application/octet-stream'
		)
		expect(mediaTypeOf({ name: 'a.rtf' }, { rtf: 'application/rtf' })).toBe(
			'application/rtf'
		)
	})
})

describe('createAttachmentDraft', () => {
	test('uploads at once and sends only the finished files', async () => {
		const { draft, uploads, changes } = setup()

		draft.add([file('a.md'), file('b.png', 10, 'image/png')])

		expect(draft.uploading()).toBe(true)
		expect(draft.parts()).toEqual([])
		expect(draft.entries().map((entry) => entry.name)).toEqual([
			'a.md',
			'b.png'
		])
		expect(uploads.map((upload) => upload.meta)).toEqual([
			{ name: 'a.md', mediaType: 'text/markdown' },
			{ name: 'b.png', mediaType: 'image/png' }
		])

		const part = refs.part({
			id: 'id-a',
			name: 'a.md',
			mediaType: 'text/markdown'
		})
		uploads[0]!.done.resolve(part)
		await flush()

		expect(draft.parts()).toEqual([part])
		expect(draft.uploading()).toBe(true)
		expect(draft.entries()[0]).toMatchObject({ uploading: false, part })
		expect(changes()).toBe(3)
	})

	test('keeps its reads stable between changes', () => {
		const { draft } = setup()

		draft.add([file('a.md')])

		expect(draft.entries()).toBe(draft.entries())
		expect(draft.parts()).toBe(draft.parts())
	})

	test('refuses a file with the sentence refuse gives, and goes on with the rest', () => {
		const { draft, errors } = setup()

		draft.add([file('big.pdf', 1_000), file('small.pdf')])

		expect(errors).toEqual([['big.pdf is too large', undefined]])
		expect(draft.entries().map((entry) => entry.name)).toEqual(['small.pdf'])
	})

	test('stops at maxCount with tooMany', () => {
		const { draft, errors } = setup()

		draft.add([file('1.md'), file('2.md'), file('3.md'), file('4.md')])

		expect(draft.entries()).toHaveLength(2)
		expect(errors).toEqual([['At most 2 files', undefined]])
	})

	test('takes a failed upload off with uploadFailed and its cause', async () => {
		const { draft, errors, uploads } = setup()
		const cause = new Error('413')

		draft.add([file('a.md')])
		uploads[0]!.done.reject(cause)
		await flush()

		expect(draft.entries()).toEqual([])
		expect(errors).toEqual([['a.md could not be attached', cause]])
	})

	test('remove cancels the upload, and its late answer changes nothing', async () => {
		const { draft, errors, uploads } = setup()

		draft.add([file('a.md'), file('b.md')])
		const key = draft.entries()[0]!.key
		draft.remove(key)

		expect(uploads[0]!.signal.aborted).toBe(true)
		expect(uploads[1]!.signal.aborted).toBe(false)

		uploads[0]!.done.reject(new Error('aborted'))
		await flush()

		expect(errors).toEqual([])
		expect(draft.entries().map((entry) => entry.name)).toEqual(['b.md'])
	})

	test('reset empties the draft and cancels every upload', async () => {
		const { draft, uploads } = setup()

		draft.add([file('a.md')])
		draft.reset()
		uploads[0]!.done.resolve(
			refs.part({ id: 'late', name: 'a.md', mediaType: 'text/markdown' })
		)
		await flush()

		expect(uploads[0]!.signal.aborted).toBe(true)
		expect(draft.entries()).toEqual([])
		expect(draft.parts()).toEqual([])
	})

	test('never starts an upload a listener reset on the change that added it', () => {
		const { draft, uploads } = setup()
		const unsubscribe = draft.subscribe(() => {
			if (draft.entries().length > 0) draft.reset()
		})

		draft.add([file('a.md')])
		unsubscribe()

		expect(uploads).toEqual([])
		expect(draft.entries()).toEqual([])
		expect(draft.uploading()).toBe(false)
	})

	test('names a file with name, and an unnamed one file', () => {
		const named = setup({
			name: (f) => (f.name === 'image.png' ? 'Pasted.png' : f.name)
		})
		named.draft.add([file('image.png', 10, 'image/png')])
		expect(named.draft.entries()[0]?.name).toBe('Pasted.png')

		const unnamed = setup()
		unnamed.draft.add([file('', 10, 'image/png')])
		expect(unnamed.draft.entries()[0]?.name).toBe('file')
	})

	test('stops telling a listener once it unsubscribed', () => {
		const { draft } = setup()
		let calls = 0
		const unsubscribe = draft.subscribe(() => {
			calls += 1
		})

		draft.add([file('a.md')])
		unsubscribe()
		draft.reset()

		expect(calls).toBe(1)
	})
})
