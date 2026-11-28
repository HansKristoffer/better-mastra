import { describe, expect, test } from 'bun:test'
import { effectScope, nextTick, ref } from 'vue'

import { fakeDictation, flushPromises } from '../dictationFixtures.test.js'
import { useDictationField } from './index.js'

describe('useDictationField', () => {
	test('appends dictation after the text, rewriting only the dictated tail', async () => {
		const fake = fakeDictation()
		const text = ref('Køb mælk  ')
		const scope = effectScope()
		const field = scope.run(() => useDictationField(text, fake.options))!

		expect(field.typedOver.value).toBe(true)

		field.toggle()
		await flushPromises()

		expect(field.phase.value).toBe('listening')

		fake.hear('og', false)
		await nextTick()

		expect(text.value).toBe('Køb mælk og')

		// The interim words firm up: the tail is written again.
		fake.hear('og æg')
		await nextTick()

		expect(text.value).toBe('Køb mælk og æg')
		expect(field.typedOver.value).toBe(false)

		field.toggle()

		expect(field.phase.value).toBe('finishing')

		fake.finish()
		await flushPromises()

		expect(field.phase.value).toBe('idle')
		expect(text.value).toBe('Køb mælk og æg')
		scope.stop()
	})

	test('cancels when anything else changes the field, so late words never land', async () => {
		const fake = fakeDictation()
		const text = ref('')
		const scope = effectScope()
		const field = scope.run(() => useDictationField(text, fake.options))!

		field.toggle()
		await flushPromises()
		fake.hear('Hej')
		await nextTick()

		expect(text.value).toBe('Hej')

		// Sent and cleared.
		text.value = ''
		await nextTick()
		await flushPromises()

		expect(field.phase.value).toBe('idle')

		fake.hear(' igen')
		await nextTick()

		expect(text.value).toBe('')
		scope.stop()
	})

	test('drops words that arrive in the same tick as a clear', async () => {
		const fake = fakeDictation()
		const text = ref('')
		const scope = effectScope()
		const field = scope.run(() => useDictationField(text, fake.options))!

		field.toggle()
		await flushPromises()
		fake.hear('Hej')
		await nextTick()

		// Sent and cleared, and the late words arrive before any watcher runs.
		text.value = ''
		fake.hear('Hej igen')
		await nextTick()
		await flushPromises()

		expect(text.value).toBe('')
		expect(field.phase.value).toBe('idle')
		scope.stop()
	})
})
