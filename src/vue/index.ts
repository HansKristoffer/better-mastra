/**
 * Vue bindings for a chat session: the session's state and the chat's
 * messages as refs, the screen context a page registers while it is shown,
 * the streaming word reveal, and the tool cards of a message.
 */

import type { FileUIPart, UIMessage } from 'ai'
import {
	type Component,
	type ComputedRef,
	computed,
	defineComponent,
	Fragment,
	getCurrentInstance,
	getCurrentScope,
	h,
	type MaybeRefOrGetter,
	onActivated,
	onDeactivated,
	onMounted,
	onScopeDispose,
	type PropType,
	type Ref,
	type ShallowRef,
	shallowRef,
	toValue,
	watch
} from 'vue'

import type {
	AttachmentDraft,
	AttachmentDraftOptions,
	Card,
	CardRegistry,
	CardSchemas,
	ChangeMark,
	ChatSession,
	ChatSessionSnapshot,
	ChatSessions,
	ChatSnapshot,
	PendingApproval,
	DraftFile,
	PendingChange,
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
	/** How often a streaming answer updates the refs at most (default 40 ms); pass `0` for every change. Status and message-count changes always flush immediately. */
	readonly throttleMs?: number
	/** What `view` counts as progress, read reactively: `() => ({ reasoningVisible: settings.showThinking })`. */
	readonly turnView?: MaybeRefOrGetter<TurnViewOptions | undefined>
}

export interface ChatSessionRefs extends Pick<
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
> {
	readonly messages: ComputedRef<ChatSnapshot['messages']>
	readonly status: ComputedRef<ChatSnapshot['status']>
	readonly error: ComputedRef<ChatSnapshot['error']>
	readonly turn: ComputedRef<ChatSessionSnapshot['turn']>
	readonly restoredDraft: ComputedRef<ChatSessionSnapshot['restoredDraft']>
	readonly changeMarks: ComputedRef<ChatSessionSnapshot['changeMarks']>
	readonly replySuggestions: ComputedRef<
		ChatSessionSnapshot['replySuggestions']
	>
	readonly answerComplete: ComputedRef<ChatSessionSnapshot['answerComplete']>
	/** The turn view (`readTurnView`): busy, queued, problem, list status, thinking, the waiting approval and the newest answer. */
	readonly view: ComputedRef<TurnView>
	/**
	 * Answers the approval `view.pendingApproval` shows, by its id. False, and
	 * nothing sent, when that approval no longer shows: the thread switched,
	 * or it was answered. A dialog passes the id it showed, so it never
	 * answers another thread's approval.
	 */
	readonly respondToApproval: (
		approvalId: string,
		approved: boolean,
		reason?: string
	) => boolean
}

export interface LoadedChatThread {
	readonly messages: readonly UIMessage[]
	readonly pendingChanges?: readonly PendingChange[]
}

export interface UseChatThreadOptions extends UseChatSessionOptions {
	readonly sessions: ChatSessions
	readonly threadId: MaybeRefOrGetter<string>
	/** Loads the thread's stored messages and pending changes whenever `threadId` changes or `reload()` runs. */
	readonly load?: (
		threadId: string,
		options: { readonly signal: AbortSignal }
	) => Promise<LoadedChatThread | undefined>
}

export interface ChatThreadRefs extends ChatSessionRefs {
	readonly threadId: ComputedRef<string>
	readonly session: ComputedRef<ChatSession>
	/** The first waiting approval of the active thread's turn, with its tool's input, or `null` when none waits. */
	readonly pendingApproval: ComputedRef<PendingApproval | null>
	readonly loading: ComputedRef<boolean>
	readonly loadError: ComputedRef<unknown>
	readonly reload: () => Promise<void>
}

/** The component for each card kind, which gets the card as its `card` prop; `silent` draws nothing and needs none. */
export type CardComponents<S extends CardSchemas> = {
	readonly [K in Exclude<Card<S>['kind'], 'silent'>]: Component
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
	readonly parts: readonly ToolPart[]
	readonly registry: FoldsToolParts<S>
	readonly cards: CardComponents<S>
	/** Wraps each run of steps, such as an activity list; it gets the run as its `cards` prop, with `working` and `failed`. */
	readonly steps?: Component
	/** The turn view's `busy`: each run of steps gets `working` and `failed` props (`fold`). */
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
	/** The files the next message carries, such as finished uploads. Read reactively. */
	readonly files?: () => readonly FileUIPart[]
	/** An upload is running: nothing can be sent until it ends. Read reactively. */
	readonly uploading?: () => boolean
	/**
	 * Text queues while the turn runs and goes out when it ends (default
	 * `true`). With `false`, Send stays disabled until the turn ends and the
	 * text stays in the field.
	 */
	readonly queue?: boolean
}

