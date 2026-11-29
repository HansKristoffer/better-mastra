# Upgrading better-mastra

What an app changes when it moves to a new version: the removed exports with their replacements, the wiring as code, and what to check afterwards. One section per release that needs any of it, newest first. Read every section after the version you are on. `CHANGELOG.md` beside this file lists everything else a release changed.

Both files ship in the package, so the installed copy is at `node_modules/better-mastra/UPGRADING.md`.

## After every upgrade: one copy of each peer

better-mastra imports `@mastra/core`, `ai` and `zod` as peers. With two copies installed, its classes are not your classes (a `RequestContext`, a zod schema), which fails when the code runs, not at the typecheck. List the installed versions:

```sh
bun pm ls --all | grep -E " (@mastra/core|zod|ai)@" | sed -E 's/^[^@a-z]*//' | sort -u
```

Each name must appear on one line. With npm, `npm ls @mastra/core zod ai` shows the same and which package pulled in a second copy. Fix a duplicate by moving your own dependency into the range in better-mastra's `peerDependencies`.

## 0.13.0

No export was removed or renamed, and no existing union requires new switch cases.

### Default behaviour changes

- **hanzio `^5.0.0`.** better-mastra now depends on hanzio 5, so an app on hanzio 5 installs one copy instead of two. An app still on hanzio 3 or 4 gets a second copy for better-mastra until it upgrades (hanzio's README has **Migrating to 4.0** and **Migrating to 5.0**). Check afterwards: `bun pm ls --all | grep " hanzio@"` lists one version.
- **`createEmbedder` refuses a vector with a value that is not a finite number** (`NaN`, `Infinity`, not a number), as it refuses one of the wrong length: the query or batch throws `Embedding value <i> is not a finite number` instead of storing it. Nothing to change; a provider that sent such vectors now shows up in the error log.
- **`fold` counts what `toolPartStatus` counts.** `registry.fold(parts, view)` read each step with only `busy` and `waiting`, so a step the session marked `expired` or `movedOn` (`changeMarks`) counted as waiting, not failed, and the group's `failed` could disagree with the step's own card. It now passes `changeMarks` (and `messageId`, `latestAssistantId`) on. Check afterwards: an activity list over an approval the server no longer has shows it as failed.

### Worth adopting

- **Pass the message to `toolPartStatus`.** The turn view's `busy` and `waiting` are about the newest answer, so a call cut off in an older answer (no result) read `running` while a new answer streamed. Pass the part's message and the newest answer's id, which the view already carries:

  ```ts
  toolPartStatus(part, { ...view, messageId: message.id })
  registry.fold(parts, { ...view, messageId: message.id, last })
  ```

  `<ToolParts>` takes the same as props, in Vue and React: pass `changeMarks`, `messageId` and `latestAssistantId` beside `busy` and `waiting`. In an older answer, `fold` keeps each group's `working` false. Check afterwards: send a message after an answer that was cut off mid-call. The old call reads `failed`, and the new answer's calls still read `running`.
- **`foldToolParts(parts, { isStep, ...view, last })`** (`better-mastra/client`) is `registry.fold` for an app without a card registry. It replaces a hand-written grouping of step parts and its `working`/`failed` summary. Its groups are `{ kind: 'part', part }` and `{ kind: 'steps', parts, working, failed }`, keyed by the first part's tool call id.
- **`admitUserRequest({ redis })` takes Bun's `RedisClient`** (or anything with a raw `send(command, args)`, such as hanzio's `createManagedRedis`) and sends its script by SHA itself. It replaces the `createLuaScript` glue around `runScript`:

  ```ts
  // before
  const admissionScript = createLuaScript(
  	(command, args) => redisClient.send(command, args),
  	USER_REQUEST_ADMISSION_SCRIPT
  )
  await admitUserRequest({
  	runScript: (_script, keys, args) => admissionScript(keys, args.map(String)),
  	...rest
  })
  // after
  await admitUserRequest({ redis: redisClient, ...rest })
  ```

  Check afterwards: the counts carry on (same keys), and a request over the limit is still refused with `usage_limited`.
- **`createEmbedder({ queryMaxRetries, onRequest })` and `embedMany(values, context, { onBatch })`** (`better-mastra/embeddings`): retries for queries on their own, a hook per provider request with its `ms` for a slow-query log (it replaces a timing model middleware), and a callback per finished batch so an indexer saves batch by batch.
- **`useChatComposer(thread, { queue: false })`** (`better-mastra/vue`, `better-mastra/react`) keeps Send disabled while an answer streams, instead of queueing the text. It replaces a `canSend && !view.busy` wrapper around the composer. The default (`true`) queues as before.

## 0.12.0

No export was removed or renamed, and no existing union requires new switch cases. Dictation moves to the Soniox model that keeps working after 2026-12-15, one eval check now catches writes it used to miss, and `createMcpRelay` sends only the fields a tool declares for an object hidden input. New helpers replace glue the apps wrote by hand: eval adapters, thread schemas and route shorthands on the server, the turn view, composer, tool status and dictation field in the chat clients, a new `better-mastra/attachments` for files on chat messages, and `better-mastra/mcp-relay/mastra` for relayed MCP tools as agent tools. `createEmbedder` gains opt-in input caps, token-budget batches, rejected-input splitting and budgeted, hedged queries.

### Default behaviour changes

- **Dictation uses Soniox `stt-rt-v6`.** `SONIOX_DEFAULT_MODEL`, and so `issueSonioxTemporaryKey` without a `model`, moved from `stt-rt-v5` to `stt-rt-v6`, because Soniox removes v5 on 2026-12-15. The websocket config is unchanged. If you pinned `model: 'stt-rt-v5'` or kept your own constant for it, drop it. Check afterwards: dictate one sentence in each language you hint, and confirm the transcript still arrives word by word.
- **An eval `cost` gets a `modelId` in its first argument.** `runEvalCase` now hands `cost` the report with `modelId` set to the model under evaluation when the report names none, where it was `undefined`, and adds `usage` (the token totals) and `steps` (`null` when the report has none), the fields `llms.cost` reads. A `cost` that read `usage.modelId ?? modelId` prices as before. One that took a missing `usage.modelId` to mean "the model under evaluation" gets that model there now, and the second argument is unchanged.
- **`noWrites` counts dry-run writes without an `isWrite`.** `expectationChecks` and `checkTrace` used to count only held approvals as writes unless the app passed `isWrite`, so a case with `expect: { noWrites: true }` passed while the model called a write tool. A call whose output is the dry-run marker (`isDryRunResult(call.output)`, which every `defineTool` tool that is not tier `read` returns in an eval run) now always counts as a write, and the app's `isWrite` adds to it instead of replacing it.

  **Check afterwards.** Run the suites that hold `noWrites` cases. A case that starts failing with `changes nothing: wrote with <tool>` was passing wrongly before: the model wrote. Fix the prompt or the case, not the check. An `isWrite` that only restated `tier !== 'read'` for server tools can shrink to the client actions that edit something, such as a page action that saves a form.
