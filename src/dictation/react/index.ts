/**
 * One dictation at a time for a React or React Native component. The live text
 * goes through a channel that only its reader subscribes to, so a token
 * re-renders that reader alone; `onDictated` hears the text once, when the
 * dictation ends. Unmounting cancels it.
 */
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore
} from 'react'
import { createEmitter } from 'hanzio'
import {
	type DictationEnd,
	type DictationOptions,
	type DictationSession,
	startDictation,
	transcriptText
} from '../index.js'

/** Where the dictation is: asking for the microphone and a key, listening, or waiting for the last words. */
export type DictationPhase = 'idle' | 'starting' | 'listening' | 'finishing'

/** Why the last dictation gave no text: the microphone was refused or is missing, or dictation failed. */
export type DictationNotice =
	'permission_denied' | 'no_microphone' | 'unavailable'

/** The live text, published per token. */
export interface DictationTranscriptChannel {
	readonly subscribe: (listener: () => void) => () => void
	readonly read: () => string
}

export interface UseDictationOptions extends Omit<
	DictationOptions,
	'signal' | 'onEnd'
> {
	/** The text, when a dictation that heard something stops or fails; never mid-way and never after `cancel`. */
	readonly onDictated?: (text: string) => void
	readonly onEnd?: (end: DictationEnd) => void
	/** The notice, once, when a dictation gives no text for one of its reasons: show a toast here. */
	readonly onNotice?: (notice: DictationNotice) => void
}

export function useDictation(options: UseDictationOptions) {
	const [phase, setPhase] = useState<DictationPhase>('idle')
	const [notice, setNotice] = useState<DictationNotice>()
	const [transcript] = useState(createTranscriptChannel)
	const session = useRef<DictationSession | undefined>(undefined)
	const starting = useRef<AbortController | undefined>(undefined)
	const latest = useRef(options)
	latest.current = options

	const stop = useCallback(() => {
		if (starting.current) {
			starting.current.abort()
			return
		}
		if (session.current) {
			setPhase('finishing')
			void session.current.stop()
		}
	}, [])

	const cancel = useCallback(() => {
		starting.current?.abort()
		session.current?.cancel()
	}, [])

	const start = useCallback(async () => {
		if (starting.current || session.current) {
			return
		}

		const controller = new AbortController()
		starting.current = controller
		setNotice(undefined)
		setPhase('starting')
		// A session can end before `startDictation` returns, e.g. sent to the background.
		let ended = false

		const started = await startDictation({
			...latest.current,
			signal: controller.signal,
			onTranscript: (heard) => {
				transcript.publish(transcriptText(heard))
				latest.current.onTranscript?.(heard)
			},
			onEnd: (end) => {
				ended = true
				session.current = undefined
				transcript.publish('')

				if (end.kind !== 'cancelled' && end.text !== '') {
					latest.current.onDictated?.(end.text)
				}

				latest.current.onEnd?.(end)
				setPhase('idle')
				const failedEmpty = end.kind === 'failed' && end.text === ''
				setNotice(failedEmpty ? 'unavailable' : undefined)

				if (failedEmpty) latest.current.onNotice?.('unavailable')
			}
		})
		starting.current = undefined

		if (started.kind === 'started') {
			if (!ended) {
				session.current = started.session
				setPhase('listening')
			}
			return
		}

		setPhase('idle')

		if (started.kind === 'cancelled') {
			setNotice(undefined)
		} else {
			setNotice(started.kind)
			latest.current.onNotice?.(started.kind)
		}
	}, [transcript])

	useEffect(() => cancel, [cancel])

	return { phase, notice, transcript, start, stop, cancel }
}

/** A controlled text field: its value and its change handler. */
export interface DictationField {
	readonly value: string
	readonly onChangeText: (text: string) => void
}

/**
 * Dictation into a text field: `toggle` starts it, appending after what the
 * field holds, and a second `toggle` waits for the last words and stops. Each
 * update rewrites only the dictated tail, so interim words are replaced as
 * they firm up. Any other change to the field (typing, or send-and-clear)
 * cancels the dictation, so late words never land in a field that moved on.
 * `typedOver`: the field holds text this dictation did not write, as when a
 * composer shows Send in the microphone's place.
 */
export function useDictationField(
	field: DictationField,
	options: UseDictationOptions
): ReturnType<typeof useDictation> & {
	readonly toggle: () => void
	readonly typedOver: boolean
} {
	// The text before the dictation, fixed when it starts.
	const prefix = useRef('')
	// The last value the dictation wrote; any other value came from outside.
	const written = useRef('')
	const latest = useRef(field)
	latest.current = field
	// The text heard since the last render. It is written once a render shows
	// the field still holds what the dictation wrote: a clear in the same tick
	// has not rendered yet when the words arrive.
	const heard = useRef<string | undefined>(undefined)
	const [, setHeardCount] = useState(0)

	const dictation = useDictation({
		...options,
		onTranscript: (transcript) => {
			heard.current = `${prefix.current}${transcriptText(transcript)}`.trimEnd()
			setHeardCount((count) => count + 1)
			options.onTranscript?.(transcript)
		}
	})
	const { phase, start, stop, cancel } = dictation
	const phaseRef = useRef(phase)
	phaseRef.current = phase

	// No dependency list: any render with a value the dictation did not write
	// ends it, and drops the words heard meanwhile.
	useEffect(() => {
		const next = heard.current
		heard.current = undefined

		if (field.value !== written.current) {
			if (phase !== 'idle') cancel()
			return
		}

		if (next !== undefined && next !== field.value) {
			written.current = next
			field.onChangeText(next)
		}
	})

	const toggle = useCallback(() => {
		if (phaseRef.current === 'idle') {
			const { value } = latest.current
			const base = value.trimEnd()
			prefix.current = base ? `${base} ` : ''
			written.current = value
			void start()
		} else if (phaseRef.current === 'listening') {
			stop()
		}
	}, [start, stop])

	return {
		...dictation,
		toggle,
		typedOver: field.value.trim() !== '' && field.value !== written.current
	}
}

/** The live text in a component that shows it: `useDictationText(dictation.transcript)`. */
export function useDictationText(channel: DictationTranscriptChannel): string {
	return useSyncExternalStore(channel.subscribe, channel.read, channel.read)
}

function createTranscriptChannel() {
	const changes = createEmitter<{ change: undefined }>()
	let text = ''

	return {
		subscribe: (listener: () => void) => changes.on('change', listener),
		read: () => text,
		publish: (next: string) => {
			text = next

			changes.emit('change')
		}
	}
}
