import { describe, expect, test } from 'bun:test'
import { RequestContext } from '@mastra/core/request-context'
import { createTool } from '@mastra/core/tools'
import { z } from 'zod'

import { CHANGE_UNREAD_SENTENCE, tallyUndo, undoTarget } from './changes.js'
import { buildClientActionTools, clientActionToolSet } from './clientActions.js'
import {
	deferredTool,
	deferredToolSearch,
	rankToolsByName
} from './deferredTools.js'
import {
	type DefinedTool,
	defineTool,
	TOOL_ERROR_SENTENCE,
	ToolRefusal,
	toToolName,
	toToolSet
} from './defineTool.js'
import { markDryRun } from './dryRun.js'
import { buildToolManifest, renderToolManifestSource } from './manifest.js'
import { toJsonProjection } from './projection.js'
import { toolInputSchema } from './toolInputSchema.js'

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
			meta: { permission: 'manage' },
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
		expect(definition.meta).toEqual({ permission: 'manage' })
		expect(buildToolManifest([definition]).budget_rename).not.toHaveProperty(
			'meta'
		)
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

	test('should report an overlong list once when the schema caps it too', () => {
		// Given a write capped both by its schema and by its definition
		const defined = defineTool({
			tool: {
				id: 'budget_setMany',
				description: 'Sets budgets.',
				inputSchema: toolInputSchema(z.object({ ids: z.array(z.string()) }), {
					maxArrayItems: 2
				}),
				execute: async () => ({ ok: true })
			},
			tier: 'approval',
			maxArrayItems: 2
		})

		// When the model sends three
		const result = defined.tool.inputSchema?.['~standard'].validate({
			ids: ['a', 'b', 'c']
		}) as { issues?: readonly unknown[] }

		// Then the cap is reported once
		expect(result.issues).toEqual([
			{ message: 'At most 2 items in one change.', path: ['ids'] }
		])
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
				invalidates: ['budget'],
				manifest: {
					confirmFields: [{ path: 'amount', format: { kind: 'amount' } }]
				}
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
				invalidates: ['budget'],
				confirmFields: [{ path: 'amount', format: { kind: 'amount' } }]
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
	test("should name the kinds in the app's words and write what Biome writes", () => {
		// Given tools the app calls procedures and screen actions
		const definitions = [
			defineTool({
				tool: {
					id: 'budget_set',
					description: 'Sets a budget.',
					inputSchema: z.object({ amount: z.number() }),
					execute: async () => ({ ok: true })
				},
				tier: 'approval',
				card: 'changePlan',
				invalidates: ['budget', 'goals', 'transactions', 'accounts'],
				manifest: {
					confirmFields: [{ path: 'amount', format: { kind: 'amountKr' } }],
					note: 'It\'s the user\'s "own" budget'
				}
			}),
			defineTool({
				tool: {
					id: 'open-screen',
					description: 'Opens a screen.',
					inputSchema: z.object({ to: z.string() })
				},
				tier: 'read'
			})
		]
		const manifest = buildToolManifest(definitions, {
			kind: (definition) =>
				definition.kind === 'client' ? 'screenAction' : 'procedure'
		})

		// When its module is written with the app's type
		const source = renderToolManifestSource(manifest, {
			exportName: 'assistantToolManifest',
			type: { name: 'AssistantToolManifest', from: './toolManifest' }
		})

		// Then the kinds are the app's, and Biome leaves the module as it is
		expect(manifest['budget_set']?.kind).toBe('procedure')
		expect(manifest['open-screen']?.kind).toBe('screenAction')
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

describe('a write tool with a change', () => {
	/** A budget whose amount a tool sets, with the record Undo needs. */
	function budgetTool(budget: { amount: number }, guard?: () => string) {
		const writes: number[] = []
		const unread: unknown[] = []
		const defined = defineTool({
			tool: {
				id: 'budget_set',
				description: 'Sets the budget.',
				inputSchema: z.object({ amount: z.number() }),
				execute: async ({ amount }: { amount: number }) => {
					writes.push(amount)
					budget.amount = amount

					return { saved: true }
				}
			},
			tier: 'approval',
			change: {
				confirmFields: [{ path: 'amount', format: { kind: 'amount' } }],
				...(guard && { guard }),
				readBefore: async () => ({ amount: budget.amount }),
				toResult: ({ input, before, output }) => {
					if (input.amount === 13) throw new Error('The read back failed.')

					return {
						...output,
						undo: { previous: before.amount, next: input.amount }
					}
				},
				onUnread: (error) => unread.push(error)
			}
		})

		return { defined, writes, unread }
	}
	const call = (tool: DefinedTool['tool'], amount: number) =>
		tool.execute!({ amount }, { requestContext: new RequestContext() })

	test('should return the result with its undo record, read before the write', async () => {
		const budget = { amount: 100 }
		const { defined } = budgetTool(budget)

		expect(await call(defined.tool, 250)).toEqual({
			saved: true,
			undo: { previous: 100, next: 250 }
		})
		expect(defined.manifest).toEqual({
			confirmFields: [{ path: 'amount', format: { kind: 'amount' } }]
		})
	})

	test("should not write when the guard refuses, and give the model the guard's sentence", async () => {
		const { defined, writes } = budgetTool(
			{ amount: 100 },
			() => 'The month is closed.'
		)

		await expect(call(defined.tool, 250)).rejects.toThrow(
			'The month is closed.'
		)
		expect(writes).toEqual([])
	})

	test('should never say nothing changed once the write happened', async () => {
		const budget = { amount: 100 }
		const { defined, unread } = budgetTool(budget)

		await expect(call(defined.tool, 13)).rejects.toThrow(CHANGE_UNREAD_SENTENCE)
		expect(budget.amount).toBe(13)
		expect(unread).toHaveLength(1)
	})
})

describe('undoTarget', () => {
	const undo = (current: number | undefined, write = async () => {}) =>
		undoTarget({ read: async () => current, previous: 100, next: 250, write })

	test('should write the previous value back only while the target holds the value the change wrote', async () => {
		const written: number[] = []
		const outcomes = [
			await undo(250, async () => void written.push(100)),
			// Undo ran before
			await undo(100, async () => void written.push(100)),
			// The user changed it since
			await undo(400, async () => void written.push(100)),
			await undo(undefined, async () => void written.push(100)),
			await undo(250, async () => {
				throw new Error('Refused.')
			})
		]

		expect(outcomes).toEqual([
			'undone',
			'alreadyUndone',
			'changedSince',
			'changedSince',
			'failed'
		])
		expect(written).toEqual([100])
		expect(tallyUndo(outcomes)).toEqual({
			undone: 1,
			alreadyUndone: 1,
			changedSince: 2,
			failed: 1
		})
	})

	test('should compare values whatever order their keys come back in', async () => {
		expect(
			await undoTarget({
				read: async () => ({ b: 2, a: 1 }),
				previous: { a: 0, b: 0 },
				next: { a: 1, b: 2 },
				write: async () => {}
			})
		).toBe('undone')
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
		expect(JSON.stringify(properties(compact)).length).toBeLessThan(
			JSON.stringify(
				properties(toolInputSchema(input, { stringChecks: 'full' }))
			).length / 3
		)
		expect(
			properties(toolInputSchema(input, { stringChecks: 'full' })).id
		).toMatchObject({ format: 'uuid', pattern: expect.any(String) })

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
