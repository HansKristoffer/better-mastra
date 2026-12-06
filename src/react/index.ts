/**
 * React bindings for a chat session: the session's state and the chat's
 * messages as hook state, the screen context a screen registers while it has
 * focus, and the streaming word reveal. Works the same in React Native:
 * nothing here touches the DOM.
 */

import type { FileUIPart } from 'ai'
import {
	type EffectCallback,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore
} from 'react'

import {
	DEFAULT_CHAT_THROTTLE_MS,
	throttleChatSubscribe
} from '../client/chat.js'
import type {
	AttachmentDraft,
	AttachmentDraftOptions,
	ChatSession,
	ChatSessionSnapshot,
	ChatSnapshot,
	DraftFile,
	ScreenContextStack,
	ScreenEntry,
	TurnView,
	TurnViewOptions
} from '../client/index.js'
import { createAttachmentDraft, readTurnView } from '../client/index.js'
import { nextRevealLength, REVEAL_STEP_MS } from '../client/reveal.js'
import { respondToApproval } from '../client/session.js'
import { canSendMessage } from '../client/turn.js'

// TYPES

export interface UseChatSessionOptions {
	/** How often a streaming answer re-renders at most (default 40 ms); pass `0` for every change. Status and message-count changes always flush immediately. */
	readonly throttleMs?: number
	/** What `view` counts as progress, and whether the thread's stored page is loading. */
	readonly turnView?: TurnViewOptions
}

export type ChatSessionState = ChatSnapshot &
	ChatSessionSnapshot & {
		/** The turn view (`readTurnView`): busy, queued, problem, list status, thinking, the waiting approval and the newest answer. */
		readonly view: TurnView
		/**
		 * Answers the approval `view.pendingApproval` shows, by its id. False,
		 * and nothing sent, when that approval no longer shows: the session
		 * changed, or it was answered. A dialog passes the id it showed, so it
		 * never answers another thread's approval. Keeps its identity.
		 */
		readonly respondToApproval: (
			approvalId: string,
			approved: boolean,
			reason?: string
		) => boolean
	} & Pick<
		ChatSession,
		| 'send'
		| 'stop'
		| 'tryAgain'
		| 'regenerate'
		| 'answerApproval'
		| 'resumeRun'
		| 'clearRestoredDraft'
		| 'showStored'
		| 'resumeStream'
	>

/** A focus effect such as expo-router's `useFocusEffect`: runs the callback whenever the screen gains focus. */
export type UseFocusEffect = (effect: EffectCallback) => void

export interface UseScreenContextOptions {
	/** Your router's focus hook, such as expo-router's `useFocusEffect`; without one the screen goes on top when it mounts. */
	readonly useFocusEffect?: UseFocusEffect
}

export interface UseChatComposerOptions {
	/** The files the next message carries, such as finished uploads. */
	readonly files?: () => readonly FileUIPart[]
	/** An upload is running: nothing can be sent until it ends. */
	readonly uploading?: () => boolean
	/**
	 * Text queues while the turn runs and goes out when it ends (default
	 * `true`). With `false`, Send stays disabled until the turn ends and the
	 * text stays in the field.
	 */
	readonly queue?: boolean
}

export interface ChatComposer {
	readonly text: string
	readonly setText: (text: string) => void
	/** Send is enabled: there is text or a file, no upload runs, and a message with files (or any message, with `queue: false`) does not have to wait for a busy turn. */
	readonly canSend: boolean
	/** Sends the text and files, or queues the text while the turn runs (unless `queue` is false), and clears the text. False when nothing went out: the composer keeps it. */
	readonly submit: () => boolean
}

// HOOKS

/**
 * The session's turn and the chat's messages as hook state. The returned
 * functions keep their identity, so message rows do not re-render on every
 * chunk. A session with `resume` reattaches to a running answer on mount.
 */
export function useChatSession(
	session: ChatSession,
	options: UseChatSessionOptions = {}
): ChatSessionState {
	const throttleMs = options.throttleMs ?? DEFAULT_CHAT_THROTTLE_MS
	const subscribeChat = useMemo(
		() => throttleChatSubscribe(session.chat, throttleMs),
		[session, throttleMs]
	)
	const chat = useSyncExternalStore(
		subscribeChat,
		session.chat.getSnapshot,
		session.chat.getSnapshot
	)
	const snapshot = useSyncExternalStore(
		session.subscribe,
		session.getSnapshot,
		session.getSnapshot
	)

	useEffect(() => {
		session.resumeStream()
	}, [session])

	const reasoningVisible = options.turnView?.reasoningVisible
	const showsProgress = options.turnView?.showsProgress
	const loading = options.turnView?.loading
	const view = useMemo(
		() =>
			readTurnView(snapshot, chat, {
				...(reasoningVisible === undefined ? {} : { reasoningVisible }),
				...(showsProgress === undefined ? {} : { showsProgress }),
				...(loading === undefined ? {} : { loading })
			}),
		[snapshot, chat, reasoningVisible, showsProgress, loading]
	)
	const respond = useCallback(
		(approvalId: string, approved: boolean, reason?: string) =>
			respondToApproval(session, approvalId, approved, reason),
		[session]
	)

	return {
		...chat,
		...snapshot,
		view,
		respondToApproval: respond,
		send: session.send,
		stop: session.stop,
		tryAgain: session.tryAgain,
		regenerate: session.regenerate,
		answerApproval: session.answerApproval,
		resumeRun: session.resumeRun,
		clearRestoredDraft: session.clearRestoredDraft,
		showStored: session.showStored,
		resumeStream: session.resumeStream
	}
}

