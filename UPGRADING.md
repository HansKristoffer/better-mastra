# Upgrading better-mastra

What an app changes when it moves to a new version: the removed exports with their replacements, the wiring as code, and what to check afterwards. One section per release that needs any of it, newest first. Read every section after the version you are on. `CHANGELOG.md` beside this file lists everything else a release changed.

Both files ship in the package, so the installed copy is at `node_modules/better-mastra/UPGRADING.md`.

## After every upgrade: one copy of each peer

better-mastra imports `@mastra/core`, `ai` and `zod` as peers. With two copies installed, its classes are not your classes (a `RequestContext`, a zod schema), which fails when the code runs, not at the typecheck. List the installed versions:

```sh
bun pm ls --all | grep -E " (@mastra/core|zod|ai)@" | sed -E 's/^[^@a-z]*//' | sort -u
```

Each name must appear on one line. With npm, `npm ls @mastra/core zod ai` shows the same and which package pulled in a second copy. Fix a duplicate by moving your own dependency into the range in better-mastra's `peerDependencies`.

## 0.15.0

No export was removed or renamed, and no existing union requires new switch cases. Security-hardening changes tighten defaults on chat turns, the chat route, resumable streams and Studio.

### Default behaviour changes

- **`runChatTurn` refuses client-supplied file and image parts by default.** Any client-supplied `file`, `image`, `file-url`, `image-url`, `file-data`, `image-data` or `reasoning-file` part — on user messages, non-user messages, or nested inside tool-result content blocks — is now refused with `invalid_request` (400) unless its URL matches `allowedFileUrlPrefixes` (default `[]`). If you use `better-mastra/attachments`, pass your attachment URL prefix to `runChatTurn` so `prepare()` can continue resolving uploaded attachments into server-owned content:

  ```ts
  runChatTurn(request, {
  	allowedFileUrlPrefixes: [attachmentUrls.prefix], // e.g. ['attachment:']
  	// …
  })
  ```

- **`runChatTurn` answers foreign thread access with `not_found` (404) instead of `forbidden` (403).** Existing threads owned by another resource, as well as in-flight first turns owned by another resource (checked via `resumable.resourceOf` and `createThreadLock`/`createChatCoordinator` lock metadata before returning `turn_in_progress`), now return `not_found` (404), matching `createChatRoute`'s `ownsThread` and `createThreadHandlers`. If you use a custom lock rather than `createThreadLock`/`createChatCoordinator`, pass `resumable` to `runChatTurn` as well. If your `defineChatErrors({ rename })` renamed `forbidden` to map foreign threads to an app code, rename `not_found` too.
- **`createChatRoute` requires `Content-Type: application/json` on `POST {path}`.** Requests without an `application/json` media type (such as `text/plain` simple requests) now fail with HTTP `415` (`{ error: 'invalid_request' }`, or your renamed `invalid_request` code). Pass `isAllowedOrigin` on `createChatRoute` to enforce `Origin` checks across `POST {path}`, `GET {path}/:threadId/stream` and `POST {path}/:threadId/stop` (403 when rejected):

  ```ts
  createChatRoute({
  	isAllowedOrigin: (origin) => origin !== undefined && allowedOrigins.has(origin),
  	// …
  })
  ```

- **`mountStudio` rejects non-loopback proxy headers and reads `c.env.server.requestIP`.** Requests carrying `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP` or `Forwarded` headers that do not strictly resolve to loopback addresses now receive `403`, closing local reverse-proxy tunnel bypasses regardless of whether the default or a custom `remoteAddress` is used.
- **`ResumableStreams.stopByResource(resourceId)` is required.** Only a hand-written `ResumableStreams` (such as a test double) notices. Call `resumable.stopByResource(resourceId)` to abort every active turn belonging to a resource across all replicas.

### Check afterwards

- If your chat supports attachments, send an uploaded attachment and confirm it still reaches `prepare()` and resolves normally while raw `http(s):` and `data:` file parts are rejected with `400`.
- Confirm a `POST` to the chat route with `Content-Type: text/plain` answers `415`, and that any tests asserting `403` for another user's thread expect `404 not_found`.

## 0.14.0

