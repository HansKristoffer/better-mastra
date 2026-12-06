/**
 * One dictation at a time, as a store the React and Vue bindings subscribe
 * to: where it is (`phase`) and why the last one gave no text (`notice`).
 */
import {
	type DictationOptions,
	type DictationSession,
	startDictation
} from './session.js'

/** Where the dictation is: asking for the microphone and a key, listening, or waiting for the last words. */
export type DictationPhase = 'idle' | 'starting' | 'listening' | 'finishing'

/** Why the last dictation gave no text: the microphone was refused or is missing, or dictation failed. */
export type DictationNotice =
	'permission_denied' | 'no_microphone' | 'unavailable'

export interface DictationState {
	readonly phase: DictationPhase
	readonly notice: DictationNotice | undefined
}

export interface DictationControllerOptions extends Omit<
	DictationOptions,
	'signal' | 'onEnd'
> {
	/** The notice, once, when a dictation gives no text for one of its reasons: show a toast here. */
	readonly onNotice?: (notice: DictationNotice) => void
}

export type DictationController = ReturnType<typeof createDictation>

/** `getOptions` is read when a dictation starts and again for its notice, so a binding can hand over its latest options. */
export function createDictation(getOptions: () => DictationControllerOptions) {
	const listeners = new Set<() => void>()
	let state: DictationState = { phase: 'idle', notice: undefined }
	let session: DictationSession | undefined
	let starting: AbortController | undefined

	const update = (next: Partial<DictationState>) => {
		state = { ...state, ...next }

		for (const listener of listeners) {
			listener()
		}
	}

	const notify = (notice: DictationNotice) => {
		update({ phase: 'idle', notice })
		getOptions().onNotice?.(notice)
	}

	async function start(): Promise<void> {
		if (starting || session) {
			return
		}

		const controller = new AbortController()
		starting = controller
		update({ phase: 'starting', notice: undefined })
		// A session can end before `startDictation` returns, e.g. sent to the background.
		let ended = false

		const started = await startDictation({
			...getOptions(),
			signal: controller.signal,
			onEnd: (end) => {
				ended = true
				session = undefined

				if (end.kind === 'failed' && end.text === '') {
					notify('unavailable')
				} else {
					update({ phase: 'idle', notice: undefined })
				}
			}
		})
		starting = undefined

		if (started.kind === 'started') {
			if (!ended) {
				session = started.session
				update({ phase: 'listening' })
			}
		} else if (started.kind === 'cancelled') {
			update({ phase: 'idle', notice: undefined })
		} else {
			notify(started.kind)
		}
	}

	/** Cancels a start in progress; otherwise waits for the last words. */
	function stop(): void {
		if (starting) {
			starting.abort()
		} else if (session) {
			update({ phase: 'finishing' })
			void session.stop()
		}
	}

	function cancel(): void {
		starting?.abort()
		session?.cancel()
	}

	return {
		subscribe(listener: () => void): () => void {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		getSnapshot: (): DictationState => state,
		start,
		stop,
		cancel
	}
}
