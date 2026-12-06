import { describe, expect, test } from 'bun:test'
import { RequestContext } from '@mastra/core/request-context'
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'

import { buildClientActionTools, clientActionToolSet } from './clientActions.js'
import {
	deferredTool,
	deferredToolSearch,
	rankToolsByName
} from './deferredTools.js'
import {
	defineTool,
	TOOL_ERROR_SENTENCE,
	ToolRefusal,
	toToolName,
	toToolSet
} from './defineTool.js'
import { markDryRun } from './dryRun.js'
import { buildToolManifest, renderToolManifestSource } from './manifest.js'
import { toJsonProjection } from './projection.js'
import { compactTool, toolInputSchema } from './toolInputSchema.js'

function contextFor(values: Record<string, unknown>): RequestContext {
	return new RequestContext(Object.entries(values))
}

async function run(
	tool: ReturnType<typeof defineTool>['tool'],
	input: unknown,
	requestContext: RequestContext
) {
	return tool.execute?.(input as never, { requestContext } as never)
}

describe('defineTool', () => {
	test("with maskErrors should let a refusal's message through and hide any other error", async () => {
		// Given a tool that refuses bad input and fails on anything else
		const logged: unknown[] = []
		const definition = defineTool({
			tool: {
				id: 'budget_rename',
				description: 'Renames the budget.',
				inputSchema: z.object({ budgetId: z.string() }),
				execute: async ({ budgetId }: { budgetId: string }) => {
					if (budgetId === 'missing')
						throw new ToolRefusal('No budget has that id.')
					throw new Error('relation "budgets" does not exist')
				}
			},
			tier: 'read',
			maskErrors: { onError: (error) => logged.push(error) }
		})

		// When the model calls it both ways, then the model reads the refusal
		// and the fixed sentence, and the log the real error
		await expect(
			run(definition.tool, { budgetId: 'missing' }, contextFor({}))
		).rejects.toThrow('No budget has that id.')
		await expect(
			run(definition.tool, { budgetId: 'b-1' }, contextFor({}))
		).rejects.toThrow(TOOL_ERROR_SENTENCE)
		expect(String(logged[0])).toContain('relation "budgets" does not exist')
	})

	test('should hide inputs from the model and fill them from the request context', async () => {
		// Given a tool whose workspace comes from the turn
		let received: unknown
		const defined = defineTool({
			tool: {
				id: 'budget_get',
				description: 'Gets the budget.',
				inputSchema: z.object({ workspaceId: z.string(), month: z.string() }),
				execute: async (input: unknown) => {
					received = input
					return { ok: true }
				}
			},
			tier: 'read',
			card: 'budgetSummary',
			hiddenInputs: { workspaceId: (rc) => rc.get('workspaceId' as never) }
		})
		const jsonSchema = defined.tool.inputSchema?.['~standard'].jsonSchema.input(
			{
				target: 'draft-07'
			} as never
		)

		// When the model calls it, even naming another workspace
		await run(
			defined.tool,
			{ month: '2026-10', workspaceId: 'other' },
			contextFor({ workspaceId: 'w-1' })
		)

		// Then the model never saw the input, and the turn's value wins
		expect(
			Object.keys((jsonSchema as { properties: object }).properties)
		).toEqual(['month'])
		expect(received).toEqual({ month: '2026-10', workspaceId: 'w-1' })
		const validated = await defined.tool.inputSchema?.['~standard'].validate({
			month: '2026-10'
		})
		expect(validated?.issues).toBeUndefined()
	})

	test('should validate the input of a tool without hidden inputs once', async () => {
		// Given a tool whose schema counts how often it runs
		let validations = 0
		const defined = defineTool({
			tool: {
				id: 'budget_find',
				description: 'Finds a budget.',
				inputSchema: z.object({
					month: z.string().refine(() => {
						validations += 1
						return true
					})
				}),
				execute: async (input: unknown) => input
			},
			tier: 'read'
		})

		// When the model calls it
		const result = await run(defined.tool, { month: '2026-10' }, contextFor({}))

		// Then the input was validated by the tool the turn runs, and only there
		expect(result).toEqual({ month: '2026-10' })
		expect(validations).toBe(1)
	})

	test('should wrap a tool made elsewhere, such as orpc-fn createMastraTool', async () => {
		const made = createTool({
			id: 'deals_list',
			description: 'Lists deals.',
			inputSchema: z.object({ stage: z.string() }),
			execute: async ({ stage }) => ({ stage })
		})

		const defined = defineTool({
			tool: made,
			tier: 'approval',
			toModelOutput: (output: { stage: string }) => `Stage ${output.stage}`
		})

		expect(defined.name).toBe('deals_list')
		expect(defined.tool.requireApproval).toBe(true)
		expect(defined.kind).toBe('server')
		expect(await run(defined.tool, { stage: 'won' }, contextFor({}))).toEqual({
			stage: 'won'
		})
		expect(defined.tool.toModelOutput?.({ stage: 'won' })).toEqual({
			type: 'text',
			value: 'Stage won'
		})
	})

	test('should answer with a marker instead of writing in a dry run, but still read', async () => {
		let writes = 0
		const write = defineTool({
			tool: {
				id: 'budget_delete',
				description: 'Deletes.',
				inputSchema: z.object({}),
				execute: async () => ++writes
			},
			tier: 'approval'
		})
		const read = defineTool({
			tool: {
				id: 'budget_get',
				description: 'Reads.',
				inputSchema: z.object({}),
				execute: async () => 'read'
			},
			tier: 'read'
		})
		const requestContext = new RequestContext()
		markDryRun(requestContext)

		expect(await run(write.tool, {}, requestContext)).toMatchObject({
			dryRun: true,
			tool: 'budget_delete'
		})
		expect(await run(read.tool, {}, requestContext)).toBe('read')
		expect(writes).toBe(0)
	})

	test('should make a tool without execute a client tool, and list it in the manifest', () => {
		const definitions = [
			defineTool({
				tool: {
					id: 'openScreen',
					description: 'Opens a screen.',
					inputSchema: z.object({ screen: z.string() })
				},
				tier: 'read',
				card: 'silent'
			}),
			defineTool({
				tool: {
					id: 'budget_set',
					description: 'Sets.',
					inputSchema: z.object({}),
					execute: async () => 1
				},
				tier: 'approval',
				card: 'change',
				invalidates: ['budget']
			})
		]

		const manifest = buildToolManifest(definitions)

		expect(manifest).toEqual({
			openScreen: {
				kind: 'client',
				tier: 'read',
				card: 'silent',
				invalidates: []
			},
			budget_set: {
				kind: 'server',
				tier: 'approval',
				card: 'change',
				invalidates: ['budget']
			}
		})
		expect(toToolSet(definitions).toolTiers).toEqual({
			openScreen: 'read',
			budget_set: 'approval'
		})
		expect(renderToolManifestSource(manifest)).toContain(
			'export const toolManifest = {'
		)
	})
})

