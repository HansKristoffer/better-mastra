/**
 * React bindings for a chat session: the session's state and the chat's
 * messages as hook state, the screen context a screen registers while it has
 * focus, the streaming word reveal, and the tool cards of a message. Works
 * the same in React Native: nothing here touches the DOM.
 */

import type { FileUIPart } from 'ai'
import {
	type ComponentType,
	createElement,
	type EffectCallback,
	Fragment,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore
} from 'react'

import type {
	AttachmentDraft,
	AttachmentDraftOptions,
	Card,
	CardRegistry,
	CardSchemas,
	ChangeMark,
	ChatSession,
	ChatSessionSnapshot,
	ChatSnapshot,
	DraftFile,
	ScreenContextStack,
	ScreenEntry,
	ToolPart,
	TurnView,
	TurnViewOptions
} from '../client/index.js'
import {
	createAttachmentDraft,
	DEFAULT_CHAT_THROTTLE_MS,
	isChatTurnBusy,
	nextRevealLength,
	pendingApproval,
	REVEAL_STEP_MS,
	readTurnView,
	throttleChatSubscribe
} from '../client/index.js'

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
	/** False takes the screen off the stack, for a drawer that is closed. */
	readonly enabled?: boolean
}

/** The component for each card kind; `silent` draws nothing and needs none. */
export type CardComponents<S extends CardSchemas> = {
	readonly [K in Exclude<Card<S>['kind'], 'silent'>]: ComponentType<{
		readonly card: Extract<Card<S>, { kind: K }>
	}>
}

/** A run of steps as a `fold` of the app's own may give it, without `working` and `failed`. */
type WithOptionalSummary<Item> = Item extends { readonly kind: 'steps' }
	? Omit<Item, 'working' | 'failed'> & {
			readonly working?: boolean
			readonly failed?: number
		}
	: Item

/** What `ToolParts` reads of a registry: `createCardRegistry`'s, or the app's own `fold`. */
export interface FoldsToolParts<S extends CardSchemas> {
	readonly fold: (
		parts: readonly ToolPart[],
		options?: Parameters<CardRegistry<S>['fold']>[1]
	) => readonly WithOptionalSummary<
		ReturnType<CardRegistry<S>['fold']>[number]
	>[]
}

export interface ToolPartsProps<S extends CardSchemas> {
	/** Neighbouring tool parts of one message, such as a `tools` block of `toMessageBlocks`. */
	readonly parts: readonly ToolPart[]
	readonly registry: FoldsToolParts<S>
	readonly cards: CardComponents<S>
	/** Wraps each run of steps, such as an activity list; the steps draw one after another when left out. */
	readonly Steps?: ComponentType<{
		readonly cards: readonly Card<S>[]
		readonly children?: ReactNode
		/** The turn is busy and a step runs, or the run ends the message (`last`). */
		readonly working: boolean
		/** How many steps failed. */
		readonly failed: number
	}>
	/** The turn view's `busy`: each run of steps gets `working` and `failed` (`fold`). */
	readonly busy?: boolean
	/** The turn view's `waiting`. */
	readonly waiting?: boolean
	/** The turn view's `changeMarks`: a step the session marked counts as `toolPartStatus` reads it. */
	readonly changeMarks?: ReadonlyMap<string, ChangeMark>
	/** The id of the message these parts are in. With `latestAssistantId`, an older answer ignores `busy` and `waiting`. */
	readonly messageId?: string | undefined
	/** The turn view's `latestAssistantId`. */
	readonly latestAssistantId?: string | undefined
	/** These parts end the message, so the last run of steps stays `working` while busy. */
	readonly last?: boolean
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
	const respondToApproval = useCallback(
		(approvalId: string, approved: boolean, reason?: string): boolean => {
			const shown = pendingApproval(
				session.getSnapshot().turn,
				session.chat.getSnapshot().messages
			)

			if (shown?.approvalId !== approvalId) return false

			session.answerApproval({
				approvalId,
				approved,
				...(reason === undefined ? {} : { reason })
			})

			return true
		},
		[session]
	)

	return {
		...chat,
		...snapshot,
		view,
		respondToApproval,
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

		if (!canSendWith(current.text, current.state, current.options)) {
			return false
		}

		const files = current.options.files?.() ?? []
		const sent = current.state.send(
			current.text,
			files.length > 0 ? { files } : undefined
		)

		if (sent) setText('')

		return sent
	}, [setText])

	return { text, setText, canSend: canSendWith(text, state, options), submit }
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
	const enabled = options.enabled ?? true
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
			if (enabled) {
				stack.focus(instanceId, registered)
			} else {
				stack.leave(instanceId)
			}
		}, [enabled, instanceId, registered, stack])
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

// COMPONENTS

/** Draws the cards of neighbouring tool parts, with each run of steps folded. */
export function ToolParts<S extends CardSchemas>({
	parts,
	registry,
	cards,
	Steps,
	busy,
	waiting,
	changeMarks,
	messageId,
	latestAssistantId,
	last = false
}: ToolPartsProps<S>): ReactNode {
	return createElement(
		Fragment,
		null,
		registry
			.fold(parts, {
				...(busy === undefined ? {} : { busy }),
				...(waiting === undefined ? {} : { waiting }),
				...(changeMarks === undefined ? {} : { changeMarks }),
				messageId,
				latestAssistantId,
				last
			})
			.map((item) => {
				if (item.kind === 'card') {
					return drawCard(item.key, item.card, cards)
				}

				const drawn = item.cards.map((card) =>
					drawCard(card.part.toolCallId, card, cards)
				)

				return Steps === undefined
					? createElement(Fragment, { key: item.key }, drawn)
					: createElement(
							Steps,
							{
								key: item.key,
								cards: item.cards,
								working: item.working ?? false,
								failed: item.failed ?? 0
							},
							drawn
						)
			})
	)
}

// FUNCTIONS

function drawCard<S extends CardSchemas>(
	key: string,
	card: Card<S>,
	cards: CardComponents<S>
): ReactNode {
	if (card.kind === 'silent') {
		return null
	}

	// The registry resolved `card` for its own kind, so its component takes it.
	const component = cards[
		card.kind as Exclude<Card<S>['kind'], 'silent'>
	] as ComponentType<{
		readonly card: Card<S>
	}>

	return createElement(component, { key, card })
}

function canSendWith(
	text: string,
	state: Pick<ChatSessionState, 'turn'>,
	options: UseChatComposerOptions
): boolean {
	if (options.uploading?.() === true) return false

	const hasFiles = (options.files?.() ?? []).length > 0
	// A message with files cannot be held while the turn runs, nor any with `queue: false`.
	if ((hasFiles || options.queue === false) && isChatTurnBusy(state.turn)) {
		return false
	}

	return hasFiles || text.trim() !== ''
}

function useMountEffect(effect: EffectCallback): void {
	useEffect(effect, [effect])
}
