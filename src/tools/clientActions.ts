/**
 * Actions the client runs for the agent (open a screen, fill a form). The
 * client sends their definitions with the request; each becomes a Mastra tool
 * without `execute`, passed as the turn's `clientTools`, so its call streams
 * to the client, which answers with `addToolOutput`. The server never
 * interprets the name.
 */

import { createTool } from '@mastra/core/tools'
import type { JSONSchema7 } from 'json-schema'

import type { ClientToolDef } from '../protocol/index.js'
import { compactJsonSchema } from '../protocol/jsonSchema.js'

const PERMISSIVE_OBJECT_SCHEMA: JSONSchema7 = {
	type: 'object',
	properties: {},
	additionalProperties: true
}

/**
 * Each action as a Mastra tool without `execute`, under its own name. Its
 * schema is compacted here too: the request body is the client's, and an
 * older or foreign client may send it uncompacted.
 */
export function buildClientActionTools(
	definitions: readonly ClientToolDef[]
): Record<string, ReturnType<typeof createTool>> {
	return Object.fromEntries(
		definitions.map((definition) => [
			definition.name,
			createTool({
				id: definition.name,
				description: definition.description,
				inputSchema:
					Object.keys(definition.jsonSchema).length > 0
						? (compactJsonSchema(definition.jsonSchema) as JSONSchema7)
						: PERMISSIVE_OBJECT_SCHEMA,
				requireApproval: definition.requiresApproval === true
			})
		])
	)
}

/**
 * The page actions as the turn plan's `clientTools`, with each one's tier
 * (`approval` when it asks the user to confirm, else `page`) and the names
 * that wait for approval. An action named like one of `serverTools` is left
 * out: the server never lets the page decide what one of its tools does.
 * Of two actions with one name the last one counts, as in
 * `buildClientActionTools`.
 */
export function clientActionToolSet(
	definitions: readonly ClientToolDef[],
	options: { readonly serverTools?: Readonly<Record<string, unknown>> } = {}
): {
	readonly clientTools: Record<string, ReturnType<typeof createTool>>
	readonly toolTiers: Record<string, 'approval' | 'page'>
	readonly approvalTools: string[]
	readonly names: string[]
} {
	const serverTools = options.serverTools ?? {}
	const actions = [
		...new Map(
			definitions
				.filter((definition) => !Object.hasOwn(serverTools, definition.name))
				.map((definition) => [definition.name, definition])
		).values()
	]

	return {
		clientTools: buildClientActionTools(actions),
		toolTiers: Object.fromEntries(
			actions.map((action) => [
				action.name,
				action.requiresApproval ? 'approval' : 'page'
			])
		),
		approvalTools: actions
			.filter((action) => action.requiresApproval)
			.map((action) => action.name),
		names: actions.map((action) => action.name)
	}
}