describe('renderToolManifestSource', () => {
	test("should write an app's own manifest as Biome writes it", () => {
		// Given a manifest the app built itself, with its own kinds and extras
		const manifest = {
			budget_set: {
				kind: 'procedure',
				tier: 'approval',
				card: 'changePlan',
				invalidates: ['budget', 'goals', 'transactions', 'accounts'],
				confirmFields: [{ path: 'amount', format: { kind: 'amountKr' } }],
				note: 'It\'s the user\'s "own" budget'
			},
			'open-screen': {
				kind: 'screenAction',
				tier: 'read',
				card: 'generic',
				invalidates: []
			}
		}

		// When its module is written with the app's type
		const source = renderToolManifestSource(manifest, {
			exportName: 'assistantToolManifest',
			type: { name: 'AssistantToolManifest', from: './toolManifest' }
		})

		// Then Biome leaves the module as it is
		expect(source).toContain(
			'export const assistantToolManifest: AssistantToolManifest = {'
		)
		const formatted = Bun.spawnSync(
			['node_modules/.bin/biome', 'format', '--stdin-file-path=manifest.ts'],
			{ stdin: new TextEncoder().encode(source) }
		)
		expect(formatted.stdout.toString()).toBe(source)
	})
})

describe('toolInputSchema', () => {
	test('should offer dates as strings and cap the lists of a write', () => {
		const schema = toolInputSchema(
			z.object({ on: z.date(), ids: z.array(z.string()) }),
			{ maxArrayItems: 2 }
		)
		const json = schema['~standard'].jsonSchema.input({
			target: 'draft-07'
		} as never) as {
			properties: Record<string, Record<string, unknown>>
		}

		expect(json.properties.on).toMatchObject({
			type: 'string',
			format: 'date-time'
		})
		expect(json.properties.ids?.maxItems).toBe(2)
		expect(
			schema['~standard'].validate({ on: '2026-10-20T10:00:00Z', ids: ['a'] })
		).toEqual({
			value: { on: new Date('2026-10-20T10:00:00Z'), ids: ['a'] }
		})
		expect(
			schema['~standard'].validate({
				on: '2026-10-20T10:00:00Z',
				ids: ['a', 'b', 'c']
			})
		).toMatchObject({
			issues: [{ message: 'At most 2 items in one change.' }]
		})
	})

	test('should leave out the regular expression and the name of a string format, and still validate with them', () => {
		const input = z.object({
			id: z.uuid().describe('The budget'),
			from: z.string().datetime(),
			day: z.iso.date(),
			email: z.email(),
			month: z.string().regex(/^\d{4}-\d{2}$/),
			kind: z.enum(['fixed', 'variable']),
			amount: z.number().min(0).max(100)
		})
		const properties = (schema: ReturnType<typeof toolInputSchema>) =>
			(
				schema['~standard'].jsonSchema.input({
					target: 'draft-07'
				} as never) as {
					properties: Record<string, Record<string, unknown>>
				}
			).properties
		const compact = toolInputSchema(input)

		// A standard format loses its regular expression; only a date or time keeps its name
		expect(properties(compact)).toEqual({
			id: { type: 'string', description: 'The budget' },
			from: { type: 'string', format: 'date-time' },
			day: { type: 'string', format: 'date' },
			email: { type: 'string' },
			// A pattern the schema's author wrote says what the string holds
			month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' },
			kind: { type: 'string', enum: ['fixed', 'variable'] },
			amount: { type: 'number', minimum: 0, maximum: 100 }
		})

		// The server still checks the format
		expect(
			compact['~standard'].validate({
				id: 'not-a-uuid',
				from: '2026-10-20T10:00:00Z',
				day: '2026-10-20',
				email: 'a@b.dk',
				month: '2026-10',
				kind: 'fixed',
				amount: 1
			})
		).toMatchObject({ issues: [{ path: ['id'] }] })
	})
})

