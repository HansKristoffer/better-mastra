import { describe, expect, test } from 'bun:test'
import { RequestContext } from '@mastra/core/request-context'
import type { CallToolResult, Tool } from '@modelcontextprotocol/client'

import { defineRequestContextHolder } from '../../turn/index.js'
import type { McpRelay } from '../index'
import { type RelayToolsOptions, relayTools } from './index'

type Reporter = { userId: string }

const reporter = defineRequestContextHolder<Reporter>('reporter')

const FILE: Tool = {
	name: 'feedreply_file_feedback',
	description: 'File what the reporter told you.',
	inputSchema: { type: 'object', properties: { title: { type: 'string' } } }
}
const LIST: Tool = {
	name: 'feedreply_list_feedback',
	inputSchema: { type: 'object', properties: {} },
	annotations: { readOnlyHint: true }
}

/** A relay as `relayTools` sees one: the list it hands out, and each call it was asked to make. */
function fakeRelay(answer: (name: string) => CallToolResult) {
	const state = { tools: [FILE, LIST] }
	const calls: { name: string; args: unknown; caller: Reporter }[] = []
	const relay: McpRelay<Reporter> = {
		tools: async () => state.tools,
		instructions: async () => '',
		warm: () => {},
		callTool: async (name, args, caller) => {
			calls.push({ name, args, caller })
			return answer(name)
		}
	}
	return { relay, state, calls }
}

const options: RelayToolsOptions<Reporter> = {
	caller: (requestContext) => reporter.get(requestContext)
}

function runAs(userId: string) {
	const requestContext = new RequestContext()
	reporter.set(requestContext, { userId })
	return { requestContext }
}

const text = (value: string): CallToolResult => ({
	content: [{ type: 'text', text: value }]
})

describe('relayTools', () => {
	test("offers the relay's tools, a write unless the remote marks it read-only", async () => {
		const { relay } = fakeRelay(() => text('ok'))

		const tools = await relayTools(relay, options)

		expect(tools.map(({ name, tier }) => ({ name, tier }))).toEqual([
			{ name: 'feedreply_file_feedback', tier: 'write' },
			{ name: 'feedreply_list_feedback', tier: 'read' }
		])
		expect(tools[0]?.tool.description).toBe('File what the reporter told you.')
		expect(tools[1]?.tool.description).toBe('feedreply_list_feedback')
	})

	test('`tier` and `invalidates` decide per tool', async () => {
		const { relay } = fakeRelay(() => text('ok'))

		const tools = await relayTools(relay, {
			...options,
			tier: (tool) =>
				tool.name.endsWith('file_feedback') ? 'approval' : 'read',
			invalidates: (tool) =>
				tool.annotations?.readOnlyHint ? [] : ['feedback']
		})

		expect(
			tools.map(({ tier, invalidates }) => ({ tier, invalidates }))
		).toEqual([
			{ tier: 'approval', invalidates: ['feedback'] },
			{ tier: 'read', invalidates: [] }
		])
	})

	test("a call goes to the remote as the run's caller and returns the result's text", async () => {
		const { relay, calls } = fakeRelay(() => text('Filed #12.'))
		const [file] = await relayTools(relay, options)

		const output = await file?.tool.execute?.(
			{ title: 'Export fails' },
			runAs('ada') as never
		)

		expect(output).toBe('Filed #12.')
		expect(calls).toEqual([
			{
				name: 'feedreply_file_feedback',
				args: { title: 'Export fails' },
				caller: { userId: 'ada' }
			}
		])
	})

	test('an error result is a refusal the model reads, even with maskErrors', async () => {
		const { relay } = fakeRelay(() => ({
			...text('No item has that id.'),
			isError: true
		}))
		const [file] = await relayTools(relay, { ...options, maskErrors: true })

		const call = file?.tool.execute?.({ title: 'x' }, runAs('ada') as never)

		await expect(call).rejects.toThrow('No item has that id.')
		await expect(call).rejects.toHaveProperty('name', 'ToolRefusal')
	})

	test("`remoteErrors: 'error'` lets maskErrors hide an error result's text", async () => {
		const { relay } = fakeRelay(() => ({
			...text('relation "items" does not exist'),
			isError: true
		}))
		const masked: unknown[] = []
		const [file] = await relayTools(relay, {
			...options,
			remoteErrors: 'error',
			maskErrors: {
				sentence: 'That did not work.',
				onError: (error) => masked.push(error)
			}
		})

		const call = file?.tool.execute?.({ title: 'x' }, runAs('ada') as never)

		await expect(call).rejects.toThrow('That did not work.')
		expect(masked).toEqual([new Error('relation "items" does not exist')])
	})

	test('`toResult` turns a result that worked into the output, knowing the tool and caller', async () => {
		const { relay } = fakeRelay(() => ({
			content: [{ type: 'text', text: 'Filed #12.' }],
			structuredContent: { created: true }
		}))
		const [file] = await relayTools(relay, {
			...options,
			toResult: (result, { tool, caller }) => ({
				tool: tool.name,
				for: caller.userId,
				structured: result.structuredContent
			})
		})

		const output = await file?.tool.execute?.(
			{ title: 'x' },
			runAs('ada') as never
		)

		expect(output).toEqual({
			tool: 'feedreply_file_feedback',
			for: 'ada',
			structured: { created: true }
		})
	})

	test('builds the tools once per list the relay hands out and per options', async () => {
		const { relay, state } = fakeRelay(() => text('ok'))

		const first = await relayTools(relay, options)
		const again = await relayTools(relay, options)
		const otherOptions = await relayTools(relay, { ...options })
		state.tools = [FILE]
		const rediscovered = await relayTools(relay, options)

		expect(again).toBe(first)
		expect(otherOptions).not.toBe(first)
		expect(rediscovered).not.toBe(first)
		expect(rediscovered.map((tool) => tool.name)).toEqual([
			'feedreply_file_feedback'
		])
	})

	test('builds tools of their own for two relays that hand out one list', async () => {
		const shared = [FILE]
		const first = fakeRelay(() => text('first'))
		const second = fakeRelay(() => text('second'))
		first.state.tools = shared
		second.state.tools = shared

		const [fromFirst] = await relayTools(first.relay, options)
		const [fromSecond] = await relayTools(second.relay, options)
		const output = await fromSecond?.tool.execute?.(
			{ title: 'x' },
			runAs('ada') as never
		)

		expect(fromSecond).not.toBe(fromFirst)
		expect(output).toBe('second')
		expect(first.calls).toEqual([])
	})
})
