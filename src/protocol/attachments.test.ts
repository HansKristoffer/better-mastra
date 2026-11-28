import { describe, expect, test } from 'bun:test'

import { attachmentRefs } from './index.js'

describe('attachmentRefs', () => {
	test('builds the file part and reads its id back', () => {
		const refs = attachmentRefs({ scheme: 'asset:' })
		const part = refs.part({
			id: 'a1b2c3',
			name: 'Plan.pdf',
			mediaType: 'application/pdf'
		})

		expect(part).toEqual({
			type: 'file',
			mediaType: 'application/pdf',
			filename: 'Plan.pdf',
			url: 'asset:a1b2c3'
		})
		expect(refs.idOf(part.url)).toBe('a1b2c3')
	})

	test('takes the scheme with or without its colon', () => {
		expect(attachmentRefs({ scheme: 'attachment' }).prefix).toBe('attachment:')
		expect(attachmentRefs({ scheme: 'attachment:' }).prefix).toBe('attachment:')
	})

	test('reads no id from another url, a non-string or a refused id', () => {
		const refs = attachmentRefs({
			scheme: 'asset:',
			isId: (id) => /^[a-z0-9-]{10,40}$/i.test(id)
		})

		expect(refs.idOf('https://example.com/a.png')).toBeNull()
		expect(refs.idOf('attachment:0123456789')).toBeNull()
		expect(refs.idOf(42)).toBeNull()
		expect(refs.idOf('asset:short')).toBeNull()
		expect(refs.idOf('asset:0123456789')).toBe('0123456789')
	})

	test('refuses an id with a slash or a space by default', () => {
		const refs = attachmentRefs({ scheme: 'asset:' })

		expect(refs.idOf('asset:../etc')).toBeNull()
		expect(refs.idOf('asset:a b')).toBeNull()
		expect(refs.idOf('asset:')).toBeNull()
	})
})
