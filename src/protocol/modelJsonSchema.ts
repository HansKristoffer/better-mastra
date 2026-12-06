import { z } from 'zod'

import {
	DATE_FORMATS,
	type JsonSchemaObject,
	NAMED_FORMATS
} from './jsonSchema.js'

/**
 * A zod input as the JSON Schema a model reads, compacted as
 * `compactJsonSchema` compacts, and with `maxArrayItems` every list capped.
 * Zod's own export rejects `z.date()`. Model tools send JSON, so a date is an
 * ISO string, and a union branch that is a `Date` object is dropped because
 * the model can only send its string branch.
 */
export function toModelJsonSchema(
	schema: z.ZodType,
	options: { readonly maxArrayItems?: number | undefined } = {}
): JsonSchemaObject {
	const { maxArrayItems } = options
	const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema, {
		io: 'input',
		target: 'draft-7',
		unrepresentable: 'any',
		override: ({ zodSchema, jsonSchema: node }) => {
			const def = zodSchema._zod.def

			if (def.type === 'date') {
				node.type = 'string'
				node.format = 'date-time'
			}

			if (
				typeof node.format === 'string' &&
				NAMED_FORMATS.includes(node.format)
			) {
				delete node.pattern

				if (!DATE_FORMATS.includes(node.format)) delete node.format
			}

			if (def.type === 'array' && maxArrayItems !== undefined) {
				const ownMax =
					typeof node.maxItems === 'number' ? node.maxItems : maxArrayItems

				node.maxItems = Math.min(ownMax, maxArrayItems)
			}

			if (def.type === 'union') {
				const isDateBranch = (index: number) =>
					def.options[index]?._zod.def.type === 'date'

				// Zod writes a union as `anyOf`, or as `oneOf` when it is exclusive.
				for (const keyword of ['anyOf', 'oneOf'] as const) {
					const branches = node[keyword]

					if (Array.isArray(branches)) {
						node[keyword] = branches.filter(
							(_branch, index) => !isDateBranch(index)
						)
					}
				}
			}
		}
	})

	return jsonSchema
}
