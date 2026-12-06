/**
 * Doubles for the dictation bindings' tests: a microphone that always starts,
 * a socket the test speaks into, and a key that never expires, so a whole
 * dictation runs without a device or a network.
 */

import type { DictationSocketFactory } from './session.js'

/** Dictation options for the bindings and the controller, with `hear` to deliver recognized words and `finish` to end the stream. */
export function fakeDictation() {
	let handlers: Parameters<DictationSocketFactory['open']>[2] | undefined
	let closed = false

	return {
		options: {
			locale: 'da',
			requestKey: async () => ({
				apiKey: 'temporary-key',
				expiresAt: '2099-01-01T00:00:00Z',
				websocketUrl: 'wss://stt.test/transcribe',
				model: 'stt-rt-v5'
			}),
			microphone: {
				requestPermission: async () => true,
				start: async () => true,
				stop: async () => {}
			},
			socket: {
				sendsHeaders: true,
				open: (
					_url: string,
					_headers: Readonly<Record<string, string>>,
					next: NonNullable<typeof handlers>
				) => {
					handlers = next
					return {
						send: () => {},
						close: () => {
							closed = true
						}
					}
				}
			}
		},
		/** Soniox recognized `text`: final, or interim when `final` is false. */
		hear(text: string, final = true) {
			handlers?.onMessage(
				JSON.stringify({ tokens: [{ text, is_final: final }] })
			)
		},
		/** Soniox sent its last words and closes. */
		finish() {
			handlers?.onMessage(JSON.stringify({ tokens: [], finished: true }))
		},
		get closed() {
			return closed
		}
	}
}

export async function flushPromises(): Promise<void> {
	for (let round = 0; round < 10; round++) {
		await Promise.resolve()
	}
}
