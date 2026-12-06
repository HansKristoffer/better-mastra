/**
 * Tool input schemas as Mastra takes them (a Standard Schema with JSON Schema
 * attached): a zod input described with every date as an ISO string and
 * without the regular expressions zod writes for a string format, and any
 * schema with its hidden inputs removed. Validation checks the model's input
 * with the original schema but hands the raw input on, so a procedure parses
 * and transforms it once.
 */

import type { StandardSchemaWithJSON } from '@mastra/core/schema'
import type { Tool } from '@mastra/core/tools'
import {
	isRecord,
	mapValues,
	omit,
	typedSwitch,
	typedSwitchGroup
} from 'hanzio'
import type { z } from 'zod'
import {
	compactJsonSchema,
	type JsonSchemaObject,
	withoutProperties
} from '../protocol/jsonSchema.js'
import { toModelJsonSchema } from '../protocol/modelJsonSchema.js'

// biome-ignore lint/suspicious/noExplicitAny: any Mastra tool, whatever its schemas.
type AnyTool = Tool<any, any, any, any, any, any, any>

const COMPACTED_TOOLS = new WeakMap<AnyTool, AnyTool>()
/** Each schema's compacted copy; a schema made here is its own, as it is compact already. */
const COMPACTED_SCHEMAS = new WeakMap<object, ToolInputSchema>()

interface ValidationIssue {
	readonly message: string
	readonly path?:
		ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
}

type ValidationResult =
	| { readonly value: unknown; readonly issues?: undefined }
	| { readonly issues: readonly ValidationIssue[]; readonly value?: undefined }

/** A Standard Schema with JSON Schema attached, the form Mastra accepts as a tool input. */
export type ToolInputSchema = StandardSchemaWithJSON<unknown>

type Validate = ToolInputSchema['~standard']['validate']

export interface ToolInputSchemaOptions {
	/** Caps every list, so one change stays one Undo. */
	readonly maxArrayItems?: number | undefined
}

/** An ISO datetime that ends in an offset such as `+02:00`, or in no zone at all, not `Z`. */
const NON_UTC_DATETIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:[+-]\d{2}:?\d{2})?$/

/**
 * A zod object input as a tool input: `z.date()` offered as an ISO string and
 * coerced back before validation, string formats described compactly, and
 * with `maxArrayItems` every list capped. Throws for an input that is not an
 * object, a programming error.
 */
export function toolInputSchema(
	schema: z.ZodType,
	options: ToolInputSchemaOptions = {}
): ToolInputSchema {
	const jsonSchema = toModelJsonSchema(schema, options)

	if (jsonSchema.type !== 'object') {
		throw new Error('A tool must take an object input.')
	}

	return standardSchema(jsonSchema, (value) => {
		const input = coerceDateStrings(schema, value)
		const result = schema['~standard'].validate(input) as
			ValidationResult | Promise<ValidationResult>

		if (result instanceof Promise) {
			throw new Error('A tool input must validate synchronously.')
		}

		const issues = [
			...(result.issues ?? []),
			...findOverlongLists(input, options.maxArrayItems, [])
		]

		return issues.length > 0 ? { issues } : { value: input }
	})
}

/**
 * The schema without the hidden inputs: the model neither sees nor sends
 * them. One the model sends is dropped, and an issue about one is left for
 * the tool, which receives the turn's value.
 */
export function withHiddenInputs(
	schema: ToolInputSchema,
	hiddenInputs: readonly string[]
): ToolInputSchema {
	const own = schema['~standard']
	const validate = (value: unknown) => {
		const input = withoutKeys(value, hiddenInputs)
		const finish = (result: ValidationResult): ValidationResult => {
			const issues = (result.issues ?? []).filter(
				(issue) => !isHiddenInputIssue(issue, hiddenInputs)
			)

			if (issues.length > 0) return { issues }

			return { value: result.issues ? input : result.value }
		}
		const result = own.validate(input) as
			ValidationResult | Promise<ValidationResult>

		return result instanceof Promise ? result.then(finish) : finish(result)
	}

	return mapJsonSchema(
		schema,
		(jsonSchema) => withoutProperties(jsonSchema, hiddenInputs),
		validate as Validate
	)
}

/**
 * The input with each ISO string a `z.date()` field takes turned into a
 * `Date`, and a datetime with an offset or no zone turned into UTC where
 * `z.string().datetime()` refuses offsets. A `Date` stays as it is, so an
 * approved call that comes back from the run's snapshot as JSON passes again.
 */
export function coerceDateStrings(
	schema: z.core.$ZodType,
	value: unknown
): unknown {
	const def = (schema as z.core.$ZodTypes)._zod.def

	return typedSwitch(
		def,
		'type',
		{
			date: (date) =>
				typeof value === 'string' && !date.coerce ? new Date(value) : value,
			string: (string) =>
				typeof value === 'string' && refusesOffsets(string)
					? toUtcDatetime(value)
					: value,
			...typedSwitchGroup(
				def,
				'type',
				['optional', 'nullable', 'default', 'prefault', 'readonly'],
				(wrapper) =>
					value === undefined || value === null
						? value
						: coerceDateStrings(wrapper.innerType, value)
			),
			object: (object) =>
				isRecord(value)
					? mapValues(value, (field, key) => {
							const fieldSchema = object.shape[key]

							return fieldSchema ? coerceDateStrings(fieldSchema, field) : field
						})
					: value,
			array: (array) =>
				Array.isArray(value)
					? value.map((item) => coerceDateStrings(array.element, item))
					: value
		},
		() => value
	)
}