/**
 * A composer bound to a chat session: its text, whether Send is enabled, and
 * `submit`. A message the turn hands back (`restoredDraft`) returns to the
 * text once, unless the user has typed something else. A message with files
 * never queues, nor any message with `queue: false`, and nothing goes out
 * while an upload runs. Reset the attachments when `submit` returns true.
 */
export function useChatComposer(
	state: Pick<
		ChatSessionState,
		'send' | 'turn' | 'restoredDraft' | 'clearRestoredDraft'
	>,
	options: UseChatComposerOptions = {}
): ChatComposer {
	const [text, setTextState] = useState('')
	const latest = useRef({ text, state, options })
	latest.current = { text, state, options }
	// The held message applied last, so a replayed effect (StrictMode) does not apply it again.
	const applied = useRef<number | undefined>(undefined)
	const { restoredDraft, clearRestoredDraft } = state

	// The ref follows at once, so `setText(x); submit()` in one handler sends x.
	const setText = useCallback((next: string) => {
		latest.current = { ...latest.current, text: next }
		setTextState(next)
	}, [])

	useEffect(() => {
		if (restoredDraft === undefined) return
		if (applied.current === restoredDraft.sequence) return

		applied.current = restoredDraft.sequence

		if (latest.current.text.trim() === '') {
			latest.current = { ...latest.current, text: restoredDraft.text }
		}
		setTextState((current) =>
			current.trim() === '' ? restoredDraft.text : current
		)
		clearRestoredDraft(restoredDraft.sequence)
	}, [restoredDraft, clearRestoredDraft])

	const submit = useCallback((): boolean => {
		const current = latest.current

		const files = current.options.files?.() ?? []

		if (!canSend(current.text, current.state, current.options, files)) {
			return false
		}

		const sent = current.state.send(
			current.text,
			files.length > 0 ? { files } : undefined
		)

		if (sent) setText('')

		return sent
	}, [setText])

	return {
		text,
		setText,
		canSend: canSend(text, state, options, options.files?.() ?? []),
		submit
	}
}

/**
 * The files on the next message (`createAttachmentDraft`), one draft for the
 * component's life. It re-renders on every change, so `parts` and
 * `uploading` go straight into a composer's `files` and `uploading`. The
 * options are read from the latest render. Unmounting cancels every upload
 * still running, without an `onError`.
 */
export function useAttachmentDraft<TFile extends DraftFile = DraftFile>(
	options: AttachmentDraftOptions<TFile>
): AttachmentDraft<TFile> {
	const latest = useRef(options)
	latest.current = options

	const [draft] = useState(() =>
		createAttachmentDraft<TFile>({
			get maxCount() {
				return latest.current.maxCount
			},
			get name() {
				return latest.current.name
			},
			get mediaTypes() {
				return latest.current.mediaTypes
			},
			refuse: (file) => latest.current.refuse(file),
			upload: (file, meta, signal) => latest.current.upload(file, meta, signal),
			onError: (message, cause) => latest.current.onError(message, cause),
			tooMany: (max) => latest.current.tooMany(max),
			uploadFailed: (name, cause) => latest.current.uploadFailed(name, cause)
		})
	)

	useSyncExternalStore(draft.subscribe, draft.entries, draft.entries)
	useEffect(() => () => draft.reset(), [draft])

	return draft
}

/**
 * Tells the chat what this screen shows while it is mounted, on top whenever
 * it gains focus. The entry is read through the latest one rendered, so a
 * screen never registers again as its data changes.
 */
export function useScreenContext<T>(
	stack: ScreenContextStack<T>,
	entry: ScreenEntry<T>,
	options: UseScreenContextOptions = {}
): void {
	const instanceId = useId()
	const latest = useRef(entry)
	latest.current = entry

	const registered = useMemo<ScreenEntry<T>>(
		() => ({
			read: () => latest.current.read(),
			get actions() {
				return latest.current.actions
			}
		}),
		[]
	)

	const useFocus = options.useFocusEffect ?? useMountEffect

	useFocus(
		useCallback(() => {
			stack.focus(instanceId, registered)
		}, [instanceId, registered, stack])
	)

	useEffect(() => () => stack.leave(instanceId), [instanceId, stack])
}

/**
 * The part of a streaming text to show: a step of whole words every 40 ms,
 * catching up when the stream runs ahead; all of it once streaming ends.
 */
export function useWordReveal(text: string, streaming: boolean): string {
	const [state, setState] = useState(() => ({
		shownLength: streaming ? 0 : text.length,
		prevStreaming: streaming
	}))
	let shownLength = state.shownLength

	if (streaming !== state.prevStreaming) {
		shownLength = streaming ? 0 : text.length
		setState({ shownLength, prevStreaming: streaming })
	} else if (streaming && text.length < shownLength) {
		shownLength = 0
		setState({ shownLength: 0, prevStreaming: streaming })
	}

	const textRef = useRef(text)
	textRef.current = text
	const needsTick =
		streaming && nextRevealLength(text, shownLength) > shownLength

	useEffect(() => {
		if (!needsTick) {
			return
		}

		const timer = setInterval(() => {
			setState((prev) => {
				const next = nextRevealLength(textRef.current, prev.shownLength)
				return next === prev.shownLength ? prev : { ...prev, shownLength: next }
			})
		}, REVEAL_STEP_MS)

		return () => clearInterval(timer)
	}, [needsTick])

	return streaming ? text.slice(0, shownLength) : text
}

// FUNCTIONS

function canSend(
	text: string,
	state: Pick<ChatSessionState, 'turn'>,
	options: UseChatComposerOptions,
	files: readonly FileUIPart[]
): boolean {
	return canSendMessage(text, state.turn, {
		files,
		uploading: options.uploading?.() === true,
		...(options.queue === undefined ? {} : { queue: options.queue })
	})
}

function useMountEffect(effect: EffectCallback): void {
	useEffect(effect, [effect])
}