export interface ChatComposerRefs {
	/** The composer's text, for `v-model`. */
	readonly text: Ref<string>
	/** Send is enabled: there is text or a file, no upload runs, and a message with files (or any message, with `queue: false`) does not have to wait for a busy turn. */
	readonly canSend: ComputedRef<boolean>
	/** Sends the text and files, or queues the text while the turn runs (unless `queue` is false), and clears the text. False when nothing went out: the composer keeps it. */
	readonly submit: () => boolean
}

// COMPOSABLES

/**
 * The chat's messages, status and error, and the session's turn, as
 * computed refs. Accepts either a single `ChatSession` or a reactive getter/ref
 * to switch sessions cleanly. A session with `resume` reattaches to a running
 * answer once mounted (SSR-safe).
 */
export function useChatSession(
	session: MaybeRefOrGetter<ChatSession>,
	options: UseChatSessionOptions = {}
): ChatSessionRefs {
	const throttleMs = options.throttleMs ?? DEFAULT_CHAT_THROTTLE_MS
	const current = () => toValue(session)
	const chat = shallowRef(current().chat.getSnapshot())
	const snapshot = shallowRef(current().getSnapshot())
	const inComponent = getCurrentInstance() !== null
	let mounted = !inComponent
	let unsubscribeChat: (() => void) | undefined
	let unsubscribeSession: (() => void) | undefined

	const detach = () => {
		unsubscribeChat?.()
		unsubscribeSession?.()
		unsubscribeChat = undefined
		unsubscribeSession = undefined
	}

	const attach = (target: ChatSession) => {
		detach()
		chat.value = target.chat.getSnapshot()
		snapshot.value = target.getSnapshot()
		unsubscribeChat = throttleChatSubscribe(
			target.chat,
			throttleMs
		)(() => {
			chat.value = target.chat.getSnapshot()
		})
		unsubscribeSession = target.subscribe(() => {
			snapshot.value = target.getSnapshot()
		})
		if (mounted) {
			target.resumeStream()
		}
	}

	watch(current, attach, { immediate: true })

	if (inComponent) {
		onMounted(() => {
			mounted = true
			current().resumeStream()
		})
	}

	if (getCurrentScope() !== undefined) {
		onScopeDispose(detach)
	}

	return {
		messages: computed(() => chat.value.messages),
		status: computed(() => chat.value.status),
		error: computed(() => chat.value.error),
		turn: computed(() => snapshot.value.turn),
		restoredDraft: computed(() => snapshot.value.restoredDraft),
		changeMarks: computed(() => snapshot.value.changeMarks),
		replySuggestions: computed(() => snapshot.value.replySuggestions),
		answerComplete: computed(() => snapshot.value.answerComplete),
		view: computed(() =>
			readTurnView(snapshot.value, chat.value, toValue(options.turnView))
		),
		respondToApproval: (approvalId, approved, reason) =>
			respondToApproval(current(), approvalId, approved, reason),
		send: (...args) => current().send(...args),
		stop: () => current().stop(),
		tryAgain: () => current().tryAgain(),
		regenerate: (...args) => current().regenerate(...args),
		answerApproval: (...args) => current().answerApproval(...args),
		resumeRun: (...args) => current().resumeRun(...args),
		clearRestoredDraft: (...args) => current().clearRestoredDraft(...args),
		showStored: (...args) => current().showStored(...args),
		resumeStream: () => current().resumeStream()
	}
}

/**
 * The files on the next message (`createAttachmentDraft`), with reactive
 * reads: `entries()` in a template, and `parts` and `uploading` straight into
 * a composer's `files` and `uploading`. When the scope ends, listening
 * stops and every upload still running is cancelled, without an `onError`.
 */
export function useAttachmentDraft<TFile extends DraftFile = DraftFile>(
	options: AttachmentDraftOptions<TFile>
): AttachmentDraft<TFile> {
	const draft = createAttachmentDraft(options)
	const entries = shallowRef(draft.entries())
	const parts = shallowRef(draft.parts())
	const unsubscribe = draft.subscribe(() => {
		entries.value = draft.entries()
		parts.value = draft.parts()
	})

	if (getCurrentScope() !== undefined) {
		onScopeDispose(() => {
			unsubscribe()
			draft.reset()
		})
	}

	return {
		...draft,
		entries: () => entries.value,
		parts: () => parts.value,
		uploading: () => entries.value.some((entry) => entry.uploading)
	}
}

/**
 * Binds a reactive `threadId` to a `ChatSessions` registry: switches focus,
 * subscribes to the active session's refs, and loads stored history with a
 * race-safe stale-load guard.
 */