A cleanup release: unused exports and options are gone, and each subpath's `index.ts` now lists what it exports, so internal helpers no longer leak. No union gained a value. Nothing to wire. If your code uses none of the names below, upgrading needs no change; run your typecheck, which finds every one that is left.

### Removed exports and options

Where a line names no replacement, there is none: nothing used it.

**`better-mastra` (root)**
- `pgStorage`, `libsqlStorage`, `MastraStorage`, `PgStorageOptions`: import them from `better-mastra/pg` and `better-mastra/libsql`, where `pgStorage` and `libsqlStorage` are synchronous (drop the `await`).
- `BoundedPromiseCache`, `BoundedPromiseCacheOptions`: import `BoundedPromiseCache` from `better-mastra/embeddings`.
- `shutdown({ drainTimeout })`, `createMemory({ blockAfter, maxRetries })`. Observer and Reflector still never retry; pass `options.observationalMemory` to change them.

**`better-mastra/models`**
- `createLlmRegistry({ openRouterRouting })`: pass `routes: { openrouter: openRouterRoute({ apiKey, routing }) }` (`openRouterRoute` from `better-mastra/openrouter`).
- `AnthropicRouteOptions`, `OpenAiRouteOptions`: the routes were never reachable with options.
- No longer exported (still used inside): `parseModelId` (use `registry.parseModelId`), `ParsedModelId`, `defaultModelRoute`, `BUILT_IN_ROUTES`, `ESTIMATED_MODEL_PRICING`, `estimateModelCostUsd` (use `registry.cost`), `ModelPricing`, `ModelRates`, `LlmUsageTotals`, `LlmCost`, `LlmCostInput`, `reportedCost`, `LlmKeys`, `LlmRegistryOptions`, `ResolvedLlm`, `ResolveLlmOptions`, `VertexKeys`, `AiBillingError`, `toAiBillingError`, `anthropicSafeZodSchema`, `defaultOpenRouterRouting`, `withModelBatching`, `isBatchingModelCalls`, `BatchUnanswered`, `LlmMode` (use `withLlmMode`), `stripReasoningFromPrompt`, `dropTrailingAssistantPrefill`, `isPrefillError`.

**`better-mastra/pg`**: `pgStorage({ statementTimeoutMs })`; pass your own `pool` with `statement_timeout`.

**`better-mastra/embeddings`**: `embedder.clearCache`, `queryEmbeddingCacheKey`, `EmbeddingProviderOptions`, `EmbedManyOptions`, `EmbedQueryOptions`, `EmbedManyVector`.