- **A stored approval carries its tool's input.** `rebuildPendingApprovals`, and so `showStored`, gives a restored approval part without an `input` the one the server listed in `pendingChanges`, so the change the turn waits for has it too. `pendingApproval(turn, messages)` takes the messages as a new, optional second argument and fills a missing `input` from the matching tool part, newest message first. Vue's `useChatThread().pendingApproval` now does this, and is typed `PendingApproval` (an approval whose `input` is always present). Check afterwards: an app-side lookup of the approval's input (`toolInputOf`, `findPendingApproval`) can go; `pendingApproval` returns a copy, not the change object, when it filled the input.
- **An object-valued hidden input sends only what the tool lists.** When a tool's input schema lists `properties` for a hidden input, `createMcpRelay` now sends only those properties of the object the `hiddenInputs` function returns, and drops undefined values. A nested object is cut down the same way, by its property's own schema. Before, it sent the whole object. A schema with `additionalProperties: true` (or a schema) still gets the whole object, and a value that is not an object (a string, an array) is sent as it is. Check: a relay whose `hiddenInputs` returns an object with fields the remote's schema does not list no longer sends them. If the remote needs them, it has to list them. A relay that passes no `hiddenInputs` sends exactly what it sent before.
- **A hidden-input function gets a second argument, `{ tool }`.** This is the tool as the remote lists it, with the hidden input still in its schema. Existing one-argument functions keep working.
- **`onUnauthorized(caller, { headers, signal })` is new and optional.** Without it, a 401 is a tool error, as before. It runs within the call's deadline: `signal` aborts once the call times out or its caller aborts, and the call stops waiting for it then.

### Type changes

- **`createEmbedder` options.** Options typed `Parameters<typeof createEmbedder>[0]` and passed to `createEmbedder<TContext>(…)` stop typechecking, because they may now hold `onRejectedInput`. Type them `EmbedderOptions<TContext>` instead.

### Worth adopting

- **Eval adapters in `runEvalCase`.** Replace a hand-written `cost` closure, the usage remap, the refusal check and the cleanup `.catch`:

  ```ts
  runEvalCase({
  	cost: llms.cost, // the registry's `cost`, as it is
  	cleanup: memory, // a failed delete is swallowed
  	runTurn: async ({ reportUsage, ...input }) =>
  		runMyChatTurn(/* … */, {
  			sinks: { usage: (event) => reportUsage(toEvalUsage(event)) }
  		}) // a ChatTurnResult as it is; a refusal fails the turn with its code
  })
  ```

  `toEvalUsage` takes the library's usage event (`totalUsage`, `steps`). If your `sinks.usage` hands on your own record instead, pass it the library's event, or keep that one mapping.
- **`caseJudge(judge, { buckets, context? })`** from `better-mastra/evals` builds the judge's task from the bucket prose, the expected tools and `expect.expectations`, which nothing read before: `judge: caseJudge(myJudge, { buckets, context: (testCase) => ({ organizationId: … }) })`. It replaces a hand-written task builder and judge wrapper in `evals.config.ts`. `caseTask` builds the same task for a judge called by hand.
- **Thread wire schemas** in `better-mastra/protocol`: `listThreadsInputSchema`, `getThreadInputSchema`, `deleteThreadInputSchema`, `threadSummarySchema` and `pendingChangeSchema`. They replace hand-written list, get and delete inputs and a zod copy of `PendingChange`. Narrow the id with `.extend({ threadId: z.uuid() })`, change the `perPage` default with `.extend({ perPage: listThreadsInputSchema.shape.perPage.unwrap().default(30) })`, and keep a non-null title with `threadSummarySchema.extend({ title: z.string() })`.
- **`createChatRoute({ bodySchema })`** in `better-mastra/hono` replaces `parseBody: (json) => parseChatTurnBody(mySchema, json)`. Type such options `ChatRouteSchemaOptions`; `ChatRouteOptions` stays the interface with `parseBody`, so an app's options interface that extends it still compiles.
- **`threads.ownsThread(scope, threadId)`** on `createThreadHandlers({ resumable, … })` replaces the route's own `ownsThread({ memory, threadId, resumable, resourceId: … })`, so the caller-to-resource mapping lives in one place less: `ownsThread: (threadId, caller) => threads.ownsThread(scopeOf(caller), threadId)`. With `belongsTo`, a first turn still running before its thread is stored answers `undefined` (reconnect 204, stop `{ stopped: false }`) to every caller, its author too, because the live stream knows the resource and not who started it: on a resource several people share, another member must not reach it. Without `belongsTo` the stream's resource decides, as before.
- **`deleteResourceThreads({ memory, resourceId, agent })`** in `better-mastra/turn` replaces a list-and-delete loop over a person's or an organization's threads. Pass the agent: a loop that calls plain `memory.deleteThread` leaves suspended-run snapshots, which can quote user data, behind. A delete that fails partway leaves the thread listed, so running it again finishes the purge.
- **`sweepAbandonedRuns({ memory, olderThan, lock })`** replaces the `getStore('workflows')` lookup and a hand-written `withLock`.
- **`clientActionToolSet(clientTools, { serverTools })`** in `better-mastra/tools` gives page actions their tiers (`'approval'` or `'page'`) and the approval list, and drops a page action whose name shadows a server tool.
- **`toToolName` is typed**: `toToolName('analytics.query')` is `'analytics_query'`, so a hand-typed wire-name helper can go. `ToolTier` now names `'write'` beside `'read'` and `'approval'`.
- **`llms.cost` takes `readStreamTextUsage(event.totalUsage)` as it is.** Delete a `{ cachedInputTokens: usage.cacheReadTokens, cacheWriteTokens }` remap before it.

The chat-panel helpers below replace state that chat clients derived by hand from the session. Keep only the sentences and the markup.