export function useChatThread(options: UseChatThreadOptions): ChatThreadRefs {
	const threadId = computed(() => toValue(options.threadId))
	const session = computed(() => options.sessions.get(threadId.value))
	const refs = useChatSession(session, options)
	const loading = shallowRef(false)
	const loadError = shallowRef<unknown>(undefined)
	const inComponent = getCurrentInstance() !== null
	let mounted = !inComponent
	let loadToken = 0
	let loadController: AbortController | undefined

	const abortLoad = () => {
		loadController?.abort()
		loadController = undefined
	}

	const reload = async (): Promise<void> => {
		abortLoad()
		loadToken += 1
		const token = loadToken
		const id = threadId.value
		const target = session.value

		if (!options.load) {
			loading.value = false
			loadError.value = undefined
			return
		}

		const controller = new AbortController()
		loadController = controller
		loading.value = true
		loadError.value = undefined

		try {
			const loaded = await options.load(id, { signal: controller.signal })
			if (token !== loadToken || controller.signal.aborted) {
				return
			}

			if (loaded !== undefined) {
				target.showStored({
					messages: [...loaded.messages],
					pendingChanges: loaded.pendingChanges ?? []
				})
			}
		} catch (error) {
			if (token === loadToken && !controller.signal.aborted) {
				loadError.value = error
			}
		} finally {
			if (token === loadToken) {
				loading.value = false
				if (loadController === controller) {
					loadController = undefined
				}
			}
		}
	}

	const activate = (id: string) => {
		if (!mounted) return
		options.sessions.focus(id)
		void reload()
	}

	watch(threadId, activate, { immediate: true })

	if (inComponent) {
		onMounted(() => {
			mounted = true
			activate(threadId.value)
		})
	}

	if (getCurrentScope() !== undefined) {
		onScopeDispose(() => {
			loadToken += 1
			abortLoad()
		})
	}

	const view = computed(() =>
		readTurnView(
			{ turn: refs.turn.value, changeMarks: refs.changeMarks.value },
			{ messages: refs.messages.value, error: refs.error.value },
			{ ...toValue(options.turnView), loading: loading.value }
		)
	)

	return {
		...refs,
		threadId,
		session,
		view,
		pendingApproval: computed(() => view.value.pendingApproval),
		loading: computed(() => loading.value),
		loadError: computed(() => loadError.value),
		reload
	}
}

/**
 * A composer bound to a chat session or thread: its text, whether Send is
 * enabled, and `submit`. A message the turn hands back (`restoredDraft`)
 * returns to the text once, unless the user has typed something else. A
 * message with files never queues, nor any message with `queue: false`, and
 * nothing goes out while an upload runs. Reset the attachments when `submit`
 * returns true.
 */
export function useChatComposer(
	thread: Pick<
		ChatSessionRefs,
		'send' | 'turn' | 'restoredDraft' | 'clearRestoredDraft'
	>,
	options: UseChatComposerOptions = {}
): ChatComposerRefs {
	const text = shallowRef('')
	const files = () => options.files?.() ?? []
	const canSend = computed(() => {
		if (options.uploading?.() === true) return false

		const hasFiles = files().length > 0
		// A message with files cannot be held while the turn runs, nor any with `queue: false`.
		if (
			(hasFiles || options.queue === false) &&
			isChatTurnBusy(thread.turn.value)
		) {
			return false
		}

		return hasFiles || text.value.trim() !== ''
	})

	watch(
		thread.restoredDraft,
		(draft) => {
			if (draft === undefined) return
			if (text.value.trim() === '') text.value = draft.text
			thread.clearRestoredDraft(draft.sequence)
		},
		{ immediate: true }
	)

	const submit = (): boolean => {
		if (!canSend.value) return false

		const attached = files()
		const sent = thread.send(
			text.value,
			attached.length > 0 ? { files: attached } : undefined
		)

		if (sent) text.value = ''

		return sent
	}

	return { text, canSend, submit }
}

/**
 * Tells the chat what this page shows: on top when it mounts, again when a
 * kept-alive page is shown again, off the stack when it unmounts, deactivates,
 * or `enabled` turns false (a drawer that closed).
 */
export function useScreenContext<T>(
	stack: ScreenContextStack<T>,
	entry: ScreenEntry<T>,
	options: { readonly enabled?: MaybeRefOrGetter<boolean> } = {}
): void {
	nextInstanceId += 1
	const instanceId = `screen-${nextInstanceId}`
	const sync = () => {
		if (toValue(options.enabled ?? true)) {
			stack.focus(instanceId, entry)
		} else {
			stack.leave(instanceId)
		}
	}

	if (getCurrentInstance() === null) {
		sync()
	} else {
		onMounted(sync)
		onActivated(sync)
		onDeactivated(() => stack.leave(instanceId))
	}

	watch(() => toValue(options.enabled ?? true), sync)

	if (getCurrentScope() !== undefined) {
		onScopeDispose(() => stack.leave(instanceId))
	}
}