/**
 * Any Standard Schema with JSON Schema (Zod, oRPC `createMastraTool`,
 * `toolInputSchema`, `jsonSchemaInput`) with its JSON Schema compacted, and
 * its validator untouched. One copy per schema.
 */
export function compactToolInputSchema(
	schema: ToolInputSchema
): ToolInputSchema {
	const cached = COMPACTED_SCHEMAS.get(schema)
	if (cached) return cached

	if (!schema['~standard']?.jsonSchema) return schema

	const compacted = mapJsonSchema(schema, compactJsonSchema)
	COMPACTED_SCHEMAS.set(schema, compacted)
	return compacted
}

/**
 * A copy of any Mastra tool with its JSON input schema compacted (an orpc-fn
 * `createMastraTool` tool, a zod schema or a raw JSON Schema), with execution
 * and validation untouched. One copy per tool.
 */
export function compactTool<T extends AnyTool>(tool: T): T {
	if (!tool.inputSchema) return tool

	let copy = COMPACTED_TOOLS.get(tool)
	if (copy) return copy as T

	const inputSchema = tool.inputSchema as unknown
	let compacted: unknown
	if (
		isRecord(inputSchema) &&
		isRecord(inputSchema['~standard']) &&
		isRecord(inputSchema['~standard'].jsonSchema)
	) {
		compacted = compactToolInputSchema(
			inputSchema as unknown as ToolInputSchema
		)
	} else if (isRecord(inputSchema) && typeof inputSchema.type === 'string') {
		compacted = compactJsonSchema(inputSchema)
	} else {
		return tool
	}

	if (compacted === tool.inputSchema) return tool
	copy = Object.assign(Object.create(Object.getPrototypeOf(tool)), tool, {
		inputSchema: compacted
	}) as AnyTool
	COMPACTED_TOOLS.set(tool, copy)
	return copy as T
}

/**
 * A JSON Schema as a tool input, such as an MCP tool's `inputSchema`,
 * compacted. It does not validate: the service behind the tool checks its
 * own input.
 */
export function jsonSchemaInput(
	schema: Readonly<Record<string, unknown>>
): ToolInputSchema {
	return standardSchema(compactJsonSchema(schema), (value) => ({ value }))
}

/** A schema whose JSON Schema is compact already. */
function standardSchema(
	jsonSchema: JsonSchemaObject,
	validate: (value: unknown) => ValidationResult
): ToolInputSchema {
	const built: ToolInputSchema = {
		'~standard': {
			version: 1,
			vendor: 'better-mastra',
			validate: validate as Validate,
			jsonSchema: { input: () => jsonSchema, output: () => jsonSchema }
		}
	}
	COMPACTED_SCHEMAS.set(built, built)
	return built
}

/** `schema` with its JSON Schema passed through `transform`, once per target and options, and validated by `validate`, default its own. */
function mapJsonSchema(
	schema: ToolInputSchema,
	transform: (jsonSchema: JsonSchemaObject) => JsonSchemaObject,
	validate?: Validate
): ToolInputSchema {
	const own = schema['~standard']
	const cache = new Map<string, JsonSchemaObject>()
	const read = (
		io: 'input' | 'output',
		options: Parameters<typeof own.jsonSchema.input>[0]
	) => {
		const key = `${io}\0${options.target}\0${options.libraryOptions ? JSON.stringify(options.libraryOptions) : ''}`
		let entry = cache.get(key)
		if (!entry) {
			entry = transform(own.jsonSchema[io](options))
			cache.set(key, entry)
		}
		return entry
	}

	return {
		'~standard': {
			version: 1,
			vendor: own.vendor,
			validate: validate ?? ((value) => own.validate(value)),
			jsonSchema: {
				input: (options) => read('input', options),
				output: (options) => read('output', options)
			}
		}
	}
}

/** A list longer than a write may hold, so every change fits one Undo request. */
function findOverlongLists(
	value: unknown,
	maxArrayItems: number | undefined,
	path: readonly PropertyKey[]
): readonly ValidationIssue[] {
	if (maxArrayItems === undefined) return []

	if (Array.isArray(value)) {
		const own: readonly ValidationIssue[] =
			value.length > maxArrayItems
				? [{ message: `At most ${maxArrayItems} items in one change.`, path }]
				: []

		return [
			...own,
			...value.flatMap((item, index) =>
				findOverlongLists(item, maxArrayItems, [...path, index])
			)
		]
	}

	if (isRecord(value)) {
		return Object.entries(value).flatMap(([key, item]) =>
			findOverlongLists(item, maxArrayItems, [...path, key])
		)
	}

	return []
}

function isHiddenInputIssue(
	issue: ValidationIssue,
	hiddenInputs: readonly string[]
): boolean {
	const first = issue.path?.[0]
	const key = typeof first === 'object' ? first.key : first

	return typeof key === 'string' && hiddenInputs.includes(key)
}

function withoutKeys(value: unknown, keys: readonly string[]): unknown {
	return isRecord(value) ? omit(value, keys) : value
}

function refusesOffsets(def: z.core.$ZodStringDef): boolean {
	return (def.checks ?? []).some((check) => {
		const checkDef = check._zod.def as {
			readonly format?: string
			readonly offset?: boolean
		}

		return checkDef.format === 'datetime' && !checkDef.offset
	})
}

function toUtcDatetime(value: string): string {
	const date = new Date(value)
	const isNonUtcDatetime =
		NON_UTC_DATETIME.test(value) && !Number.isNaN(date.getTime())

	return isNonUtcDatetime ? date.toISOString() : value
}
