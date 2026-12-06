/**
 * JSON Schema as the model reads it, shared by server tools, client actions
 * and the MCP relay. Imports only hanzio, so `better-mastra/mcp-relay` loads
 * it without zod; the zod conversion is in `modelJsonSchema.ts`.
 */

import { isRecord, omit } from 'hanzio'

export type JsonSchemaObject = Record<string, unknown>

/** The formats that tell the model what string to write. */
export const DATE_FORMATS: readonly string[] = [
	'date-time',
	'date',
	'time',
	'duration'
]

/**
 * Standard formats whose `pattern` only repeats the format's name as a
 * regular expression (190 chars for UUID, 330 for datetime). Author-written
 * patterns (`.regex()`, `.startsWith()`) and custom id patterns stay.
 */
export const NAMED_FORMATS: readonly string[] = [
	...DATE_FORMATS,
	'uuid',
	'email',
	'uri',
	'ipv4',
	'ipv6'
]

/**
 * Strips `$schema`, and the `pattern` of every named string format and the
 * `format` name itself unless it is a date or time, across the schema tree.
 */
export function compactJsonSchema(
	node: Readonly<JsonSchemaObject>
): JsonSchemaObject {
	const next: JsonSchemaObject = {}

	for (const [key, value] of Object.entries(node)) {
		if (key === '$schema') continue

		if (
			(key === 'properties' ||
				key === '$defs' ||
				key === 'definitions' ||
				key === 'dependentSchemas' ||
				key === 'patternProperties') &&
			isRecord(value)
		) {
			const mapped: JsonSchemaObject = {}
			for (const [propKey, propVal] of Object.entries(value)) {
				mapped[propKey] = isRecord(propVal)
					? compactJsonSchema(propVal)
					: propVal
			}
			next[key] = mapped
			continue
		}

		if (
			(key === 'anyOf' ||
				key === 'oneOf' ||
				key === 'allOf' ||
				key === 'prefixItems') &&
			Array.isArray(value)
		) {
			next[key] = value.map((item) =>
				isRecord(item) ? compactJsonSchema(item) : item
			)
			continue
		}

		if (
			(key === 'items' ||
				key === 'additionalProperties' ||
				key === 'not' ||
				key === 'if' ||
				key === 'then' ||
				key === 'else') &&
			isRecord(value)
		) {
			next[key] = compactJsonSchema(value)
			continue
		}

		next[key] = value
	}

	if (typeof next.format === 'string' && NAMED_FORMATS.includes(next.format)) {
		delete next.pattern
		if (!DATE_FORMATS.includes(next.format)) delete next.format
	}

	return next
}

/** The schema without the named properties, in `properties` and in `required`; `required` is left out once empty. */
export function withoutProperties<T extends Readonly<JsonSchemaObject>>(
	schema: T,
	names: readonly string[]
): T {
	if (names.length === 0 || !isRecord(schema.properties)) return schema

	const { required, ...rest } = schema
	const visibleRequired = Array.isArray(required)
		? required.filter((name) => !names.includes(name))
		: []

	return {
		...rest,
		properties: omit(schema.properties, names),
		...(visibleRequired.length > 0 && { required: visibleRequired })
	} as unknown as T
}