/**
 * The part of a streaming text to show: a step of whole words every 40 ms,
 * catching up when the stream runs ahead; all of it once streaming ends.
 * Stops its timer whenever caught up so idle/paused streams burn no CPU.
 */
export function useWordReveal(
	text: MaybeRefOrGetter<string>,
	streaming: MaybeRefOrGetter<boolean>
): Readonly<ShallowRef<string>> {
	let prevStreaming = toValue(streaming)
	let shownLength = prevStreaming ? 0 : toValue(text).length
	const shown = shallowRef(toValue(text).slice(0, shownLength))
	let timer: ReturnType<typeof setInterval> | undefined

	const stopTimer = () => {
		clearInterval(timer)
		timer = undefined
	}

	watch(
		[() => toValue(text), () => toValue(streaming)],
		([current, isStreaming]) => {
			if (!isStreaming) {
				prevStreaming = false
				stopTimer()
				shownLength = current.length
				shown.value = current

				return
			}

			if (!prevStreaming || current.length < shownLength) {
				shownLength = 0
				shown.value = ''
			}
			prevStreaming = true

			if (nextRevealLength(current, shownLength) <= shownLength) {
				stopTimer()
				return
			}

			timer ??= setInterval(() => {
				const latest = toValue(text)
				const next = nextRevealLength(latest, shownLength)
				if (next <= shownLength) {
					stopTimer()
					return
				}
				shownLength = next
				shown.value = latest.slice(0, shownLength)
				if (nextRevealLength(latest, shownLength) <= shownLength) {
					stopTimer()
				}
			}, REVEAL_STEP_MS)
		},
		{ immediate: true }
	)

	if (getCurrentScope() !== undefined) {
		onScopeDispose(stopTimer)
	}

	return shown
}

// COMPONENTS

const ToolPartsImpl = defineComponent({
	name: 'ToolParts',
	props: {
		parts: { type: Array as PropType<readonly ToolPart[]>, required: true },
		/** Only `fold` is read, which every registry's narrower cards fit. */
		registry: {
			type: Object as PropType<FoldsToolParts<CardSchemas>>,
			required: true
		},
		cards: {
			type: Object as PropType<CardComponents<CardSchemas>>,
			required: true
		},
		/** Wraps each run of steps, such as an activity list; it gets the run as its `cards` prop, with `working` and `failed`. */
		steps: {
			type: [Object, Function] as PropType<Component>,
			default: undefined
		},
		busy: { type: Boolean, default: undefined },
		waiting: { type: Boolean, default: undefined },
		changeMarks: {
			type: Map as PropType<ReadonlyMap<string, ChangeMark>>,
			default: undefined
		},
		messageId: { type: String, default: undefined },
		latestAssistantId: { type: String, default: undefined },
		last: { type: Boolean, default: false }
	},
	setup(props) {
		const drawCard = (card: Card<CardSchemas>) =>
			card.kind === 'silent'
				? null
				: h(props.cards[card.kind] as Component, {
						key: card.part.toolCallId,
						card
					})

		return () =>
			h(
				Fragment,
				props.registry
					.fold(props.parts, {
						...(props.busy === undefined ? {} : { busy: props.busy }),
						...(props.waiting === undefined ? {} : { waiting: props.waiting }),
						...(props.changeMarks === undefined
							? {}
							: { changeMarks: props.changeMarks }),
						messageId: props.messageId,
						latestAssistantId: props.latestAssistantId,
						last: props.last
					})
					.map((item) => {
						if (item.kind === 'card') {
							return drawCard(item.card)
						}

						const drawn = item.cards.map(drawCard)

						return props.steps === undefined
							? h(Fragment, { key: item.key }, drawn)
							: h(
									props.steps,
									{
										key: item.key,
										cards: item.cards,
										working: item.working ?? false,
										failed: item.failed ?? 0
									},
									() => drawn
								)
					})
			)
	}
})

/** Draws the cards of neighbouring tool parts, with each run of steps folded into `steps` when given. */
export const ToolParts = ToolPartsImpl as unknown as new <
	S extends CardSchemas = CardSchemas
>(
	props: ToolPartsProps<S>
) => {
	$props: ToolPartsProps<S>
}

// FUNCTIONS

let nextInstanceId = 0

function respondToApproval(
	session: ChatSession,
	approvalId: string,
	approved: boolean,
	reason: string | undefined
): boolean {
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
}