**`better-mastra/turn`**
- `ChatTurnPlan` `cacheTtl`, `promptCacheKey`, `promptCacheRetention`, `toolCallConcurrency`; `createChatAgent` `maxProcessorRetries`, `toolCallsPerStep`, `compactToolSchemas`, `prefillErrorHandler`, `toolCallConcurrency`. The defaults are now fixed: 5-minute cache markers, 2 processor retries, 3 tool calls per step, compacted schemas, Mastra's `PrefillErrorHandler`, `{ limit: 10, strategy: 'called' }`. An OpenAI prompt-cache key goes in the plan's `providerOptions`: `{ openai: { promptCacheKey, promptCacheRetention } }`.
- `runChatTurn` `replySuggestions.holdFinish` and `replySuggestions.timeoutMs` (replies follow `finish` and time out after 6 s); `createReplySuggestionsAgent({ providerOptions })`.
- `createThreadHandlers` `mastra`, `belongsTo`, `isResumePoint`, and a lazy getter for `agent`. Ratings come only from `ratings` (an `AnswerRatingStore`): without one, `get` shows none and `rate` throws. `userId` is no longer read and is deprecated; drop it.
- `sweepOldThreads` `batchSize`, `filter`; `sweepAbandonedRuns` `pageSize`, `concurrency`.
- `defineRequestContext(...).create(values, threadKey)`: the `threadKey` argument; `runChatTurn` sets Mastra's thread and resource keys.
- `ownsThread` (use `createThreadHandlers(...).ownsThread`), `chatTurnStages` (`ChatTurnStage` stays), `SSE_HEARTBEAT_MS`, `CACHE_MARKER_1H`, `cacheMarkerFor`, `markConversationForCache`, `withCacheControl`, `PromptCacheTtl`, `refused`, `chatRefusal`, `parseChatTurnBody` (use `createChatRoute`'s `bodySchema`), `createTurnObserver`, `TurnObserver`, `toUserFacingStream`, `UserFacingStreamHandlers`, `persistThreadMetadata`, `deriveThreadTitle`, `stableInstructionBlocks`, `MAX_CACHED_INSTRUCTION_BLOCKS`, `measureToolSchemas`, `classifyTurnChanges`, `moveOnFromWaitingChanges`, `TurnChanges`, `sendReplySuggestions`, `ToolCallBudgetStop`, `TurnSignals`, `RetryBeforeAnswerText`.
- Protocol names no longer re-exported from `/turn`; import them from `better-mastra/protocol`: `ANSWER_COMPLETE_PART`, `APPROVAL_ID_SEPARATOR`, `REPLY_SUGGESTIONS_PART`, `USER_MESSAGE_PART`, `isUserFacingPart`, `toUserFacingMessage`, `toReplySuggestions`, `chatErrorCodes`, `chatErrorStatuses`, `chatResumeSchema`, `chatTurnBodySchema`, `uiMessageSchema`, `defineChatErrors`, `ChatErrorCode`, `ChatErrorRefusal`, `ChatErrors`, `ChatTurnBodyInput`. `TOOL_CALL_BUDGET_STOP_REASON`, `turnOutcomes` and `TurnOutcome` stay on `/turn`.

**`better-mastra/hono`**: `createChatRoute` `parseBody` (pass `bodySchema`) and `heartbeatMs` (fixed at 15 s); `ChatRouteBaseOptions` and `ChatRouteSchemaOptions` (use `ChatRouteOptions`); `ResumableStreams` (import it from `better-mastra/resumable`).

**`better-mastra/resumable`**
- `ioRedis` (use `bunRedis`, `upstashRedis`, or your own `ResumableRedis`), `ThreadLockRedis` (`createThreadLock` takes any adapter), `ThreadLockLogger` (use `ResumableLogger`), `toEmbeddingCache`, `replayPrefixOf`.
- `ResumableRedis` and `UpstashRedisLike` lose `set`, `del` and `pexpire`; `eval` is required. Only a hand-written adapter notices.
- `createResumableStreams` has no default locator: with `redis`, pass a `locator` (or use `createChatCoordinator`). Without Redis nothing changes.
- Options now fixed: `graceMs` (30 s), `maxBufferBytes` (2 MB), `spillFlushMs` (50 ms), `idleTimeoutMs` (10 s), `commandTimeoutMs` (2 s), `stopTimeoutMs` (5 s), `replicaId`; the coordinator's `ttlMs` alias (use `locatorTtlMs`); `createThreadLock` `ttlMs` (30 s) and `commandTimeoutMs`; `upstashRedis(client, { pollMs })`.

**`better-mastra/usage`**: `admitUserRequest({ redis })` takes a client with a raw `send` (Bun's `RedisClient`, hanzio's `createManagedRedis`) or `runScript`; an adapter with only `eval` is no longer accepted.

**`better-mastra/analytics`**: `posthogGenerations` and `capture.batch` (send each `toAiGenerationEvent(...)` with `capture`); `POSTHOG_US_HOST`, `CONTENT_SPAN_ATTRIBUTES`; `StripContentProcessor({ attributes })`.

**`better-mastra/tools`**
- `defineTool` `change`, `manifest`, `meta` (and `DefinedTool.manifest`, `DefinedTool.meta`, the `TMeta` type parameter), `maxModelOutputChars` (shorten the text in `toModelOutput`), `maxArrayItems` (use `toolInputSchema(schema, { maxArrayItems })`), and `stringChecks` (here, on `toolInputSchema` and on `jsonSchemaInput`; schemas are always compacted).
- The undo kit: `undoTarget`, `tallyUndo`, `ToolChange`, `ToolChangeCall`, `UndoOutcome`, `UndoTally`, `NO_UNDO`, `CHANGE_UNREAD_SENTENCE`.
- `createDeferredToolSupport` (use `deferredTool` and `deferredToolSearch` on Anthropic, Mastra's `ToolSearchProcessor` elsewhere) and `deferredToolSearch`'s `anthropicToolReferences` (always on, as it defaulted).
- The page-action dispatcher: `createClientActionDispatcherTool`, `formatClientActionsSignal`, `CLIENT_ACTION_DISPATCHER_TOOL`. Register each client action under its own name.
- `truncateModelOutput`, `compactJsonSchema`, `compactTool`, `compactToolInputSchema`, `withHiddenInputs`, `defineToolManifest`, `buildToolManifest`'s `kind` option; `ClientToolDef` and `clientToolDefSchema` (import them from `better-mastra/protocol`).
- `better-mastra-tool-manifest --preload` (run it as `bun --preload <file> …`) and factory or static-manifest exports (export an array of `defineTool` results). The generated file is unchanged.

**`better-mastra/client`**
- `createChatSession` `errors` (pass `classifyError: createChatErrorClassifier(errors)`), `clientActionDispatcher`, `resumeRetryDelayMs`, `onData`, `generateId`; `runClientAction`'s fourth argument.
- `createChatSessions(create, { maxSessions })`: the second argument; the bound stays at 50.
- `createChatFetch` `retry` and `onErrorResponse` (`headers`, `delay` and `onUnauthorized` stay).
- `ScreenContextStack.focusNone`; `configureSafeMarkdownIt`, `MarkdownItLike`, `SafeMarkdownOptions`; `throttleSubscribe`.
- Internal helpers no longer exported: `pendingApproval` (read `view.pendingApproval` from `readTurnView`), `CHAT_CONNECT_RETRY_DELAY_MS`, `CHAT_DRAINING_RETRY_DELAY_MS`, `HeadersInit`, `ChatConnectionLostError`, `isTransientNetworkError`, `classifyChatError`, `readErrorResponse`, `isConnectionLost`, `DEFAULT_CHAT_THROTTLE_MS`, `throttleChatSubscribe`, the four `CLIENT_ACTION_*` messages, `toClientToolDefs`, `STRANDED_TOOL_ERROR`, `currentUserTurn`, `isToolResultPart`, `mergeThreadMessages`, `findStrandedToolCalls`, `countShownParts`, `readUserMessage`, `readReplySuggestions`, `SUSPENDED_PART_TYPE`, `MAX_FADING_WORDS`, `nextRevealLength`, `createWordFadeTracker`, `splitWordTokens`, `WordFadeTracker`, `WordToken`, `isSafeUrl`, `CHAT_FOLLOW_UP_BUDGET`, `reduceChatTurn`, `ChatTurnEvent`, `ChatTurnEffect`, `ChatTurnTransition`, `ChatUserTurn`. `ObservableChat` and `ChatSnapshot` are type-only exports.
- Protocol names no longer re-exported from `/client`; import them from `better-mastra/protocol`: `chatErrorCodes`, `chatErrorStatuses`, `ChatErrorCode`, `ChatErrorRefusal`, `turnOutcomes`, `TurnOutcome`, `ANSWER_COMPLETE_PART`, `USER_MESSAGE_PART`, `REPLY_SUGGESTION_MAX_LENGTH`, `toReplySuggestions`, `APPROVAL_ID_SEPARATOR`, `CLIENT_ACTION_DISPATCHER_TOOL`.

**`better-mastra/react` and `better-mastra/vue`**: `ToolParts`, `ToolPartsProps`, `CardComponents`, `FoldsToolParts` (fold with `createCardRegistry(...).fold(parts, view)` or `foldToolParts` and draw the groups yourself); Vue's `useWordReveal` (React's stays); `useScreenContext`'s `enabled` option.

**`better-mastra/react/markdown`**: `StreamingMarkdown`'s `onLinkPress` and `markdownit` props, and `withAlpha`.

**`better-mastra/dictation`, `/dictation/react`, `/dictation/vue`, `/dictation/server`**
- `useDictation`, `useDictationText`, `DictationTranscriptChannel` (use `useDictationField`); `UseDictationOptions` is now `DictationFieldOptions`; `useDictationField`'s `transcript` (React) and `text` (Vue) results and its `onDictated`, `onEnd` and `onTranscript` options.
- From `/dictation`, only the adapters (`appStateLifecycle`, `audioApiMicrophone`, `mediaRecorderMicrophone`, `webSocketFactory`) and the `DictationAudio`, `DictationMicrophone`, `DictationOptions` and `DictationSocketFactory` types stay. `webSocketFactory({ WebSocket })` and `mediaRecorderMicrophone({ audio, stopTimeoutMs })` lose those options.
- `/dictation/server`: `sonioxEndpoints`, `SONIOX_DEFAULT_MODEL`, and `issueSonioxTemporaryKey`'s `fetch`, `timeoutMs`, `signal`, `expiresInSeconds` and `maxSessionDurationSeconds` (fixed at the global fetch, 5 s, 60 s and 600 s).

**`better-mastra/evals`**
- `createChecksScorer`, `createNoToolErrorsScorer`, `createCalledToolScorer` (score `readRunOutput(output).failedCalls` or `.calledTools`), `createExperimentTask`, `ExperimentTaskArgs`, `PreparedExperimentRun` (write the task and pass `toolMockOptions(matcher)` to `agent.generate`), `replayRecordedTools`, `RecordedToolRead`, `readRunToolCalls` (use `readRunOutput`), `toDatasetItem`, `caseOfRun`, `scoreLabels`, `toEvalToolCall`, `clip`.
- `EVAL_DRY_RUN_KEY`, `isEvalDryRun`, `withEvalDryRun` and `runEvalCase({ dryRunKey })`: use `isDryRun` and `markDryRun` from `better-mastra/tools`, which read the same key.
- `runEvalCase` `maxResubmits` and `timeoutMs` (8 round trips, 120 s), `cleanup` as a function (pass the memory, or any `{ deleteThread }`), and a `runTurn` that returns a bare stream (return the `ChatTurnResult`); `EvalTurnResult`, `EvalTurnRunner`; `EvalTurnInput.resuming` and `.testCase`.
- `EvalCase.tags` and the CLI's `--tag` and `--output` (reports go to the config's `outputDir`).
- No longer exported (the CLI uses them): `runEvalSuite`, `selectCases`, `formatReport`, `compareReports`, `summarize`, `caseMark`, `EvalSummary`.