describe('toJsonProjection', () => {
	test('should keep plain JSON and drop the omitted keys at any depth', () => {
		expect(
			toJsonProjection(
				{
					at: new Date('2026-10-20T00:00:00Z'),
					account: { iban: 'DK00', name: 'Løn' }
				},
				{ omit: ['iban'] }
			)
		).toEqual({ at: '2026-10-20T00:00:00.000Z', account: { name: 'Løn' } })
		expect(toJsonProjection(undefined)).toBeNull()
	})
})

describe('deferred tools', () => {
	const entries = [
		{
			name: 'workItem_getAll',
			tool: createTool({
				id: 'workItem_getAll',
				description: 'Lists tasks.',
				inputSchema: z.object({})
			})
		},
		{
			name: 'deal_move',
			tool: createTool({
				id: 'deal_move',
				description: 'Moves a deal to another work stage.',
				inputSchema: z.object({})
			})
		}
	]

	test('should rank a name match above a description match', () => {
		expect(rankToolsByName()('get all work items', entries)).toEqual([
			'workItem_getAll',
			'deal_move'
		])
		expect(rankToolsByName(1)('move deal', entries)).toEqual(['deal_move'])
	})

	test('should mark a tool for deferred loading once, and answer a search with tool references', async () => {
		const [first] = entries
		const deferred = deferredTool(first!.tool)
		const search = deferredToolSearch('test-catalog', entries)

		expect(deferred.providerOptions?.anthropic).toEqual({ deferLoading: true })
		expect(deferredTool(first!.tool)).toBe(deferred)
		expect(deferredToolSearch('test-catalog', [])).toBe(search)
		const output = await search.execute?.(
			{ query: 'move deal' } as never,
			{} as never
		)
		expect(search.toModelOutput?.(output)).toEqual({
			type: 'content',
			value: [
				{
					type: 'custom',
					providerOptions: {
						anthropic: { type: 'tool-reference', toolName: 'deal_move' }
					}
				}
			]
		})
		expect(search.toModelOutput?.({ found: [] })).toMatchObject({
			type: 'text'
		})
	})
})

test('toToolName replaces every dot, in the type too', () => {
	const name: 'budget_month_get' = toToolName('budget.month.get')
	const plain: string = toToolName('budget.get' as string)

	expect(name).toBe('budget_month_get')
	expect(plain).toBe('budget_get')
})

