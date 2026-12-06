/**
 * Vue bindings for a chat session: the session's state and the chat's
 * messages as refs, a thread's session and stored history, the composer, the
 * attachments of the next message, and the screen context a page registers
 * while it is shown.
 */

import type { FileUIPart, UIMessage } from 'ai'
import {
	type ComputedRef,
	computed,
	getCurrentInstance,
	getCurrentScope,
	type MaybeRefOrGetter,
	onActivated,
	onDeactivated,
	onMounted,
	onScopeDispose,
	type Ref,
	shallowRef,
	toValue,
	watch
} from 'vue'

import {
	DEFAULT_CHAT_THROTTLE_MS,
	throttleChatSubscribe
} from '../client/chat.js'
import type {
	AttachmentDraft,
	AttachmentDraftOptions,
	ChatSession,
	ChatSessionSnapshot,
	ChatSessions,
	ChatSnapshot,
	DraftFile,
	PendingApproval,
	PendingChange,
	ScreenContextStack,
	ScreenEntry,
	TurnView,
	TurnViewOptions
} from '../client/index.js'
import { createAttachmentDraft, readTurnView } from '../client/index.js'
import { respondToApproval } from '../client/session.js'
import { canSendMessage } from '../client/turn.js'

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
	const loading = shallowRef(false)
	const refs = useChatSession(session, {
		...options,
		turnView: () => ({ ...toValue(options.turnView), loading: loading.value })
	})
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

	return {
		...refs,
		threadId,
		session,
		pendingApproval: computed(() => refs.view.value.pendingApproval),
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
	const canSend = computed(() =>
		canSendMessage(text.value, thread.turn.value, {
			files: files(),
			uploading: options.uploading?.() === true,
			...(options.queue === undefined ? {} : { queue: options.queue })
		})
	)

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
 * kept-alive page is shown again, off the stack when it unmounts or
 * deactivates.
 */
export function useScreenContext<T>(
	stack: ScreenContextStack<T>,
	entry: ScreenEntry<T>
): void {
	nextInstanceId += 1
	const instanceId = `screen-${nextInstanceId}`
	const sync = () => stack.focus(instanceId, entry)

	if (getCurrentInstance() === null) {
		sync()
	} else {
		onMounted(sync)
		onActivated(sync)
		onDeactivated(() => stack.leave(instanceId))
	}

	if (getCurrentScope() !== undefined) {
		onScopeDispose(() => stack.leave(instanceId))
	}
}

// FUNCTIONS

let nextInstanceId = 0