- **`readTurnView` / `view` and `respondToApproval`** (`better-mastra/client`; `view` on Vue `useChatSession` and `useChatThread`, React `useChatSession`). Replaces the derived state of a turn wrapper: an `isWorking` flag, the queued text, a "stopped at the tool budget" check, "is this the newest answer", `respondToApproval`, the "Thinking…" list status, a lookup of the pending approval's input, and the switch from a failed turn to a message. `respondToApproval(approvalId, approved, reason?)` takes the id of the approval the dialog showed and returns false, sending nothing, when the view no longer shows it, so pass `view.pendingApproval.approvalId` from the moment the dialog opened. Show a `server-error`'s `message` as it is: it is only ever the sentence the server's stream ended with. Pass a check for a part you draw as progress (such as an activity list) as `showsProgress`. A Vue client that still switches threads by hand moves to `useChatThread` (0.11.0) at the same time.
- **`useChatComposer`** (`better-mastra/vue`, `better-mastra/react`). Replaces a `watch(restoredDraft)`, `onSubmit` and `canSend`. A client that never read `restoredDraft` lost a message the turn handed back; the composer puts it back when the field is empty. Text now queues while a turn runs, where a client that disabled Send for the whole turn did not.
- **`toolPartStatus` and `fold(parts, { busy, waiting, last })`** (`better-mastra/client`). Replaces a hand-written part state and the `working`/`failed` summary of a group of tool steps. A card that treats `input-available` as running shows a spinner for ever on a call the turn never ran (the 0.10.0 check); `toolPartStatus` reads it as `failed` once the turn is no longer busy, and as `waiting` while it waits for the user. Pass the view (`toolPartStatus(part, view)`), not only `{ busy, waiting }`: it carries `changeMarks`, so an approval the server no longer has reads `failed` instead of `waiting`.
- **`describeToolInput`** (`better-mastra/client`) flattens an approval's input to `{ key, value }` lines, clipped, with `omit` for keys like `request_id`. A list of text or numbers reads `a, b`; other lists and objects read as JSON.
- **`humanizeToolName`** (`better-mastra/client`) turns `docs_search` into "Search docs" with `{ namespaceSeparator: '_' }`, keeps the names in `withoutNamespace` as they are, and without options only splits camelCase and underscores.
- **`useDictationField`** (`better-mastra/dictation/vue`, `better-mastra/dictation/react`). Replaces a dictation button's field binding: the typed prefix, the dictated tail, the cancel-on-change watch and `toggle`.

**Type changes in the chat clients.** These break only code that builds the types by hand, such as test doubles:

- Vue's `ChatSessionRefs` and `ChatThreadRefs`, and React's `ChatSessionState`, now require `view` and `respondToApproval`. A fixture typed as one of them adds both (`view: computed(() => readTurnView(…))` or `readTurnView(…)`, and `respondToApproval: () => false`), or is typed as a `Pick` of the fields the code under test reads.
- `TurnView` holds `changeMarks`, and a `server-error` `TurnProblem` holds `error`. A hand-built one adds them (`new Map()`, `undefined`).
- A `steps` item of `FoldedCards` holds `working` and `failed`. `ToolParts` still takes a `fold` of your own that leaves them out (it passes `false` and `0`), but code that types its own result as `FoldedCards` adds them.

A Vue panel with all of them:

```ts
import { describeToolInput } from 'better-mastra/client'
import { useDictationField } from 'better-mastra/dictation/vue'
import { useChatComposer, useChatThread } from 'better-mastra/vue'

const thread = useChatThread({
	sessions,
	threadId: () => store.activeThreadId,
	load: (threadId) => api.getThread({ threadId }),
	turnView: () => ({ reasoningVisible: store.showThinking })
})
const view = thread.view // busy, queued, problem, listStatus, thinking, pendingApproval, latestAssistantId
const composer = useChatComposer(thread, {
	files: () => attachments.parts.value,
	uploading: () => attachments.isUploading.value
})
const dictation = useDictationField(composer.text, { locale, requestKey })

function onSubmit() {
	if (composer.submit()) attachments.reset()
}

const approvalLines = computed(() => describeToolInput(view.value.pendingApproval?.input))
const isMessageWorking = (message: UIMessage) =>
	view.value.busy && view.value.latestAssistantId === message.id
```

In React (and React Native), `useChatSession(session, { turnView: { reasoningVisible: false } })` returns `view` and `respondToApproval`, and `useChatComposer(state)` returns `{ text, setText, canSend, submit }`.

**Embedder hardening.** `createEmbedder` from `better-mastra/embeddings` now does what an app's own RAG embedding file did around `embed` and `embedMany`: `maxInputChars` or `maxInputBytes`, `batchTokenBudget`, `onRejectedInput: { kind: 'null', retryChars }` with `isRejectedInput`, `telemetry`, `queryTimeoutMs`, `embedQuery(value, context, { budgetMs, hedgeAfterMs })` resolving `null` past the budget, `embedMany(values, context, { abortSignal })` and `hasCachedQuery(value)`. The README's Embeddings section has each one.

An app that wraps `embed`/`embedMany` itself keeps its model ids, dimensions, distance thresholds and any local development embedding, and hands the rest to one embedder. Here `lib/embedding.ts` keeps its exports (`embedTexts`, `embedQuery`, `hasCachedQueryVector`), so callers and tests that spy on them don't change:

```ts
// lib/embedding.ts: an app that wrapped embed and embedMany itself
import { createOpenAI } from '@ai-sdk/openai'
import { createEmbedder } from 'better-mastra/embeddings'

// EMBEDDING_DIMENSIONS, the model ids, relatedDistance, closeDistance,
// currentEmbeddingModel and localEmbedding stay as they are.

const QUERY_EMBEDDING_BUDGET_MS = 450
const QUERY_HEDGE_AFTER_MS = 200

function createOpenAiEmbedder(apiKey: string) {
	return createEmbedder({
		model: createOpenAI({ apiKey }).embeddingModel(OPENAI_MODEL),
		providerOptions: { openai: { dimensions: EMBEDDING_DIMENSIONS } },
		dimensions: EMBEDDING_DIMENSIONS,
		maxInputChars: 16_000,
		batchSize: EMBEDDING_BATCH_SIZE,
		batchTokenBudget: { tokens: 250_000, charsPerToken: 3 },
		concurrency: 4,
		onRejectedInput: { kind: 'null', retryChars: 4_000 },
		// Document text is customer data: no inputs or vectors in traces.
		telemetry: { recordInputs: false, recordOutputs: false },
		queryTimeoutMs: 10_000,
		logger: createLogger({ scope: 'embedding' })
	})
}

let embedder: ReturnType<typeof createOpenAiEmbedder> | undefined

/** Read when used, as before, so tests can set the key per test. */
function openAiEmbedder() {
	const apiKey = getOptionalSecret('OPENAI_API_KEY')
	if (!apiKey) return null
	embedder ??= createOpenAiEmbedder(apiKey)
	return embedder
}

export async function embedTexts(texts: string[], options: { signal?: AbortSignal } = {}) {
	const openAi = openAiEmbedder()
	if (!openAi) return { model: LOCAL_MODEL_ID, vectors: texts.map(localEmbedding) }
	const vectors = await openAi.embedMany(texts, undefined, {
		...(options.signal && { abortSignal: options.signal })
	})
	return { model: OPENAI_MODEL_ID, vectors }
}

export async function embedQuery(text: string, options: { timeoutMs?: number } = {}) {
	const openAi = openAiEmbedder()
	if (!openAi) return { model: LOCAL_MODEL_ID, vector: localEmbedding(text) }
	const budgetMs = options.timeoutMs ?? QUERY_EMBEDDING_BUDGET_MS
	const result = await openAi.embedQuery(text, undefined, {
		budgetMs,
		// A second request only helps a search that is still waiting when it goes out.
		...(budgetMs > QUERY_HEDGE_AFTER_MS && { hedgeAfterMs: QUERY_HEDGE_AFTER_MS })
	})
	return result ? { model: OPENAI_MODEL_ID, vector: result.embedding } : null
}

export function hasCachedQueryVector(text: string) {
	return openAiEmbedder()?.hasCachedQuery(text) ?? true
}
```

That deletes `requestBatches`, `embedBatch`, the `queryVectors` LRU and `queryVector`, `hedgedEmbedding`, `withinBudget`, the `openAiModel` memo and the constants that became options. About 230 lines go.

An app that calls `embedMany` directly for indexing, with its own input cap, batch loop, vector check and usage call, uses the embedder it already has for queries. Give the embedder the cap and a `usage` that bills by context. Query callers that register their own tokens pass no context, so nothing is counted twice:

```ts
// lib/embedding.ts: an app whose indexers called embedMany directly
type EmbeddingContext = { organizationId: Id<'Organization'>; source: UsageSource }

export const embedder = createEmbedder<EmbeddingContext>({
	model: createOpenAI({ apiKey: getSecret('OPENAI_API_KEY') }).embedding(EMBEDDING_MODEL_ID),
	cache: {
		get: (key) => redis.get(key),
		set: (key, value, ttlSeconds) => redis.setex(key, ttlSeconds, value)
	},
	cachePrefix: 'qemb',
	dimensions: EMBEDDING_DIMENSIONS,
	// Was capEmbeddingInput: a token covers at least one UTF-8 byte.
	maxInputBytes: 8_000,
	usage: ({ tokens, context }) => {
		if (context) void recordEmbeddingUsage({ ...context, tokens })
	},
	logger
})

export function embedQuery(input: { value: string }) {
	return embedder.embedQuery(input.value)
}
```

```ts
// an indexer
import { embedder } from '../../../lib/ai/openai-embedding'

function embedTexts(input: { organizationId: Id<'Organization'>; texts: string[] }) {
	return embedder.embedMany(input.texts, {
		organizationId: input.organizationId,
		source: 'document-index'
	})
}
```

```ts
// another indexer, in its batch loop
const embeddings = await embedder.embedMany(
	batch.map((entry) => entry.text),
	{ organizationId: input.organizationId, source: 'record-index' }
)
```

That deletes `EMBED_BATCH_SIZE`, `EMBED_CONCURRENCY`, the batch loop with `pMap`, the `embedMany`, `openai` and `capEmbeddingInput` imports, the vector length check (`dimensions` throws the same way) and the usage call in each indexer. The defaults (100 inputs a request, 3 at once) are the ones the indexer used. A search that calls `embed` itself can call `embedder.embedQuery(semanticQuery, { organizationId, source: 'search' })` instead of `embed`, and gets the query cache. Once nothing else imports `capEmbeddingInput`, delete it and its test.

**Check afterwards.**

- A test that spies `ai.embedMany` or stubs `fetch` per input count now sees the embedder's requests: the same batches, and with `onRejectedInput` the same halving order (the batch, each half, the input alone, the input cut short).
- With `onRejectedInput: { kind: 'null' }`, only a 400 that speaks of the input, its tokens or its length splits the batch (`isRejectedEmbeddingInput`). Any other 400 throws, as does a batch whose every input is rejected, so a job that sent bad options fails instead of storing `null` for every input. If your provider's rejection reads otherwise, pass `isRejectedInput`, and check that one oversized input still comes back `null`. A spy on the module export may not reach the library's own import. Spy on `embedder.embedMany`, or give the embedder a `MockEmbeddingModelV4` from `ai/test`.
- Query vectors are cached under the query with case and whitespace normalised, kept 5 minutes in memory (500 entries) in front of the shared cache, if any.
- Queries keep the AI SDK's default retries. A failed query under `budgetMs` logs `Query embedding failed` through `logger` and resolves `null`; a request aborted by `queryTimeoutMs` logs the same way.
- Usage arrives when the request ends, also for a query whose caller stopped waiting. A hedged query reports the winning request's tokens; the aborted one is billed by the provider but not reported.

### Adopting attachments

Four pieces, all optional until you adopt them:

- `attachmentRefs({ scheme, isId? })` in `better-mastra/protocol` (and `/client`): the `part()` and `idOf()` of your `scheme:id` urls.
- `defineChatAttachments({ refs, namespace, load, loadImages, … })` in `better-mastra/attachments`: `resolveMessages` for `prepare`, `processor` for `createChatAgent`, `toFileParts` for `getThread`, `storedOf` for anything else that reads a stored part.
- `createAttachmentDraft` and `mediaTypeOf` in `better-mastra/client`; `useAttachmentDraft` in `/vue` and `/react`.
- `describeAttachment(attachment, document, { idLabel, truncatedNote })`, the default text the model reads, to wrap in `describe`.

What changes in behaviour when you adopt it:

