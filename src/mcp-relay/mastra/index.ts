/**
 * A relay's tools as agent tools. Its own subpath so that
 * `better-mastra/mcp-relay` loads nothing from Mastra: an MCP server without
 * Mastra relays tools too, and only an app with an agent needs this.
 */

import type { RequestContext } from '@mastra/core/request-context'
import { createTool, type ToolExecutionContext } from '@mastra/core/tools'
import type { CallToolResult, Tool } from '@modelcontextprotocol/client'

import {
	type DefinedTool,
	defineTool,
	jsonSchemaInput,
	type ToolErrorMasking,
	ToolRefusal,
	type ToolTier
} from '../../tools/index.js'
import type { McpRelay } from '../relay.js'
import { mcpResultText } from '../result.js'

export type RelayToolsOptions<Caller> = {
	/**
	 * Who a call acts as, from the run's request context, such as a
	 * `defineRequestContextHolder`'s value. The tool's execution context is
	 * there too, for what only the run knows (its messages).
	 */
	caller: (
		requestContext: RequestContext,
		context: ToolExecutionContext
	) => Caller | Promise<Caller>
	/** Each tool's tier, from the tool as the relay offers it. Default: `readOnlyHint` ? `'read'` : `'write'`. */
	tier?: (tool: Tool) => ToolTier
	/** `defineTool`'s `maskErrors` for every tool. It masks an error result only with `remoteErrors: 'error'`. */
	maskErrors?: boolean | ToolErrorMasking
	/**
	 * What an error result (`isError`) becomes. `'refusal'` (default): a
	 * `ToolRefusal` with its text, which reaches the model even with
	 * `maskErrors`, so the model reads why the remote refused. `'error'`: a
	 * plain `Error` with its text, which `maskErrors` turns into its sentence
	 * and hands to its `onError`, for a remote whose error text should not
	 * reach the model. That masks the relay's own failure sentences too (the
	 * remote is down, a credential was refused).
	 */
	remoteErrors?: 'refusal' | 'error'
	/** The data namespaces each tool changes, which the client refetches. */
	invalidates?: (tool: Tool) => readonly string[]
	/**
	 * What a call that worked returns. Default `mcpResultText(result)`. An
	 * error result never reaches it: its text is thrown as a `ToolRefusal`.
	 */
	toResult?: (
		result: CallToolResult,
		call: { readonly tool: Tool; readonly caller: Caller }
	) => unknown
}

/** The tools built for each discovered list, per relay and options object: each tool's `execute` calls its one relay. */
const builtFor = new WeakMap<
	object,
	WeakMap<object, WeakMap<Tool[], DefinedTool[]>>
>()

/**
 * The relay's tools as agent tools, each under its relayed name with the
 * remote's description and input schema (the remote checks its own input)
 * and the hidden inputs already left out. A call goes to the remote as
 * `caller`. Built once per relay, per list it hands out and per `options`
 * object, so define the options once, not per turn.
 */
export async function relayTools<Caller>(
	relay: McpRelay<Caller>,
	options: RelayToolsOptions<Caller>
): Promise<DefinedTool[]> {
	const tools = await relay.tools()
	let byOptions = builtFor.get(relay)
	if (!byOptions) {
		byOptions = new WeakMap()
		builtFor.set(relay, byOptions)
	}
	let byList = byOptions.get(options)
	if (!byList) {
		byList = new WeakMap()
		byOptions.set(options, byList)
	}
	const cached = byList.get(tools)
	if (cached) return cached

	const defined = tools.map((tool) => relayedTool(relay, tool, options))
	byList.set(tools, defined)
	return defined
}

function relayedTool<Caller>(
	relay: McpRelay<Caller>,
	tool: Tool,
	options: RelayToolsOptions<Caller>
): DefinedTool {
	return defineTool({
		tier:
			options.tier?.(tool) ??
			(tool.annotations?.readOnlyHint ? 'read' : 'write'),
		...(options.maskErrors !== undefined && { maskErrors: options.maskErrors }),
		...(options.invalidates && { invalidates: options.invalidates(tool) }),
		tool: createTool({
			id: tool.name,
			description: tool.description ?? tool.title ?? tool.name,
			inputSchema: jsonSchemaInput(tool.inputSchema),
			execute: async (input, context) => {
				const { requestContext } = context
				if (!requestContext) {
					throw new Error(
						`The relayed tool ${tool.name} ran without a request context.`
					)
				}
				// Mastra's execute context, typed loosely by `createTool`'s inference.
				const caller = await options.caller(
					requestContext,
					context as ToolExecutionContext
				)
				const result = await relay.callTool(
					tool.name,
					input as Record<string, unknown> | undefined,
					caller,
					{ ...(context.abortSignal && { signal: context.abortSignal }) }
				)
				if (result.isError) {
					const message = mcpResultText(result) || `${tool.name} failed.`
					throw options.remoteErrors === 'error'
						? new Error(message)
						: new ToolRefusal(message)
				}
				return options.toResult
					? options.toResult(result, { tool, caller })
					: mcpResultText(result)
			}
		})
	})
}