**`better-mastra/mcp-relay`**: `McpRelay.ownsTool` is required; only a hand-written `McpRelay` notices.

### Default behaviour changes

- **A very short turn that ends before its stream is registered on Redis leaves no locator.** `createChatCoordinator` wrote `grace|<locator>` over the thread's lock key unconditionally in that case, which could overwrite the next turn's lock and let two turns run on one thread. It now writes nothing, so a reconnect from another replica to that finished turn answers 204 instead of replaying it. A reconnect on the same replica still replays.
- **`createThreadLock` runs on the coordinator's scripts.** Its Redis key, value (a bare token), 30 s TTL and release are unchanged, so replicas on 0.13 and 0.14 share locks during a rolling deploy.
- **The session no longer unwraps a `run_page_action` call.** A client action registered under that name now runs as itself.
- **`sweepAbandonedRuns` keeps going when releasing a lock fails** after it deleted a run, instead of failing the sweep.
- **A query embedding cached in the JSON format of 0.10 and earlier reads as a miss** and is embedded again once. Values written since 0.11 (`f32:`) read as before.
- **`createChatAgent` always adds Mastra's `PrefillErrorHandler`.** If you also pass one in `errorProcessors`, remove yours.

### Check afterwards

- `bun run typecheck` (or `tsc`) passes. A missing export is listed above with its replacement.
- A reconnect to a running turn from another replica still streams it, and Stop still stops it.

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

  In an older answer, `fold` keeps each group's `working` false. Check afterwards: send a message after an answer that was cut off mid-call. The old call reads `failed`, and the new answer's calls still read `running`.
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

