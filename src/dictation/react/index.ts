/**
 * Dictation into a text field for a React or React Native component.
 * Unmounting cancels it.
 */
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore
} from 'react'
import {
	createDictation,
	type DictationControllerOptions,
	type DictationNotice,
	type DictationPhase
} from '../controller.js'
import { transcriptText } from '../protocol.js'

export type { DictationNotice, DictationPhase }

export type DictationFieldOptions = Omit<
	DictationControllerOptions,
	'onTranscript'
>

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
	options: DictationFieldOptions
) {
	// The text before the dictation, fixed when it starts.
	const prefix = useRef('')
	// The last value the dictation wrote; any other value came from outside.
	const written = useRef('')
	const latest = useRef({ field, options })
	latest.current = { field, options }
	// The text heard since the last render. It is written once a render shows
	// the field still holds what the dictation wrote: a clear in the same tick
	// has not rendered yet when the words arrive.
	const heard = useRef<string | undefined>(undefined)
	const [, setHeardCount] = useState(0)

	const [dictation] = useState(() =>
		createDictation(() => ({
			...latest.current.options,
			onTranscript: (transcript) => {
				heard.current =
					`${prefix.current}${transcriptText(transcript)}`.trimEnd()
				setHeardCount((count) => count + 1)
			}
		}))
	)
	const { phase, notice } = useSyncExternalStore(
		dictation.subscribe,
		dictation.getSnapshot,
		dictation.getSnapshot
	)

	useEffect(() => dictation.cancel, [dictation])

	// No dependency list: any render with a value the dictation did not write
	// ends it, and drops the words heard meanwhile.
	useEffect(() => {
		const next = heard.current
		heard.current = undefined

		if (field.value !== written.current) {
			if (phase !== 'idle') dictation.cancel()
			return
		}

		if (next !== undefined && next !== field.value) {
			written.current = next
			field.onChangeText(next)
		}
	})

	const toggle = useCallback(() => {
		const { phase } = dictation.getSnapshot()

		if (phase === 'idle') {
			const { value } = latest.current.field
			const base = value.trimEnd()
			prefix.current = base ? `${base} ` : ''
			written.current = value
			void dictation.start()
		} else if (phase === 'listening') {
			dictation.stop()
		}
	}, [dictation])

	return {
		phase,
		notice,
		start: dictation.start,
		stop: dictation.stop,
		cancel: dictation.cancel,
		toggle,
		typedOver: field.value.trim() !== '' && field.value !== written.current
	}
}
