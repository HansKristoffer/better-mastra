/**
 * Dictation into a text field for a Vue component, with the browser's
 * microphone by default. Disposing the scope cancels it.
 */
import {
	computed,
	getCurrentScope,
	type MaybeRefOrGetter,
	onScopeDispose,
	type Ref,
	readonly,
	shallowRef,
	toValue,
	watch
} from 'vue'
import { mediaRecorderMicrophone } from '../adapters.js'
import {
	createDictation,
	type DictationControllerOptions,
	type DictationNotice,
	type DictationPhase
} from '../controller.js'
import { transcriptText } from '../protocol.js'
import type { DictationMicrophone } from '../session.js'

export type { DictationNotice, DictationPhase }

export interface DictationFieldOptions extends Omit<
	DictationControllerOptions,
	'onTranscript' | 'locale' | 'microphone'
> {
	readonly locale: MaybeRefOrGetter<string>
	/** Defaults to `mediaRecorderMicrophone()`. */
	readonly microphone?: DictationMicrophone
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
	text: Ref<string>,
	options: DictationFieldOptions
) {
	// The text before the dictation, fixed when it starts.
	let prefix = ''
	// The last value the dictation wrote; any other value came from outside.
	const written = shallowRef('')
	const microphone = options.microphone ?? mediaRecorderMicrophone()
	const dictation = createDictation(() => ({
		...options,
		locale: toValue(options.locale),
		microphone,
		onTranscript: (heard) => {
			// Changed since, in the same tick as these words: the field moved on.
			if (text.value !== written.value) {
				dictation.cancel()
			} else {
				written.value = `${prefix}${transcriptText(heard)}`.trimEnd()
				text.value = written.value
			}
		}
	}))
	const phase = shallowRef<DictationPhase>('idle')
	const notice = shallowRef<DictationNotice>()

	dictation.subscribe(() => {
		const state = dictation.getSnapshot()
		phase.value = state.phase
		notice.value = state.notice
	})

	if (getCurrentScope()) {
		onScopeDispose(dictation.cancel)
	}

	watch(text, (value) => {
		if (phase.value !== 'idle' && value !== written.value) {
			dictation.cancel()
		}
	})

	function toggle() {
		if (phase.value === 'idle') {
			const base = text.value.trimEnd()
			prefix = base ? `${base} ` : ''
			written.value = text.value
			void dictation.start()
		} else if (phase.value === 'listening') {
			dictation.stop()
		}
	}

	return {
		phase: readonly(phase),
		notice: readonly(notice),
		start: dictation.start,
		stop: dictation.stop,
		cancel: dictation.cancel,
		toggle,
		typedOver: computed(
			() => text.value.trim() !== '' && text.value !== written.value
		)
	}
}