No export was removed or renamed, and no existing union requires new switch cases.

### Default behaviour changes

- **Parallel read-tool execution even with approval tools registered.** `createChatAgent` now defaults `toolCallConcurrency` to `{ limit: 10, strategy: 'called' }` (Mastra's default `'available'` strategy forced sequential execution on every step whenever any approval/suspend tool existed in the catalog). Steps that only call read tools now execute in parallel; steps calling an approval/suspend tool still run sequentially.
- **Observational Memory idle buffering.** `createMemory` now enables `bufferOnIdle: true` by default so background observations run between user turns instead of blocking the next turn's TTFT (pass `bufferOnIdle: false` to opt out).
- **Pre-TTFT abort short-circuit.** `runChatTurn` now checks `request.signal.aborted` between pre-stream stages (`scope`, `gate`/`thread`, `thread_lock`, `usage_limit`, `preparation`) and stops early if the caller already disconnected instead of burning DB, quota, or LLM work.
- **Automatic Anthropic caching with 1–3 explicit breakpoints.** `anthropicRoute` now sets top-level `cacheControl: { type: 'ephemeral' }` whenever a request carries fewer than 4 explicit cache markers (previously only when it had 0). Callers with 1–3 explicit instruction/message breakpoints now also get automatic sliding-tail caching across tool hops and turns within Anthropic's 4-slot limit.
- **Chat agent defaults.** `createChatAgent` now includes Mastra's `PrefillErrorHandler` (`errorProcessors`) and compacts verbose string-format regexes on all tool schemas (including oRPC/MCP tools via `compactTool`) while sorting tool keys deterministically for cache stability. If you added `new PrefillErrorHandler()` to `errorProcessors` yourself, remove it.
- **Postgres connection timeout.** `pgStorage` now defaults `connectionTimeoutMillis` to `10_000` ms (pass `0` to wait indefinitely).
- **Framework chat subscription throttling.** `useChatSession` in both `better-mastra/vue` and `better-mastra/react` now defaults `throttleMs` to `40` ms (`DEFAULT_CHAT_THROTTLE_MS`), flushing status, message-count and error transitions immediately while throttling intra-message deltas. Pass `{ throttleMs: 0 }` to restore unthrottled per-delta updates.
- **Non-idempotent `POST` retry safety.** `createChatFetch` no longer retries ambiguous post-receipt failures (`timeout`, `connection reset`, `unexpected end of stream`) on `POST` requests, preventing duplicate turns; it still retries pre-receipt connect failures (`Failed to fetch`, `offline`, `ECONNREFUSED`, `ENOTFOUND`) and honors `Retry-After` on `503 draining` responses (twice).
- **Compact Redis embeddings.** `createEmbedder` writes cached query embeddings as compact base64 `Float32Array` values (`f32:...`, ~3x smaller than JSON) (since 0.14 an old JSON value reads as a cache miss).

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
	redis: bunRedis(redis), // or upstashRedis(redis)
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

## 0.8.0

No export was removed. Three changes in behaviour need a look.

### Reply suggestions follow the answer's `finish`

The answer's `finish` chunk is no longer held until the replies are in: they follow it as transient parts on the same stream. `createChatSession` handles this and ends the user turn at the answer. A client of your own that stops reading at `finish` loses the replies: read to the end of the stream.

### Compact tool schemas reach only inputs built with `toolInputSchema`

`toolInputSchema(zodSchema)` from `better-mastra/tools` now leaves out the regular expression zod writes for a string format (190 characters for a UUID, 330 for a datetime). Nothing is wired, and nothing else is changed:

- A tool whose `inputSchema` is `toolInputSchema(…)` gets the compact schema.
- A tool made elsewhere and passed as `defineTool({ tool })` keeps the schema its maker wrote. That includes orpc-fn's `createMastraTool`, which converts with oRPC's own converter, and MCP tools.

The changed schemas are a new prompt prefix, so the provider's cache is written once more on the first turn after the deploy.

### A list of instruction blocks is cached per block

`plan.instructions` may be a list. Each block is its own system message and the last two end in a cache breakpoint. A string behaves as before. To let the first block and the tools be read from the cache across users, put what every user shares first and what one workspace shares after it:

```ts
plan: {
	instructions: [sharedRules, workspaceInstructions],
	signal: `The user is on ${page}.` // what changes per request
}
```