describe('clientActionToolSet', () => {
	test('should tier each page action and leave out one named like a server tool', () => {
		const action = (name: string, requiresApproval?: boolean) => ({
			name,
			description: `Do ${name}`,
			jsonSchema: {},
			...(requiresApproval !== undefined && { requiresApproval })
		})
		const { tools } = toToolSet([
			defineTool({
				tool: {
					id: toToolName('tasks.create'),
					description: 'Create',
					execute: async () => ({})
				},
				tier: 'write'
			})
		])

		const set = clientActionToolSet(
			[
				action('navigateToPage'),
				action('saveForm', true),
				action('tasks_create')
			],
			{ serverTools: tools }
		)

		expect(Object.keys(set.clientTools)).toEqual(['navigateToPage', 'saveForm'])
		expect(set.toolTiers).toEqual({
			navigateToPage: 'page',
			saveForm: 'approval'
		})
		expect(set.approvalTools).toEqual(['saveForm'])
		expect(set.names).toEqual(['navigateToPage', 'saveForm'])
	})

	test('should derive one tier and approval from the last of two actions with one name', () => {
		const set = clientActionToolSet([
			{ name: 'saveForm', description: 'Save', jsonSchema: {} },
			{
				name: 'saveForm',
				description: 'Save',
				jsonSchema: {},
				requiresApproval: true
			}
		])

		expect(set.clientTools.saveForm?.requireApproval).toBe(true)
		expect(set.toolTiers).toEqual({ saveForm: 'approval' })
		expect(set.approvalTools).toEqual(['saveForm'])
		expect(set.names).toEqual(['saveForm'])
	})
})

describe('buildClientActionTools', () => {
	test('should keep ids, schemas and approval', () => {
		const tools = buildClientActionTools([
			{
				name: 'saveWorkflow',
				description: 'Save the workflow',
				jsonSchema: {
					type: 'object',
					properties: { force: { type: 'boolean' } }
				},
				requiresApproval: true
			}
		])

		expect(tools.saveWorkflow?.id).toBe('saveWorkflow')
		expect(tools.saveWorkflow?.requireApproval).toBe(true)
		expect(tools.saveWorkflow?.execute).toBeUndefined()
	})
})

describe('compactTool on external tools', () => {
	test('strips verbose Zod string regexes while keeping runtime validation intact', async () => {
		const raw = createTool({
			id: 'customer_get',
			description: 'Gets a customer.',
			inputSchema: z.object({
				id: z.string().uuid(),
				email: z.string().email(),
				createdAt: z.string().datetime()
			}),
			execute: async (input) => input
		})

		const compacted = compactTool(raw)
		expect(compactTool(raw)).toBe(compacted) // WeakMap-memoized

		const standard = (
			compacted.inputSchema as unknown as {
				'~standard': {
					jsonSchema: {
						input: (o: { target: string }) => Record<string, unknown>
					}
					validate: (
						v: unknown
					) => { issues?: unknown[] } | Promise<{ issues?: unknown[] }>
				}
			}
		)['~standard']
		const json = standard.jsonSchema.input({ target: 'draft-2020-12' })
		const serialized = JSON.stringify(json)
		expect(serialized).not.toContain('pattern')
		expect(serialized).toContain('date-time')

		// Runtime validation still rejects invalid values
		const invalid = await standard.validate({
			id: 'not-a-uuid',
			email: 'bad',
			createdAt: 'nope'
		})
		expect(invalid.issues?.length).toBeGreaterThan(0)
	})
})

describe('memoizePerTurn', () => {
	test('defineTool memoizes reads per turn until a write runs', async () => {
		let readCalls = 0
		const readTool = defineTool({
			tier: 'read',
			memoizePerTurn: true,
			tool: {
				id: 'items_list',
				description: 'Lists items.',
				inputSchema: z.object({ filter: z.string() }),
				execute: async ({ filter }: { filter: string }) => {
					readCalls += 1
					return { filter, payload: 'x'.repeat(120) }
				}
			}
		})
		const writeTool = defineTool({
			tier: 'write',
			tool: {
				id: 'items_update',
				description: 'Updates items.',
				inputSchema: z.object({}),
				execute: async () => ({ updated: true })
			}
		})

		const ctx = new RequestContext()
		const first = await readTool.tool.execute?.({ filter: 'open' }, {
			requestContext: ctx
		} as never)
		const second = await readTool.tool.execute?.({ filter: 'open' }, {
			requestContext: ctx
		} as never)
		expect(readCalls).toBe(1)
		expect(second).toEqual(first)

		// A write in the same turn invalidates the per-turn read cache
		await writeTool.tool.execute?.({}, { requestContext: ctx } as never)
		await readTool.tool.execute?.({ filter: 'open' }, {
			requestContext: ctx
		} as never)
		expect(readCalls).toBe(2)
	})
})
