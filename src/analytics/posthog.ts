/**
 * PostHog LLM analytics for a chat turn without any of its text: one
 * `$ai_generation` event per model call, under the turn's trace id. The
 * sender posts to PostHog's capture API with `fetch`, so no PostHog SDK is
 * needed; the events also fit `posthog-node`'s `capture`.
 */

import type { ModelCall } from './modelCalls.js'

/** One event as PostHog's capture API and `posthog-node`'s `capture` take it. */
export interface PostHogEvent {
	readonly event: string
	readonly distinctId: string
	readonly properties: Readonly<Record<string, string | number | boolean>>
}

/** Sends one event; it must not throw. */
export type PostHogCapture = (event: PostHogEvent) => void | Promise<void>

const POSTHOG_US_HOST = 'https://us.i.posthog.com'
export const POSTHOG_EU_HOST = 'https://eu.i.posthog.com'

/**
 * A sender for PostHog's capture API. It never throws: a rejected or failed
 * send goes to `onError`, without the event's properties. Events carry
 * `$geoip_disable`, because a server's address says nothing about where the
 * user is. Without an API key it sends nothing.
 */
export function createPostHogCapture(options: {
	readonly apiKey: string | undefined
	/** PostHog's US host (default), `POSTHOG_EU_HOST` or your own. */
	readonly host?: string
	readonly fetch?: typeof fetch
	/** A send that takes longer is abandoned. Default 5 s. */
	readonly timeoutMs?: number
	readonly onError?: (
		error: unknown,
		event: { readonly event: string; readonly status?: number }
	) => void
}): PostHogCapture {
	const { apiKey, onError } = options
	const send = options.fetch ?? fetch
	const url = `${(options.host ?? POSTHOG_US_HOST).replace(/\/+$/, '')}/i/v0/e/`
	const timeoutMs = options.timeoutMs ?? 5_000

	if (!apiKey) return () => {}

	return async ({ event, distinctId, properties }: PostHogEvent) => {
		try {
			const response = await send(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					api_key: apiKey,
					event,
					distinct_id: distinctId,
					properties: { ...properties, $geoip_disable: true }
				}),
				signal: AbortSignal.timeout(timeoutMs)
			})

			if (!response.ok) {
				onError?.(new Error('PostHog rejected an event.'), {
					event,
					status: response.status
				})
			}
		} catch (error) {
			onError?.(error, { event })
		}
	}
}

/**
 * One model call as PostHog's `$ai_generation`. `$ai_input`,
 * `$ai_output_choices` and `$ai_latency` are left out: no text, and Mastra
 * times no single call. The cost is passed through as reported, never
 * estimated by PostHog.
 */
export function toAiGenerationEvent(
	call: ModelCall,
	context: {
		readonly distinctId: string
		readonly traceId: string
		readonly sessionId?: string | undefined
		/** The span's name in PostHog. Default `chat_step`. */
		readonly spanName?: string
		/** The provider PostHog shows, such as `openrouter`. */
		readonly provider?: string
		/** The app's own properties, such as a workspace id. Never message text. */
		readonly properties?: Readonly<
			Record<string, string | number | boolean | undefined>
		>
	}
): PostHogEvent {
	const properties = {
		$ai_trace_id: context.traceId,
		$ai_session_id: context.sessionId,
		$ai_span_id: call.responseId || undefined,
		$ai_span_name: context.spanName ?? 'chat_step',
		$ai_model: call.modelId,
		$ai_provider: context.provider,
		$ai_input_tokens: call.inputTokens,
		$ai_output_tokens: call.outputTokens,
		$ai_cache_read_input_tokens: call.cacheReadTokens,
		$ai_cache_creation_input_tokens: call.cacheWriteTokens,
		// The input total includes the cached tokens.
		$ai_cache_reporting_exclusive: false,
		$ai_total_cost_usd: call.costUsd,
		$ai_cost_passthrough: call.costUsd === undefined ? undefined : true,
		$ai_stop_reason: call.stopReason,
		$ai_is_error: call.stopReason === 'error',
		...context.properties
	}

	return {
		event: '$ai_generation',
		distinctId: context.distinctId,
		properties: Object.fromEntries(
			Object.entries(properties).filter(
				(entry): entry is [string, string | number | boolean] =>
					entry[1] !== undefined
			)
		)
	}
}
