import { describe, expect, test } from 'bun:test'

import { createDictation, type DictationNotice } from './controller.js'
import { fakeDictation, flushPromises } from './dictationFixtures.test.js'

describe('createDictation', () => {
	test('should report a refused microphone once, and clear the notice on the next start', async () => {
		const fake = fakeDictation()
		let granted = false
		const notices: DictationNotice[] = []
		const dictation = createDictation(() => ({
			...fake.options,
			microphone: {
				...fake.options.microphone,
				requestPermission: async () => granted
			},
			onNotice: (notice) => notices.push(notice)
		}))

		await dictation.start()

		expect(dictation.getSnapshot()).toEqual({
			phase: 'idle',
			notice: 'permission_denied'
		})
		expect(notices).toEqual(['permission_denied'])

		granted = true
		await dictation.start()

		expect(dictation.getSnapshot()).toEqual({
			phase: 'listening',
			notice: undefined
		})
		dictation.cancel()
	})

	test('should say dictation is unavailable when it fails before hearing anything', async () => {
		let close = () => {}
		const notices: DictationNotice[] = []
		const fake = fakeDictation()
		const dictation = createDictation(() => ({
			...fake.options,
			socket: {
				...fake.options.socket,
				open: (url, headers, handlers) => {
					close = handlers.onClose
					return fake.options.socket.open(url, headers, handlers)
				}
			},
			onNotice: (notice) => notices.push(notice)
		}))

		await dictation.start()
		close()
		await flushPromises()

		expect(dictation.getSnapshot()).toEqual({
			phase: 'idle',
			notice: 'unavailable'
		})
		expect(notices).toEqual(['unavailable'])
	})

	test('should cancel a start in progress on stop, without a notice', async () => {
		const fake = fakeDictation()
		const notices: DictationNotice[] = []
		const dictation = createDictation(() => ({
			...fake.options,
			onNotice: (notice) => notices.push(notice)
		}))
		const states: string[] = []
		dictation.subscribe(() => states.push(dictation.getSnapshot().phase))

		const started = dictation.start()
		dictation.stop()
		await started

		expect(states).toEqual(['starting', 'idle'])
		expect(dictation.getSnapshot().notice).toBeUndefined()
		expect(notices).toEqual([])
		expect(fake.closed).toBe(false)
	})
})
