import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, test } from 'bun:test'
import { useState } from 'react'

import { fakeDictation, flushPromises } from '../dictationFixtures.test.js'

GlobalRegistrator.register()

const { act, renderHook } = await import('@testing-library/react')
const { useDictationField } = await import('./index.js')

afterAll(() => GlobalRegistrator.unregister())

/** A controlled field with the dictation bound to it, as a composer holds it. */
function useField(
	initial: string,
	options: ReturnType<typeof fakeDictation>['options']
) {
	const [value, setValue] = useState(initial)
	const dictation = useDictationField(
		{ value, onChangeText: setValue },
		options
	)

	return { value, setValue, dictation }
}

describe('useDictationField', () => {
	test('appends dictation after the text, rewriting only the dictated tail', async () => {
		const fake = fakeDictation()
		const { result } = renderHook(() => useField('Køb mælk  ', fake.options))

		expect(result.current.dictation.typedOver).toBe(true)

		await act(async () => {
			result.current.dictation.toggle()
			await flushPromises()
		})

		expect(result.current.dictation.phase).toBe('listening')

		act(() => fake.hear('og', false))

		expect(result.current.value).toBe('Køb mælk og')

		// The interim words firm up: the tail is written again.
		act(() => fake.hear('og æg'))

		expect(result.current.value).toBe('Køb mælk og æg')
		expect(result.current.dictation.typedOver).toBe(false)

		act(() => result.current.dictation.toggle())

		expect(result.current.dictation.phase).toBe('finishing')

		await act(async () => {
			fake.finish()
			await flushPromises()
		})

		expect(result.current.dictation.phase).toBe('idle')
		expect(result.current.value).toBe('Køb mælk og æg')
	})

	test('cancels when anything else changes the field, so late words never land', async () => {
		const fake = fakeDictation()
		const { result } = renderHook(() => useField('', fake.options))

		await act(async () => {
			result.current.dictation.toggle()
			await flushPromises()
		})
		act(() => fake.hear('Hej'))

		expect(result.current.value).toBe('Hej')

		await act(async () => {
			// Sent and cleared.
			result.current.setValue('')
			await flushPromises()
		})

		expect(result.current.dictation.phase).toBe('idle')

		act(() => fake.hear(' igen'))

		expect(result.current.value).toBe('')
	})

	test('drops words that arrive in the same tick as a clear', async () => {
		const fake = fakeDictation()
		const { result } = renderHook(() => useField('', fake.options))

		await act(async () => {
			result.current.dictation.toggle()
			await flushPromises()
		})
		act(() => fake.hear('Hej'))

		expect(result.current.value).toBe('Hej')

		await act(async () => {
			// Sent and cleared, and the late words arrive before the render.
			result.current.setValue('')
			fake.hear('Hej igen')
			await flushPromises()
		})

		expect(result.current.value).toBe('')
		expect(result.current.dictation.phase).toBe('idle')
	})
})