- The metadata a new message stores is `providerMetadata.<namespace>.attachment = { id, name, mediaType, kind }`. Threads stored before have your old field names; `legacy` reads them, so wire it.
- Metadata under the namespace is stripped from every message a client sends, not only user messages.
- A document's text is fenced as the person's material (`<attached-file>`), with a note when it was cut short. Both fence markers are escaped inside it, and the file's name and id are quoted with their quotes and line breaks escaped, so a filename cannot write a line of its own.
- Each attachment's content goes into a prompt once. A document's text sits in its first part, and the image follows its first line. A later part with the same id, in the same message or further back in the thread, reads `[Attached file "<name>" (attachment_id: "<id>") again, shown above]`. A `describe` of your own gets `document.repeated` (with `text: null`) for those parts.
- The image read's deadline (`imageTimeoutMs`) holds even when your `loadImages`, or a promise it returns, ignores the signal.
- Every model call of one request reuses the images the first one read (`processLLMRequest`'s `state`).
- `onImageError` defaults to `'fail'`: a failed read throws `Could not load the attached image <id>.` with the read's error as `cause`. `'skip'` sends the line alone and calls `logger.warn('Could not load an attached image', { attachmentId, error_message })`.
- A `URL` from `loadImages` that is not `https:` (a local object store) is fetched and sent as bytes.

#### Wiring

Your upload route, storage, ownership check, text extraction and size and type limits stay yours. The library takes over the message parts, the text the model reads, the forged-metadata strip, the image processor and the draft. Here uploads are rows of an `attachment` table owned by a user and claimed by the thread they were first sent in. The claim is one conditional update, so two turns sent at once cannot both take an unsent upload, and every read checks the thread as well as the user:

```ts
// shared with the client: the scheme:id urls
import { attachmentRefs } from 'better-mastra/protocol'

export const attachmentUrls = attachmentRefs({ scheme: 'attachment:', isId: (id) => isAttachmentId(id) })
```

```ts
// server
import { MASTRA_THREAD_ID_KEY } from '@mastra/core/request-context'
import { defineChatAttachments, describeAttachment } from 'better-mastra/attachments'

/** What threads stored before 0.12.0 carry under `myapp.attachment`, if you stored other field names. */
const LegacyAttachmentSchema = z.object({
	id: z.string(),
	name: z.string(),
	contentType: z.string(),
	kind: z.enum(['image', 'document'])
})

export const chatAttachments = defineChatAttachments<{ userId: string; threadId: string }>({
	refs: attachmentUrls,
	namespace: 'myapp',
	// onImageError: 'fail' and a 20 s image read are the defaults; pass 'skip' to send the line alone.
	describe: (attachment, document) =>
		describeAttachment(attachment, document, { truncatedNote: '[Cut at 100,000 characters]' }),
	legacy: (stored) => {
		const old = LegacyAttachmentSchema.safeParse(stored)
		return old.success
			? { id: old.data.id, name: old.data.name, mediaType: old.data.contentType, kind: old.data.kind }
			: null
	},
	// The caller's own attachments among the requested ones, with document text; also marks them sent.
	load: async (requested, { userId, threadId }) => {
		const ids = requested.map((request) => request.id)
		// Claim first: an unsent upload goes to this thread in one statement, so a turn
		// running at the same time on another thread finds it taken.
		await db.attachment.updateMany({ where: { id: { in: ids }, userId, threadId: null }, data: { threadId } })
		// Then only what this thread holds, whether claimed now or sent here before.
		const rows = await db.attachment.findMany({ where: { id: { in: ids }, userId, threadId } })
		return rows.map((row) => ({
			id: row.id,
			name: row.name,
			mediaType: row.contentType,
			kind: row.kind,
			text: row.text,
			truncated: row.textTruncated
		}))
	},
	// Bytes, or an https URL the provider fetches (a signed URL); read once per request.
	loadImages: async (ids, { requestContext, signal }) => {
		const userId = requestContext && caller.find(requestContext)?.userId
		// The thread the run is on: `create(values, threadKey)` of `defineRequestContext` sets it.
		const threadId = requestContext?.get(MASTRA_THREAD_ID_KEY)
		if (!userId || typeof threadId !== 'string') return new Map()
		const rows = await db.attachment.findMany({ where: { id: { in: ids }, userId, threadId, kind: 'image' } })
		return new Map(rows.map((row) => [row.id, storage.read(row.key, { signal })]))
	}
})

// runChatTurn's prepare returns the turn (PreparedChatTurn) with the resolved messages
prepare: async ({ scope, messages, threadKey }) => {
	const requestContext = chatContext.create({ userId: scope.userId }, threadKey)
	caller.set(requestContext, scope)
	return {
		requestContext,
		plan: planFor(scope),
		messages: await chatAttachments.resolveMessages(messages, { userId: scope.userId, threadId: threadKey.threadId })
	}
}
// createChatAgent
processors: [chatAttachments.processor]
// getThread
messages: page.messages.map(chatAttachments.toFileParts)
```

```ts
// client (Vue; React has the same hook)
import { useAttachmentDraft } from 'better-mastra/vue'

const attachments = useAttachmentDraft<File>({
	maxCount: 10,
	refuse: ({ name, size, mediaType }) => (isAllowed(mediaType, size) ? null : t('attachments.refused', { name })),
	upload: async (file, { name, mediaType }, signal) => {
		const uploaded = await uploadAttachment(file, { name, mediaType, signal })
		return attachmentUrls.part({ id: uploaded.id, name: uploaded.name, mediaType: uploaded.mediaType })
	},
	onError: toast,
	tooMany: (count) => t('attachments.tooMany', { count }),
	uploadFailed: (name) => t('attachments.uploadFailed', { name })
})
// useChatComposer(thread, { files: attachments.parts, uploading: attachments.uploading })
```

What goes from the app: the metadata schemas, the strip of client metadata, the text and "could not be opened" helpers, the stored-part-to-file-part mapping, the image processor, the part and id helpers, a MIME-by-extension table (`mediaTypeOf` has the common ones) and the draft's state. The database tests of `load` stay.

#### Check afterwards

- Reopen a thread with an attachment sent before the upgrade: it shows as the file, and asking about its image still shows the image to the model. Both need `legacy`.
- Send an image and a document in one message: the model describes the image, quotes the document, and a tool that takes the id gets it as written (`describeAttachment`'s `idLabel` names it).
- An id that is not the caller's, or past the twentieth, reads `[Attached file "<name>" could not be opened]`; your database tests of `load` still cover ownership and marking an attachment sent.
- A multi-step turn with an image reads it once: one `loadImages` call per request, not per step.
- The model now reads a document fenced as untrusted; run the prompt evals that attach documents.
- An alert or error mapping keyed on your old image-read error now sees `Could not load the attached image <id>.` (`'fail'`, with the read's error as `cause`) or the warning `Could not load an attached image` (`'skip'`).
- Nothing reads `providerMetadata.<namespace>.attachment` directly any more: a grep for your namespace finds only `storedOf` callers.
- The composer sends only when `uploading()` is false, and calls `reset()` after `session.send` returned true. Closing the composer while a file uploads cancels the upload and shows no error.
- Send one unsent upload from two threads at once: one thread gets the file, the other reads it as could not be opened. An image of a thread's message does not load on a run of another thread.
- Attach one document to two messages of a thread: the model gets its text once, and the second reads `… again, shown above`.

### Relayed tools as agent tools

`relayTools(relay, options)` from `better-mastra/mcp-relay/mastra` turns a relay's tools into `defineTool` definitions. It hides the relay's `hiddenInputs` from the model. It takes the tier from `readOnlyHint` and calls the remote as `options.caller(requestContext, context)`. It returns `mcpResultText(result)`, or what `toResult` makes of the result, and throws an error result as a `ToolRefusal`, or with `remoteErrors: 'error'` as an `Error` that `maskErrors` hides. The tools are built once per relay, discovered list and options object, so define the options at module scope. With `hiddenInputs: { app }` the relay sends each tool only the `app` fields its schema lists. `mcpResultText(result, { link?, maxChars? })` from `better-mastra/mcp-relay` gives a result's text without loading Mastra.

#### Wiring

The caller carries what the hidden input needs, the relay hides it from the model and prunes it per tool, and `relayTools` makes the agent tools. Here a reporter service's tools take an `app` input the model must not write:

```ts
import { createMcpRelay, type McpRelay, mcpResultText } from 'better-mastra/mcp-relay'
import { relayTools, type RelayToolsOptions } from 'better-mastra/mcp-relay/mastra'

/** Who a call is for, and the `app` input the app fills for it. */
type ReporterCaller = { user: { id: string }; app: { source: string; idempotencyKey: string; context?: unknown } }

let relay: McpRelay<ReporterCaller> | undefined

export function reporterRelay() {
	relay ??= createMcpRelay<ReporterCaller>({
		url: new URL('/mcp/reporter', REPORTER_BASE_URL),
		prefix: 'reporter_',
		headers: async ({ user }) => ({ Authorization: `Bearer ${(await reporterTokenFor(user)).token}` }),
		// A refused token is minted again, once, and the call retried with fresh headers.
		onUnauthorized: ({ user }, { headers }) => forgetReporterToken(user, headers.Authorization),
		// Never in a listed schema; each tool gets only the `app` fields its schema lists.
		hiddenInputs: { app: ({ app }, { tool }) => app },
		onError: (error, event) => logger.warn('reporter relay failed', { ...event, error })
	})
	return relay
}

/** Defined once, at module scope: the built tools are cached per relay, discovered list and options object. */
const reporterToolOptions: RelayToolsOptions<ReporterCaller> = {
	caller: (requestContext) => {
		const { user, threadId } = chatCaller.get(requestContext)
		return { user, app: { source: 'assistant', idempotencyKey: `assistant:${threadId}` } }
	},
	// Optional: the default is mcpResultText(result).
	toResult: (result) => result.structuredContent ?? mcpResultText(result, { maxChars: 6_000 })
}

export const reporterTools = () => relayTools(reporterRelay(), reporterToolOptions) // DefinedTool[] for the turn plan
```

A tool of your own MCP server that answers with another server's result can use `mcpResultText(result, { link })` alone, without Mastra.

What goes from the app: code that strips the hidden input from each listed schema and filters its fields per tool, the cache of built tools, the `defineTool(createTool(…))` adapter, the block-to-text mapping of a result, a 401 re-mint loop and, for an app with its own MCP client, the discovery cache, retry and transport. An app on the MCP SDK 1.x client adds `@modelcontextprotocol/client@^2.0.0`; the relay builds on it directly, so no signal handlers are installed.

#### Check afterwards

- `bun pm ls --all | grep @modelcontextprotocol/client` shows one 2.x copy.
- The agent lists the same prefixed tools, with no hidden input in their schemas, and the same tiers (`readOnlyHint` gives `read`, the rest `write` unless `tier` says otherwise).
- Each call sends only the hidden-input fields its tool's schema lists.
- With the cached token revoked, a call still works: one 401, one `onUnauthorized`, one retried call. A second 401 is a tool error.
- An error result reaches the model as the remote's message (a `ToolRefusal`), also with `maskErrors`, unless `remoteErrors: 'error'` is set.
- A result with an image or a resource reads `[image omitted]` or the resource's text; update evals that compare the exact text.

## 0.11.0

No export was removed or renamed, and no existing union requires new switch cases. Several defaults changed for better prompt-cache hit rates, latency and safety, and new helpers remove boilerplate from apps.

### Default behaviour changes

- **Parallel read-tool execution even with approval tools registered.** `createChatAgent` now defaults `toolCallConcurrency` to `{ limit: 10, strategy: 'called' }` (Mastra's default `'available'` strategy forced sequential execution on every step whenever any approval/suspend tool existed in the catalog). Steps that only call read tools now execute in parallel; steps calling an approval/suspend tool still run sequentially. Override via `toolCallConcurrency` on `createChatAgent` or `ChatTurnPlan`.
- **Observational Memory idle buffering.** `createMemory` now enables `bufferOnIdle: true` by default so background observations run between user turns instead of blocking the next turn's TTFT (pass `bufferOnIdle: false` to opt out).
- **Pre-TTFT abort short-circuit.** `runChatTurn` now checks `request.signal.aborted` between pre-stream stages (`scope`, `gate`/`thread`, `thread_lock`, `usage_limit`, `preparation`) and stops early if the caller already disconnected instead of burning DB, quota, or LLM work.
- **Automatic Anthropic caching with 1–3 explicit breakpoints.** `anthropicRoute` now sets top-level `cacheControl: { type: 'ephemeral' }` whenever a request carries fewer than 4 explicit cache markers (previously only when it had 0). Callers with 1–3 explicit instruction/message breakpoints now also get automatic sliding-tail caching across tool hops and turns within Anthropic's 4-slot limit.
- **Chat agent defaults.** `createChatAgent` now includes Mastra's `PrefillErrorHandler` (`errorProcessors`) and compacts verbose string-format regexes on all tool schemas (including oRPC/MCP tools via `compactTool`) while sorting tool keys deterministically for cache stability. Opt out with `prefillErrorHandler: false` or `compactToolSchemas: false`. If you added `new PrefillErrorHandler()` to `errorProcessors` yourself, it is deduplicated automatically and you can remove it.
- **Postgres connection timeout.** `pgStorage` and `createPgPool` now default `connectionTimeoutMillis` to `10_000` ms (pass `0` to wait indefinitely) and accept `statementTimeoutMs`.
- **Framework chat subscription throttling.** `useChatSession` in both `better-mastra/vue` and `better-mastra/react` now defaults `throttleMs` to `40` ms (`DEFAULT_CHAT_THROTTLE_MS`), flushing status, message-count and error transitions immediately while throttling intra-message deltas. Pass `{ throttleMs: 0 }` to restore unthrottled per-delta updates.
- **Non-idempotent `POST` retry safety.** `createChatFetch` no longer retries ambiguous post-receipt failures (`timeout`, `connection reset`, `unexpected end of stream`) on `POST` requests, preventing duplicate turns; it still retries pre-receipt connect failures (`Failed to fetch`, `offline`, `ECONNREFUSED`, `ENOTFOUND`) and honors `Retry-After` on `503 draining` responses (up to `drainingRetries`, default `2`).
- **Compact Redis embeddings.** `createEmbedder` writes cached query embeddings as compact base64 `Float32Array` values (`f32:...`, ~3x smaller than JSON) and reads both the new format and existing JSON arrays seamlessly.

### Worth adopting

- **Extended prompt cache TTLs & OpenAI cache routing.** Set `cacheTtl: { instructions: '1h', conversation: '5m' }` (or `'1h'`) on `ChatTurnPlan`, `cacheTtl: '1h'` on `anthropicRoute`, and `promptCacheKey` / `promptCacheRetention: '24h'` on `openAiRoute` or `ChatTurnPlan` to keep shared prefixes warm across longer pauses between user turns.
- **Tool output size caps & per-turn read deduplication.** Pass `maxModelOutputChars` on `defineTool` to cap oversized payloads seen by the model (keeping full structured data for UI cards) and `memoizePerTurn: true` on `tier: 'read'` tools to deduplicate identical reads within a turn (auto-invalidated on any write).
- **Unified thread lock + resumable stream coordinator.** Replace separate `createThreadLock` + `createResumableStreams` wiring with `createChatCoordinator` from `better-mastra/resumable` to share one Redis key and one renewal timer per active turn, and pass `resumable` to `ownsThread` for turn-1 ownership checks before the first message persists. Also pass `resumable` to `createShutdown` so active streams drain before closing Postgres/Redis.
- **O(1) cross-replica resumable streams.** On `bunRedis` and `ioRedis`, cross-replica reconnects now multiplex live chunks over each replica's single shared control Pub/Sub connection with non-blocking `XREAD` gap catch-up instead of opening a dedicated Redis connection per reconnecting client.
- **Cache-stable page actions.** Use `createClientActionDispatcherTool` + `formatClientActionsSignal` from `better-mastra/tools` so changing pages never alters the `tools` array and never invalidates the prompt cache. `createChatSession` automatically unwraps `run_page_action` calls.
- **Provider-aware deferred tools.** Use `createDeferredToolSupport` from `better-mastra/tools` to pick Anthropic native `deferLoading` on direct Anthropic routes and a Mastra `InputProcessor` elsewhere.
- **CI prompt-prefix drift check.** Use `diffPromptPrefixes` from `better-mastra/turn` in tests to assert that two pages or users share the exact same cached system + tool prefix.
- **Vue thread composable & safe web markdown.** Replace hand-rolled Vue thread switching/loading composables with `useChatThread` (and reactive `useChatSession(() => session)`) from `better-mastra/vue`, and configure web `markdown-it` safely with `configureSafeMarkdownIt` from `better-mastra/client`.
- **Single-call PostHog batching.** `posthogGenerations` automatically uses `capture.batch` (PostHog `/batch/`) when given `createPostHogCapture(...)`, sending multi-step turns in one HTTP request.
- **Lightweight manifest generation.** `better-mastra-tool-manifest` now supports `--preload <module>`, factory exports `() => DefinedTool[] | ToolManifest`, and static `defineToolManifest(...)` exports.

## 0.10.0

### A turn cut off at the output-token limit is `truncated`, not `answered`

A model call that ends on its output-token limit used to be reported as an answer: `outcome: 'answered'`, `toolCalls: 0`, and a tool card on the client that waited forever, because a tool call the model was still writing never runs. The turn now reads Mastra's finish reason (`finishReason: 'length'` on the stream's `finish` chunk) on the server and in the chat session. Nothing is wired; two unions grew, and code that switches over them needs a case.

**Server.** `TurnOutcome` and `turnOutcomes` have a new value, `truncated`. An exhaustive `switch` or `Record<TurnOutcome, …>` stops typechecking until it has the case; a metric labelled by outcome gets a new label. For a truncated turn `sinks.scoreTurn` is not called and no reply suggestions are sent.

**Client.** `ChatTurnFailure` has a new kind, `truncated`, and the user turn ends `failed` with it. `canTryAgain` is true: Try again writes the answer again. `onFailure` reports it with `code: 'truncated'`, and `onSaved` is not called. Add the sentence where you map a failure to copy:

```ts
import type { ChatTurnFailure } from 'better-mastra/client'

function failureSentence(failure: ChatTurnFailure): string {
	switch (failure.kind) {
		case 'truncated':
			return t('chat.cutOff') // "The answer was cut off before it finished. Try again."
		// … refused, server-error, connection-lost, follow-up-budget-exhausted
	}
}
```

**Check afterwards.**

- A card that shows progress for a tool part without a result (`input-streaming`, `input-available`) should do so only while the turn is busy (`isChatTurnBusy(turn)`). Once the turn has ended, a part still in that state never ran.
- `plan.maxOutputTokens` has room for your longest tool input plus the reasoning before it: reasoning tokens count toward the limit. A count of `truncated` outcomes above zero means it does not.

## 0.9.0

### Removed exports

`better-mastra/models` lost its prompt-cache module, eight exports. The chat turn places the cache markers itself, so most apps delete the calls and import nothing instead.

| Removed from `better-mastra/models` | Replacement |
| --- | --- |
| `withPromptCache(model, provider)` | Nothing in a chat turn: `createChatAgent` wraps the plan's model. For a model you call yourself, `withConversationCache(model)` from `better-mastra/turn`. |
| `promptCacheMiddleware({ provider, conversation })` | `withConversationCache(model)` from `better-mastra/turn`. |
| `markConversationForCache(prompt, provider)` | `markConversationForCache(prompt)` from `better-mastra/turn`. It takes no provider. |
| `cacheMarker(provider)` | `CACHE_MARKER` from `better-mastra/turn`, or `withCacheControl(providerOptions)` to add it to options you already have. |
| `CacheProvider` | None. A marker is written under both the `anthropic` and the `openrouter` key. |
| `perTurnSystemMessage(content)` | `signal` on the turn plan: sent after the user's message, so the cached history before it stays a hit. |
| `PER_TURN_SYSTEM_MESSAGE_OPTIONS` | `signal` on the turn plan. |
| `movePerTurnContext(prompt, provider)` | `signal` on the turn plan. For context that changes per thread, not per request, `perRequestInstructions`. |

No other subpath lost an export in 0.8.0 or 0.9.0.

### Wire the thread lock

`runChatTurn` has had a `lock` port since 0.1, but no lock shipped with it: an app that passed none ran two turns on one thread at once. `createThreadLock` is that lock, shared across replicas through the Redis adapter the resumable streams already use.

```ts
import { bunRedis, createThreadLock } from 'better-mastra/resumable'
import { createThreadHandlers, runChatTurn, sweepAbandonedRuns } from 'better-mastra/turn'

// One per process. Without `redis` it locks within the process, which is right for one instance and for tests.
export const chatThreadLock = createThreadLock({
	redis: bunRedis(redis), // or ioRedis(redis), upstashRedis(redis)
	keyPrefix: 'myapp:chat:thread-lock:',
	logger
})

// 1. The turn: a second request on a busy thread is refused with `turn_in_progress` (409).
runChatTurn(request, { lock: chatThreadLock /* … */ })

// 2. The thread handlers: a thread is not deleted under a running turn. `delete` returns 'locked'; answer 409.
createThreadHandlers({ lock: chatThreadLock /* … */ })

// 3. The sweep of abandoned approvals, if you run one: a run being answered right now is left to the next sweep.
await sweepAbandonedRuns({
	workflows,
	olderThan,
	withLock: async (run, remove) => {
		if (!run.threadId) {
			await remove()
			return true
		}

		const release = await chatThreadLock({ threadId: run.threadId })
		if (!release) return false

		try {
			await remove()
		} finally {
			await release()
		}
		return true
	}
})
```

Pass the same adapter you give `createResumableStreams` when you have one. The lock only sends commands and never opens a connection, so a command client that cannot `duplicate()` works with `bunRedis(client, { connect })` whatever `connect` does. When Redis does not answer, the turn runs under the process's own lock and the outage is logged through `logger.warn`.

### Give `turn_in_progress` its own sentence

With the lock wired, a message sent from a second tab or during a reload mid-answer is refused. The chat session does not retry it: the turn ends `failed` with `failure.kind === 'refused'`, `failure.refusal.code === 'turn_in_progress'` and `canTryAgain` true. Without a sentence of its own the user reads your generic error for something that is not one.

```ts
import { canTryAgain, type ChatTurnFailure } from 'better-mastra/client'

function failureSentence(failure: ChatTurnFailure): string {
	if (failure.kind === 'refused' && failure.refusal.code === 'turn_in_progress') {
		return t('chat.busy') // "The last answer is still being written. Try again in a moment."
	}
	// …
}

const showTryAgain = canTryAgain(failure)
```

An app that renamed the code with `defineChatErrors({ rename })` matches its own code.

### Worth adopting

- `sinks.turnFinished` carries `stageMs` and `streamStartedMs`. Log them with the turn: `timeToFirstTextMs - streamStartedMs` is the model's share of the wait before the first token, the rest is your ports and Mastra's start.
- A sink or callback that throws is logged as `a turn port failed` and no longer cuts the answer. Remove a `try`/`catch` you added around a sink for that reason.

## 0.8.0

No export was removed. Three changes in behaviour need a look.

### Reply suggestions follow the answer's `finish`

The answer's `finish` chunk is no longer held until the replies are in: they follow it as transient parts on the same stream. `createChatSession` handles this and ends the user turn at the answer. A client of your own that stops reading at `finish` loses the replies; keep the earlier order for it:

```ts
runChatTurn(request, { replySuggestions: { agentId, holdFinish: true } /* … */ })
```

### Compact tool schemas reach only inputs built with `toolInputSchema`

`toolInputSchema(zodSchema)` from `better-mastra/tools` now leaves out the regular expression zod writes for a string format (190 characters for a UUID, 330 for a datetime). Nothing is wired, and nothing else is changed:

- A tool whose `inputSchema` is `toolInputSchema(…)` gets the compact schema. `{ stringChecks: 'full' }` keeps zod's.
- A tool made elsewhere and passed as `defineTool({ tool })` keeps the schema its maker wrote. That includes orpc-fn's `createMastraTool`, which converts with oRPC's own converter, and MCP tools.

`measureToolSchemas` from `better-mastra/turn` shows what each tool's schema costs, before and after. The changed schemas are a new prompt prefix, so the provider's cache is written once more on the first turn after the deploy.

### A list of instruction blocks is cached per block

`plan.instructions` may be a list. Each block is its own system message and the last two end in a cache breakpoint. A string behaves as before. To let the first block and the tools be read from the cache across users, put what every user shares first and what one workspace shares after it:

```ts
plan: {
	instructions: [sharedRules, workspaceInstructions],
	signal: `The user is on ${page}.` // what changes per request
}
```

### Worth adopting

- `parseChatTurnBody(chatTurnBodySchema.extend({ … }), json)` from `better-mastra/turn` checks every message part with the AI SDK, in place of a hand-written schema and a cast.
- `defineChatErrors({ codes, rename })` gives the app's own refusal codes one typed list for `gate`, `admit`, `refusals` and the client.
- `plan.outputProcessors` fixes in code what the prompt would otherwise need a rule for; the streamed text, the stored thread and the turn's report all get the rewritten text.
