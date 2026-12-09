# Changelog

A release with a breaking or wiring change has upgrade notes in [UPGRADING.md](./UPGRADING.md), which ships beside this file: the removed exports with their replacements, the wiring as code, and a check for duplicate peers.

## [0.15.0](https://github.com/HansKristoffer/better-mastra/compare/v0.14.0...v0.15.0) (2026-12-09)


### Features

* harden chat turns, chat route, resumable streams, and studio guard ([#69](https://github.com/HansKristoffer/better-mastra/issues/69)) ([03534c2](https://github.com/HansKristoffer/better-mastra/commit/03534c24c4b94c9ff10b985b44672cd1767504eb))

## [0.14.0](https://github.com/HansKristoffer/better-mastra/compare/v0.13.0...v0.14.0) (2026-12-06)


### ⚠ BREAKING CHANGES

* move the cross-cutting tests home and finish the blocked removals
* **analytics:** drop posthogGenerations and capture.batch
* **resumable:** one eval-based thread lock, locator required with redis
* **turn:** trim reply-suggestion plumbing, runChatTurn internals and /turn exports
* **attachments:** use hanzio helpers (the `legacy` reader stays)
* **react,vue:** drop ToolParts, Vue useWordReveal and useScreenContext enabled
* **client:** drop unused session options and dispatcher, list exports explicitly
* **mcp-relay:** one remote-call helper, hanzio abort helpers
* **turn:** drop plan and agent knobs no consumer sets
* **models:** drop unreachable route options and leaked internals
* **tools:** one JSON-schema path and no unused tool options
* **evals:** drop --tag and --output, list the public exports explicitly
* **react:** drop StreamingMarkdown's onLinkPress and markdownit props
* **turn:** ratings only from the app's store, fewer thread-handler options
* **dictation:** drop unused dictation exports and test-only options
* **dictation:** one dictation controller under thin React and Vue bindings
* **evals:** one reader for answers, trim runEvalCase options
* **runtime:** drop the root storage shims and move storage helpers into pg
* **embeddings:** drop clearCache, the JSON cache format and leaked helpers
* **hono:** one ChatRouteOptions with a required bodySchema
* **evals:** delete unused Mastra scorers, experiment task, replay, dry-run aliases and scoreLabels

### Bug Fixes

* keep three edge behaviours the refactor changed ([a2bb8de](https://github.com/HansKristoffer/better-mastra/commit/a2bb8de5371be7ad9261a2cd854d69898dd61db0))


### Code Refactoring

* **analytics:** drop posthogGenerations and capture.batch ([4a8363c](https://github.com/HansKristoffer/better-mastra/commit/4a8363c49b8dd238f215fb3f6c92626e1a7b1878))
* **attachments:** use hanzio helpers ([f6230ec](https://github.com/HansKristoffer/better-mastra/commit/f6230ec5559ca2629502b0c8920d798f0857718b))
* **client:** drop unused session options and dispatcher, list exports explicitly ([ccaaac9](https://github.com/HansKristoffer/better-mastra/commit/ccaaac9b9ed40a183bfdd8b8ec9dd3b958b3de29))
* **dictation:** drop unused dictation exports and test-only options ([09298d5](https://github.com/HansKristoffer/better-mastra/commit/09298d5398f6bf4642ba8d438c724ba688de95e3))
* **dictation:** one dictation controller under thin React and Vue bindings ([47cd1b9](https://github.com/HansKristoffer/better-mastra/commit/47cd1b93dc788bffa7a9dd56de60faf44ad23eed))
* **embeddings:** drop clearCache, the JSON cache format and leaked helpers ([bc37619](https://github.com/HansKristoffer/better-mastra/commit/bc376196bfdc21a3ffda2871dc0aed0a09e003c3))
* **evals:** delete unused Mastra scorers, experiment task, replay, dry-run aliases and scoreLabels ([e92ea2b](https://github.com/HansKristoffer/better-mastra/commit/e92ea2b2552656d8364835671ae83d33e9f576dd))
* **evals:** drop --tag and --output, list the public exports explicitly ([2cf7786](https://github.com/HansKristoffer/better-mastra/commit/2cf7786cb0c3da87894c0b5a0c424f702b0f237b))
* **evals:** one reader for answers, trim runEvalCase options ([6490991](https://github.com/HansKristoffer/better-mastra/commit/6490991e37248be5ade18805d24408ec5f552418))
* **hono:** one ChatRouteOptions with a required bodySchema ([1b7dc51](https://github.com/HansKristoffer/better-mastra/commit/1b7dc51b97a522a3b8e04bc92807c76fd0dfaae1))
* **mcp-relay:** one remote-call helper, hanzio abort helpers ([4efde1b](https://github.com/HansKristoffer/better-mastra/commit/4efde1bb94eb022b1e02550bc5564544bded784a))
* **models:** drop unreachable route options and leaked internals ([3f2e5de](https://github.com/HansKristoffer/better-mastra/commit/3f2e5de1a98aa3c906bb09abd036b944d7af163d))
* move the cross-cutting tests home and finish the blocked removals ([103a628](https://github.com/HansKristoffer/better-mastra/commit/103a6285566bcd7eee17dd350a6cac73362d7e72))
* **react,vue:** drop ToolParts, Vue useWordReveal and useScreenContext enabled ([52eece9](https://github.com/HansKristoffer/better-mastra/commit/52eece9b0ead0974b4090bec7034d716204b69d6))
* **react:** drop StreamingMarkdown's onLinkPress and markdownit props ([d71d3d7](https://github.com/HansKristoffer/better-mastra/commit/d71d3d7768249dcef0222e3bb37fc76c2c18d503))
* **resumable:** one eval-based thread lock, locator required with redis ([be88a32](https://github.com/HansKristoffer/better-mastra/commit/be88a3235fa26a8a4537ff7bc1be5a652642a120))
* **runtime:** drop the root storage shims and move storage helpers into pg ([22015c0](https://github.com/HansKristoffer/better-mastra/commit/22015c08bacd8c242014b1c0a5554e95f52da420))
* **tools:** one JSON-schema path and no unused tool options ([c9e583e](https://github.com/HansKristoffer/better-mastra/commit/c9e583e11311c1b0d083fbad7bed42776d5c3bd1))
* **turn:** drop plan and agent knobs no consumer sets ([d3c8d17](https://github.com/HansKristoffer/better-mastra/commit/d3c8d179f81d845c7795c362b2f54c2de040072a))
* **turn:** ratings only from the app's store, fewer thread-handler options ([8c25121](https://github.com/HansKristoffer/better-mastra/commit/8c251211a349e43ff4924b5a1a1efd8d49e44882))
* **turn:** trim reply-suggestion plumbing, runChatTurn internals and /turn exports ([d7fa574](https://github.com/HansKristoffer/better-mastra/commit/d7fa5748d5538c9d06976a27a46e2d6c976fcd3e))

## [0.13.0](https://github.com/HansKristoffer/better-mastra/compare/v0.12.0...v0.13.0) (2026-11-29)


### Features

* **client:** export foldToolParts ([94e832b](https://github.com/HansKristoffer/better-mastra/commit/94e832b15faddafae44b49913d67d2f52a0fa3ee))
* **client:** scope toolPartStatus to its message ([9712842](https://github.com/HansKristoffer/better-mastra/commit/97128425b9ec14bd6d2adbe8a178d84d31ffb1a4))
* **embeddings:** add onBatch to embedMany ([90ae585](https://github.com/HansKristoffer/better-mastra/commit/90ae585bc04fd237299885ddf824e1391fc1f5c3))
* **embeddings:** add onRequest timing hook ([181a2b6](https://github.com/HansKristoffer/better-mastra/commit/181a2b69b5202df56eca70c8b210eb90937be1d3))
* **embeddings:** add queryMaxRetries ([9eb93a4](https://github.com/HansKristoffer/better-mastra/commit/9eb93a4b52b09d9564417c87d4e497f516185058))
* rollout follow-ups for embeddings, tool status, composer, admission and hanzio 5 ([6c954a1](https://github.com/HansKristoffer/better-mastra/commit/6c954a125a3f39a00443a5a0b8a028cb03ebfe60))
* **usage:** admitUserRequest sends its script by SHA over a raw redis client ([6e0e50c](https://github.com/HansKristoffer/better-mastra/commit/6e0e50c70b2c2aec3ae1906df8aa64e205cbfd7e))
* **vue,react:** pass change marks and the message to ToolParts ([f339cf8](https://github.com/HansKristoffer/better-mastra/commit/f339cf88f494699723132a6a0ce8aa053c2ac0ea))
* **vue,react:** useChatComposer queue option ([c574185](https://github.com/HansKristoffer/better-mastra/commit/c5741850947bb2274022c51cdfb65e1518c00c4f))


### Bug Fixes

* **client:** copy a pushed answer so tool parts re-render when their result arrives ([a5604e6](https://github.com/HansKristoffer/better-mastra/commit/a5604e62226971e8326552467faa76dac8d23e51))
* **client:** count change marks in fold ([0cdedd0](https://github.com/HansKristoffer/better-mastra/commit/0cdedd0ec6dd2acd911495c3694183c56ec4a31c))
* **client:** re-render tool cards when their result arrives ([14f2f72](https://github.com/HansKristoffer/better-mastra/commit/14f2f72e01aab17f7dd5ca5a0a12fb5d960d718a))
* **deps:** depend on hanzio ^5.0.0 ([d94bf8c](https://github.com/HansKristoffer/better-mastra/commit/d94bf8c01cdd688b8de21aa88d4f4eec59d990ed))
* **embeddings:** reject non-finite vector values ([246dab2](https://github.com/HansKristoffer/better-mastra/commit/246dab2ca6ba72dc49c9224977c8e7c0953f8cc0))
* **turn:** run async refinements on the chat body schema ([120ef80](https://github.com/HansKristoffer/better-mastra/commit/120ef808188448e52d0d7578cd7915c3681cedc8))

## [0.12.0](https://github.com/HansKristoffer/better-mastra/compare/v0.11.0...v0.12.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* **dictation:** default to Soniox stt-rt-v6, as v5 is removed on 2026-12-15

### Features

* **attachments:** add attachment draft store with React and Vue bindings ([dfb003c](https://github.com/HansKristoffer/better-mastra/commit/dfb003cced33dfb7f268ea81729c0f2a205ff51d))
* **attachments:** add attachmentRefs url codec to protocol ([a7eabd1](https://github.com/HansKristoffer/better-mastra/commit/a7eabd126d141d10fe157b8904143cb4d78dab8f))
* **attachments:** add better-mastra/attachments with defineChatAttachments ([f664b6a](https://github.com/HansKristoffer/better-mastra/commit/f664b6a45f88f39b54beed8ac582b8e2e13ca4c0))
* **attachments:** files on chat messages, with better-mastra/attachments and a client draft ([828088b](https://github.com/HansKristoffer/better-mastra/commit/828088bad6f0698ae7e0fd72d00622c178bc164b))
* **client:** describeToolInput and humanizeToolName ([5bf382f](https://github.com/HansKristoffer/better-mastra/commit/5bf382fbfccaec01b7bbb2d435d463ebbb06bcf0))
* **client:** readTurnView, toolPartStatus and a step summary in fold ([91ce289](https://github.com/HansKristoffer/better-mastra/commit/91ce289d70940ac34406eedf8d1da9ae0c84c4fe))
* **client:** turn view, composer, tool status and dictation field for chat clients ([29569ae](https://github.com/HansKristoffer/better-mastra/commit/29569ae5c2d8d62a86d384e019eeeee4b3306e5b))
* **dictation:** useDictationField for Vue and React ([cc220dd](https://github.com/HansKristoffer/better-mastra/commit/cc220dd4c04cfd9d06ef454337e83dcbd4773508))
* **embeddings:** input caps, token-budget batches, rejected-input bisect and budgeted, hedged queries ([42ca04c](https://github.com/HansKristoffer/better-mastra/commit/42ca04cdd5970a26634b2fc0dbebaa2d14cb0822))
* **embeddings:** input caps, token-budget batches, rejected-input splitting and budgeted queries ([2c8834a](https://github.com/HansKristoffer/better-mastra/commit/2c8834a8cb9a3fe29a22fd87d4559fd99f338ce8))
* **evals:** judge a case with caseJudge ([a22b1f7](https://github.com/HansKristoffer/better-mastra/commit/a22b1f74862e5a531642ac7d98281697cfdca117))
* **evals:** take the registry's cost, a memory and a turn result in runEvalCase ([9645490](https://github.com/HansKristoffer/better-mastra/commit/96454903d10bf01c5f1ed107a40d1e51a9755327))
* **hono:** parse the chat body with createChatRoute({ bodySchema }) ([970f29e](https://github.com/HansKristoffer/better-mastra/commit/970f29eb37011a443621370f1c9bd850dde4094d))
* **mcp-relay:** add mcpResultText ([7a53923](https://github.com/HansKristoffer/better-mastra/commit/7a5392373754f7c2966d16ae225d3f0dc5e05a6d))
* **mcp-relay:** add relayTools in better-mastra/mcp-relay/mastra ([dec1bce](https://github.com/HansKristoffer/better-mastra/commit/dec1bceb00c95b9e2ed2701cde11acd53d4eacbc))
* **mcp-relay:** prune object hidden inputs, pass { tool }, retry once on 401 ([5557b1f](https://github.com/HansKristoffer/better-mastra/commit/5557b1f9df8b926f6f003919bf4523386827e26a))
* **mcp-relay:** relayed MCP tools as agent tools, with pruned hidden inputs and a 401 retry ([9820bc3](https://github.com/HansKristoffer/better-mastra/commit/9820bc34571d2c0e98a1744238925b354ba04e2d))
* **protocol:** add the thread wire schemas ([cdbcade](https://github.com/HansKristoffer/better-mastra/commit/cdbcade42405b4905211da1bbc5a83b15f90e2de))
* **react:** turn view, respondToApproval, useChatComposer and step status in ToolParts ([29ef2d4](https://github.com/HansKristoffer/better-mastra/commit/29ef2d4fbff0a61b144a1739eb9d4687ba0e94f1))
* **tools:** type toToolName, document the write tier and add clientActionToolSet ([9ea6d3a](https://github.com/HansKristoffer/better-mastra/commit/9ea6d3afd2ed93c5e9cc3a0efc1dabc574b9b5ce))
* **turn:** add ownsThread to the thread handlers, deleteResourceThreads and a memory for sweepAbandonedRuns ([8c7d577](https://github.com/HansKristoffer/better-mastra/commit/8c7d57722840012ba3261e388b03cdd9ad0afacd))
* **vue:** turn view, respondToApproval, useChatComposer and step status in ToolParts ([a718b17](https://github.com/HansKristoffer/better-mastra/commit/a718b1781cbec096f41fb5a12a20ce2dc221dc4e))


### Bug Fixes

* **dictation:** default to Soniox stt-rt-v6, as v5 is removed on 2026-12-15 ([f60f0cb](https://github.com/HansKristoffer/better-mastra/commit/f60f0cbf9cf13a1db0c91943c1bc61acae3720c1))
* **evals:** count dry-run writes in noWrites without an isWrite ([8f9570c](https://github.com/HansKristoffer/better-mastra/commit/8f9570c71027e393083001926be8b9032677a4e7))

## [0.11.0](https://github.com/HansKristoffer/better-mastra/compare/v0.10.0...v0.11.0) (2026-11-23)


### Features

* improve assistant performance, caching, multi-replica scaling and client rendering ([#46](https://github.com/HansKristoffer/better-mastra/issues/46)) ([942cef3](https://github.com/HansKristoffer/better-mastra/commit/942cef3addfc0a621db55cfaeffa60e48ec49818))

## [0.10.0](https://github.com/HansKristoffer/better-mastra/compare/v0.9.0...v0.10.0) (2026-11-14)


### ⚠ BREAKING CHANGES

* **client:** `ChatTurnFailure` has a new kind, `truncated`. An exhaustive switch over `failure.kind` needs the case; see UPGRADING.md.
* **turn:** `TurnOutcome` and `turnOutcomes` have a new value, `truncated`. An exhaustive switch or record over the outcomes needs the case; see UPGRADING.md.

### Features

* **client:** the chat session fails a cut-off answer as truncated ([e6ee73f](https://github.com/HansKristoffer/better-mastra/commit/e6ee73f22a7e3dad0ad459a8b9d8802bf081b95d))
* **turn:** a turn the output-token limit cut off is reported as truncated ([d6bd506](https://github.com/HansKristoffer/better-mastra/commit/d6bd5069c49f4317133082e4add8bb0dc184feb7))


### Bug Fixes

* CHANGELOG.md and UPGRADING.md ship in the package ([d472dde](https://github.com/HansKristoffer/better-mastra/commit/d472ddeae7d0de45209f3759d427ec3697987787))

## [0.9.0](https://github.com/HansKristoffer/better-mastra/compare/v0.8.0...v0.9.0) (2026-11-13)


### ⚠ BREAKING CHANGES

* **models:** remove the prompt-cache module
* **models:** better-mastra/models no longer exports cacheMarker, markConversationForCache, movePerTurnContext, PER_TURN_SYSTEM_MESSAGE_OPTIONS, perTurnSystemMessage, promptCacheMiddleware, withPromptCache or CacheProvider. The chat turn's own markers (better-mastra/turn) replace them, and the plan's signal replaces per-turn system messages.

### Features

* **react:** rules and markdownit on StreamingMarkdown ([5d73de4](https://github.com/HansKristoffer/better-mastra/commit/5d73de4c95dd4f1c955addf0b525dc7da8e1e894))
* **resumable:** createThreadLock, one turn per thread across replicas ([3086ec2](https://github.com/HansKristoffer/better-mastra/commit/3086ec28dc232e08a2e13d6b11516ac4c6c87786))
* **turn:** providerOptions on createReplySuggestionsAgent ([944e98b](https://github.com/HansKristoffer/better-mastra/commit/944e98b950d57e4196e82a8d0090532a7cd4706d))
* **turn:** stageMs and streamStartedMs on the finished turn ([944e98b](https://github.com/HansKristoffer/better-mastra/commit/944e98b950d57e4196e82a8d0090532a7cd4706d))


### Bug Fixes

* **client:** no stray asterisk after a lone * in streaming markdown ([d9cc226](https://github.com/HansKristoffer/better-mastra/commit/d9cc2262060e07a5fd761929443352535b3f14d9))
* **evals:** a turn that ends in an error part or times out is recorded as failed ([de3d656](https://github.com/HansKristoffer/better-mastra/commit/de3d656028a361beb8b7cbb65048c38ba37f3632))
* failing sinks, Anthropic cache breakpoints and stale locks; feat: a thread lock ([b07fa7f](https://github.com/HansKristoffer/better-mastra/commit/b07fa7f93f633e0f40639eff6b7bf52d0dc40c3d))
* **mcp-relay:** the tool allowlist matches own keys only ([a7dce81](https://github.com/HansKristoffer/better-mastra/commit/a7dce81b8cac079d5665032529e49417ea3fa4a3))
* **models:** at most four cache breakpoints on the direct Anthropic route ([ff80d84](https://github.com/HansKristoffer/better-mastra/commit/ff80d84f914e39a6158b98b2f8e6b7caa2d68e32))
* **resumable:** a turn another one replaced leaves the newer turn's locator alone ([3086ec2](https://github.com/HansKristoffer/better-mastra/commit/3086ec28dc232e08a2e13d6b11516ac4c6c87786))
* **turn:** a sink that throws no longer cuts the answer or keeps the thread lock ([944e98b](https://github.com/HansKristoffer/better-mastra/commit/944e98b950d57e4196e82a8d0090532a7cd4706d))
* **usage:** see a 429 or a 402 behind the AI SDK's own retries ([34f4203](https://github.com/HansKristoffer/better-mastra/commit/34f4203ccafac6343ff7880a84238caf5957666f))


### Performance Improvements

* **react:** the markdown renderer keeps its parser and renderer across reveal steps ([5d73de4](https://github.com/HansKristoffer/better-mastra/commit/5d73de4c95dd4f1c955addf0b525dc7da8e1e894))


### Code Refactoring

* **models:** remove the prompt-cache module ([ff80d84](https://github.com/HansKristoffer/better-mastra/commit/ff80d84f914e39a6158b98b2f8e6b7caa2d68e32))

## [0.8.0](https://github.com/HansKristoffer/better-mastra/compare/v0.7.0...v0.8.0) (2026-11-13)


### Features

* **analytics:** a span processor that strips content, a turn's model calls and PostHog LLM analytics ([9d39015](https://github.com/HansKristoffer/better-mastra/commit/9d39015c1a8a4828cb34ffc0993f11b68189fc1f))
* cached instruction blocks, replies after the finish, compact tool schemas and eval fixes ([a3a020e](https://github.com/HansKristoffer/better-mastra/commit/a3a020e0619dd152093536182bb12393df54defb))
* **client:** a turn ends at its answer while the replies still arrive ([f1680cc](https://github.com/HansKristoffer/better-mastra/commit/f1680ccf69226d836da5d08e843e199c0f5b42cb))
* **evals:** approvals are not tool errors, a scorer id per tool, and an experiment task with a prepared context ([a000cf5](https://github.com/HansKristoffer/better-mastra/commit/a000cf52f2185842c4f4d3d5889346bc10f2778f))
* **memory:** a reflection threshold on createMemory ([9054bd0](https://github.com/HansKristoffer/better-mastra/commit/9054bd0a8baa981fed6f7ae44817f48ba4d5cce0))
* **pg:** pgStorage gives its store typed as @mastra/pg's class ([6a46d43](https://github.com/HansKristoffer/better-mastra/commit/6a46d4367092a4e8fcd7eb81efa9113929a958b6))
* **protocol:** an app's own refusal codes, and a body parse that checks every message part ([2c97115](https://github.com/HansKristoffer/better-mastra/commit/2c97115c96313313bd751273a036089a2f40a683))
* replay after an approval, change capture, an app's refusal codes and analytics ([9b41600](https://github.com/HansKristoffer/better-mastra/commit/9b41600147814d9be0399f7b7ea97645cf83cc39))
* **resumable:** a reconnect replays the whole answer of a turn that goes on after an approval ([b766a30](https://github.com/HansKristoffer/better-mastra/commit/b766a30409db8556f1aad01a4866fa8e033bf826))
* **tools:** change capture in defineTool, and the rule Undo writes back by ([ad64e83](https://github.com/HansKristoffer/better-mastra/commit/ad64e832114b205ca4659fb651a0ba522e0fd6a7))
* **tools:** tool input schemas without zod's format regexes ([a18b180](https://github.com/HansKristoffer/better-mastra/commit/a18b1800ad9eb682dea4a90abf0245f575ed4fb8))
* **turn:** output processors on the turn plan ([967d4d2](https://github.com/HansKristoffer/better-mastra/commit/967d4d28e8206b4bede3313824bf37548cef02ac))
* **turn:** several stable instruction blocks, each a cache breakpoint ([82735a0](https://github.com/HansKristoffer/better-mastra/commit/82735a0436bc785fee6bb8d17a02e3aa4d8ffe5d))
* **turn:** the answer finishes before its reply suggestions ([d7ac724](https://github.com/HansKristoffer/better-mastra/commit/d7ac7246a4d394458e4b52dd45bf843912665bb5))
* **usage:** cache read and write tokens in the usage breakdown ([23b95c1](https://github.com/HansKristoffer/better-mastra/commit/23b95c11d671a7af7ab34c97146d03a487b88134))

## [0.7.0](https://github.com/HansKristoffer/better-mastra/compare/v0.6.0...v0.7.0) (2026-11-12)


### ⚠ BREAKING CHANGES

* `@mastra/core`, `@mastra/memory`, `@mastra/ai-sdk`, `@ai-sdk/provider`, `ai` and `zod` are optional peers. An app that relied on its package manager installing them must list them, as the README's install line already does.
* **turn:** a too-long message is refused with `message_too_long` instead of `invalid_request`, and messages up to 32,000 characters are accepted where 4,000 was the default.
* **resumable:** `drainTimeoutMs` defaults to 90 s (was 30 s), past the agent's 80 s turn timeout. `TurnOutcome` has a new value, `interrupted`. `ResumableStreams` has a new member, `draining`, which a hand-written implementation must add.
* **protocol:** `clientToolDefSchema` refuses a name every provider refuses (anything but letters, digits, `_` and `-`, starting with a letter or `_`, at most 64) and a description over 2,000 characters.

### Features

* **client:** onSaved, the default body for prepareBody, pendingApproval and createToolRefresh ([1d12c11](https://github.com/HansKristoffer/better-mastra/commit/1d12c11ec859412fcc5e5e4b3c2d244b32eb942e))
* **evals:** a judge call carries its own context; withEvalDryRun keeps the class ([84edf49](https://github.com/HansKristoffer/better-mastra/commit/84edf49977675fbd98b9cc51a8d204f391ed11a4))
* every Mastra and AI SDK peer is optional; /protocol is exported ([06f5b73](https://github.com/HansKristoffer/better-mastra/commit/06f5b73ee8d51fc300a533669d4dbda22fedb099))
* **mcp-relay:** discovery never holds up the host; pick, rename and hide inputs ([e7b3203](https://github.com/HansKristoffer/better-mastra/commit/e7b3203395c2b766ef51c9e7a1f300596e098e51))
* **models:** parseModelId without the registry, and reasoning: 'medium' ([7fa1e17](https://github.com/HansKristoffer/better-mastra/commit/7fa1e1777ef3c32aa49f08d07501f416f1d0f226))
* **protocol:** one web-safe home for the chat's wire contract ([c2461ff](https://github.com/HansKristoffer/better-mastra/commit/c2461ff0ff8b8c7a1a9ea0fe6b97c39652d1266e))
* **resumable:** turn new turns away while draining, and say who aborted a turn ([8c5b6e0](https://github.com/HansKristoffer/better-mastra/commit/8c5b6e0c442ea22df6f39aa1a0c023fd5e71057d))
* **tools:** maskErrors and ToolRefusal, server-only meta, jsonSchemaInput ([792d5ce](https://github.com/HansKristoffer/better-mastra/commit/792d5ce0efa456de3b851d53bc1b4d73e0e27fad))
* **tools:** tool manifest CLI takes --name, --type and --check ([40b6555](https://github.com/HansKristoffer/better-mastra/commit/40b6555fd91fe08b559726d480cd17bc9e7bdce3))
* **turn:** ownsThread for the chat route, and how long each tool took ([802e5b6](https://github.com/HansKristoffer/better-mastra/commit/802e5b64394811b2ef8e3d92a6c4a3e0f444c8ed))
* **turn:** typed usage on the finished turn, message_too_long, fewer reads ([30070b4](https://github.com/HansKristoffer/better-mastra/commit/30070b4ab6eebf3047c3ce56678168b6f6606525))
* **usage:** admissionRefusal, and refusals that say when to try again ([bf5a83e](https://github.com/HansKristoffer/better-mastra/commit/bf5a83ecb1b53001dc49c38d91e351d71df06cd4))

## [0.6.0](https://github.com/HansKristoffer/better-mastra/compare/v0.5.1...v0.6.0) (2026-11-09)


### Features

* **mcp-relay:** offer a remote MCP server's tools on the host's own server ([1b683a9](https://github.com/HansKristoffer/better-mastra/commit/1b683a9716b87209314af9d49f42e4525070522f))
* **mcp-relay:** offer a remote MCP server's tools on the host's own server ([898fa2f](https://github.com/HansKristoffer/better-mastra/commit/898fa2f7ec60710d7c23b9e87edefc5f68aae096))
* **resumable:** bunRedis takes a connect for subscribers and readers ([c5363ea](https://github.com/HansKristoffer/better-mastra/commit/c5363ea837d74e2ca6d23e8a6a9d60e95a4461a4))


### Bug Fixes

* **turn:** a tool's error is the tool's, not a turn failure ([37a6df7](https://github.com/HansKristoffer/better-mastra/commit/37a6df79c7ed76e03e41c91cc805fadd7af2ea9b))
* **turn:** a tool's error is the tool's, not a turn failure; bunRedis takes a connect ([7a99f69](https://github.com/HansKristoffer/better-mastra/commit/7a99f69eb7fb9afaa919837e754d3ed65441764f))

## [0.5.1](https://github.com/HansKristoffer/better-mastra/compare/v0.5.0...v0.5.1) (2026-11-03)


### Bug Fixes

* **client:** send an approval answer when the step has a call queued behind it ([5f8f80d](https://github.com/HansKristoffer/better-mastra/commit/5f8f80d45b81b034622340794226206dea12166a))
* **client:** send an approval answer when the step has a call queued behind it ([d47d6f1](https://github.com/HansKristoffer/better-mastra/commit/d47d6f1b00aa489db2146c169474fb085931f0ec))

## [0.5.0](https://github.com/HansKristoffer/better-mastra/compare/v0.4.0...v0.5.0) (2026-10-26)


### Features

* **resumable:** coordinate and stop turns across replicas ([#28](https://github.com/HansKristoffer/better-mastra/issues/28)) ([ed84a97](https://github.com/HansKristoffer/better-mastra/commit/ed84a97bbc5a1e27f6885775b90fa6982d74dca2))
* **turn:** mark the answer complete before its reply suggestions ([#27](https://github.com/HansKristoffer/better-mastra/issues/27)) ([c217b30](https://github.com/HansKristoffer/better-mastra/commit/c217b3050fd3e31297c21ccb188657d530573742))

## [0.4.0](https://github.com/HansKristoffer/better-mastra/compare/v0.3.0...v0.4.0) (2026-10-21)


### Features

* per-user request limits, abandoned-run sweep hooks and an app-typed tool manifest ([#19](https://github.com/HansKristoffer/better-mastra/issues/19)) ([3190e09](https://github.com/HansKristoffer/better-mastra/commit/3190e0904b78d9303fd3b3b8b78368b80f65d276))


### Bug Fixes

* **cli:** use hanzio/cli's defaultCommand for the evals run command ([#22](https://github.com/HansKristoffer/better-mastra/issues/22)) ([a4b4f14](https://github.com/HansKristoffer/better-mastra/commit/a4b4f14319402bff1c19764cfa27d0883bd49624))

## [0.3.0](https://github.com/HansKristoffer/better-mastra/compare/v0.2.0...v0.3.0) (2026-10-21)


### Features

* hellu's turn, route, client, dictation and evals follow-ups ([#20](https://github.com/HansKristoffer/better-mastra/issues/20)) ([cd1c8ac](https://github.com/HansKristoffer/better-mastra/commit/cd1c8ac00e040112cb756971414ff88ccc24a0ee))

## [0.2.0](https://github.com/HansKristoffer/better-mastra/compare/v0.1.1...v0.2.0) (2026-10-21)


### Features

* **client:** actions see their step, typed resume data ([#15](https://github.com/HansKristoffer/better-mastra/issues/15)) ([e4a694d](https://github.com/HansKristoffer/better-mastra/commit/e4a694da353136b642e4adccadff4e56e5e9197a))
* **hono:** map the chat route's own refusals to app codes ([#17](https://github.com/HansKristoffer/better-mastra/issues/17)) ([25b9fa7](https://github.com/HansKristoffer/better-mastra/commit/25b9fa76ac8eb1e0a13b5e9a07d9dd49a6a3bbce))
* isResumePoint option for joining resumed answers ([#14](https://github.com/HansKristoffer/better-mastra/issues/14)) ([791bcb1](https://github.com/HansKristoffer/better-mastra/commit/791bcb1c8e9a413053544da4531fc4536669961d))
* **react:** safeLinks 'web' for StreamingMarkdown ([#16](https://github.com/HansKristoffer/better-mastra/issues/16)) ([f689207](https://github.com/HansKristoffer/better-mastra/commit/f689207f0b7126f4f65fadbb01752ad1981a9cfc))
* **resumable:** Upstash adapter and app-owned locator ([#12](https://github.com/HansKristoffer/better-mastra/issues/12)) ([e020f3a](https://github.com/HansKristoffer/better-mastra/commit/e020f3a518435749c7760c793639ee7ed8afcd19))
* **runtime:** synchronous storage presets and OpenRouter builder ([#13](https://github.com/HansKristoffer/better-mastra/issues/13)) ([563910d](https://github.com/HansKristoffer/better-mastra/commit/563910dd86f73b9aa34f381762cb9f7f4ada5028))

## [0.1.1](https://github.com/HansKristoffer/better-mastra/compare/v0.1.0...v0.1.1) (2026-10-21)


### Miscellaneous Chores

* release 0.1.1 ([dae890a](https://github.com/HansKristoffer/better-mastra/commit/dae890a54ead4e7d367739ae7e6142a8d91a6d0a))

## 0.1.0 (2026-10-20)


### Features

* chat turn, Hono chat route and agent tools ([#3](https://github.com/HansKristoffer/better-mastra/issues/3)) ([de9124f](https://github.com/HansKristoffer/better-mastra/commit/de9124f7f2f2704a4f13f5c9d9399a55aa6c5650))
* **client:** chat session, React and Vue bindings ([#6](https://github.com/HansKristoffer/better-mastra/issues/6)) ([e4f302e](https://github.com/HansKristoffer/better-mastra/commit/e4f302edbcd5c653819f860cfa1c6c8fffd9d498))
* **dictation:** Soniox realtime dictation for React, Vue and the server ([#2](https://github.com/HansKristoffer/better-mastra/issues/2)) ([2644176](https://github.com/HansKristoffer/better-mastra/commit/2644176d97ddfa864618a6aeb4cdf8223388d7a2))
* **evals:** add evals subpath and better-mastra-evals CLI ([3ba8098](https://github.com/HansKristoffer/better-mastra/commit/3ba8098e822cf4b8ca7f7f7cd20267571e07cee8))
* **evals:** add evals subpath and better-mastra-evals CLI ([9cebfa9](https://github.com/HansKristoffer/better-mastra/commit/9cebfa99e46691a55d6dd6e02ff091273b2e1c98))
* model registry, Mastra presets, usage metering and embeddings ([#4](https://github.com/HansKristoffer/better-mastra/issues/4)) ([fff9e31](https://github.com/HansKristoffer/better-mastra/commit/fff9e31b1d0c43ffd5189825b6a8ed0b0bbe3814))
* **resumable:** memory-first resumable chat streams ([#1](https://github.com/HansKristoffer/better-mastra/issues/1)) ([690e54d](https://github.com/HansKristoffer/better-mastra/commit/690e54db0125a8102d3224cbac92e02d40e14e92))


### Miscellaneous Chores

* start releases at 0.1.0 ([#8](https://github.com/HansKristoffer/better-mastra/issues/8)) ([c48ef98](https://github.com/HansKristoffer/better-mastra/commit/c48ef985173ca339e6f198714fad4ea2ad1950cb))
