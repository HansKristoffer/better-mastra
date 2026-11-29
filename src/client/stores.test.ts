import { describe, expect, test } from 'bun:test'
import { z } from 'zod'

import { defineClientAction } from './actions'
import { createCardRegistry, foldToolParts } from './cards'
import { type ToolPart, toolPartStatus } from './messages'
import { createOptimisticRatings } from './ratings'
import { createScreenContextStack } from './screen-context'

const part = (toolName: string, state: string, output?: unknown): ToolPart =>
	({
		type: 'dynamic-tool',
		toolName,
		toolCallId: `${toolName}-call`,
		state,
		input: {},
		output
	}) as ToolPart

describe('createCardRegistry', () => {
	const registry = createCardRegistry({
		schemas: { goals: z.object({ goals: z.array(z.string()) }) },
		toolCard: (toolName) =>
			(
				({ listGoals: 'goals', memory: 'silent', search: 'generic' }) as Record<
					string,
					'goals' | 'silent' | 'generic'
				>
			)[toolName],
		select: (output) => (output as { projection?: unknown }).projection,
		steps: { goals: false }
	})

	test('draws the typed card when the output fits, the generic row when it does not', () => {
		expect(
			registry.resolve(
				part('listGoals', 'output-available', {
					projection: { goals: ['Bil'] }
				})
			)
		).toMatchObject({
			kind: 'goals',
			state: 'done',
			data: { goals: ['Bil'] }
		})
		expect(
			registry.resolve(
				part('listGoals', 'output-available', { projection: { goals: 1 } })
			)
		).toMatchObject({
			kind: 'generic',
			toolName: 'listGoals'
		})
		expect(
			registry.resolve(part('listGoals', 'input-available'))
		).toMatchObject({ kind: 'goals', state: 'running' })
		expect(
			registry.resolve(part('unknownTool', 'output-available', {}))
		).toMatchObject({ kind: 'generic' })
		expect(
			registry.resolve(part('memory', 'output-available', {}))
		).toMatchObject({ kind: 'silent' })
	})

	test('folds runs of steps into one group and leaves silent tools out', () => {
		const folded = registry.fold([
			part('search', 'output-available', {}),
			part('memory', 'output-available', {}),
			part('unknownTool', 'output-available', {}),
			part('listGoals', 'output-available', { projection: { goals: [] } }),
			part('search', 'input-available')
		])

		expect(
			folded.map((item) =>
				item.kind === 'steps' ? `steps:${item.cards.length}` : item.card.kind
			)
		).toEqual(['steps:2', 'goals', 'steps:1'])
	})

	test('says which runs of steps are working and how many steps failed', () => {
		const parts = [
			part('search', 'output-error'),
			part('listGoals', 'output-available', { projection: { goals: [] } }),
			part('search', 'output-available', {}),
			part('unknownTool', 'input-available')
		]
		const summary = (options: Parameters<typeof registry.fold>[1]) =>
			registry
				.fold(parts, options)
				.flatMap((item) =>
					item.kind === 'steps' ? [[item.working, item.failed]] : []
				)

		// While the turn runs, the last run has a step running.
		expect(summary({ busy: true })).toEqual([
			[false, 1],
			[true, 0]
		])
		// Once it has ended, the step that never ran failed.
		expect(summary({ busy: false })).toEqual([
			[false, 1],
			[false, 1]
		])
		// Waiting for the user, it runs when they answer.
		expect(summary({ busy: false, waiting: true })).toEqual([
			[false, 1],
			[false, 0]
		])
		// Without the turn, nothing works and a call without a result is running.
		expect(summary(undefined)).toEqual([
			[false, 1],
			[false, 0]
		])
	})

	test('counts a step the session marked the way toolPartStatus reads it', () => {
		const step = part('search', 'approval-requested')
		const changeMarks = new Map([[step.toolCallId, 'expired' as const]])

		expect(toolPartStatus(step, { busy: false, changeMarks })).toBe('failed')
		expect(registry.fold([step], { busy: false, changeMarks })).toMatchObject([
			{ kind: 'steps', failed: 1 }
		])
	})

	test('reads an older answer by its own calls, not the turn', () => {
		const cutOff = part('search', 'input-available')
		const older = { busy: true, messageId: 'a1', latestAssistantId: 'a2' }

		expect(registry.fold([cutOff], { ...older, last: true })).toMatchObject([
			{ kind: 'steps', working: false, failed: 1 }
		])
		expect(
			registry.fold([cutOff], { ...older, messageId: 'a2', last: true })
		).toMatchObject([{ kind: 'steps', working: true, failed: 0 }])
	})

	test('keeps the run that ends the message working between two steps', () => {
		const done = [part('search', 'output-available', {})]

		expect(registry.fold(done, { busy: true })).toMatchObject([
			{ kind: 'steps', working: false }
		])
		expect(registry.fold(done, { busy: true, last: true })).toMatchObject([
			{ kind: 'steps', working: true }
		])
		expect(registry.fold(done, { busy: false, last: true })).toMatchObject([
			{ kind: 'steps', working: false }
		])
	})
})

describe('foldToolParts', () => {
	const call = (id: string, state: string): ToolPart =>
		({ ...part('search', state), toolCallId: id }) as ToolPart
	const failed = call('s1', 'output-error')
	const expired = call('s2', 'approval-requested')
	const goals = {
		...call('c1', 'output-available'),
		toolName: 'listGoals'
	} as ToolPart
	const running = call('s3', 'input-available')
	const parts = [failed, expired, goals, running]
	const isStep = (entry: ToolPart) =>
		entry.type === 'dynamic-tool' && entry.toolName === 'search'

	test('folds runs of steps by the isStep it gets, as the registry does', () => {
		const changeMarks = new Map([['s2', 'expired' as const]])

		expect(
			foldToolParts(parts, { isStep, busy: true, changeMarks, last: true })
		).toEqual([
			{
				kind: 'steps',
				key: 's1',
				parts: [failed, expired],
				working: false,
				failed: 2
			},
			{ kind: 'part', key: 'c1', part: goals },
			{
				kind: 'steps',
				key: 's3',
				parts: [running],
				working: true,
				failed: 0
			}
		])
		expect(foldToolParts(parts, { isStep, busy: false })).toMatchObject([
			{ kind: 'steps', working: false, failed: 1 },
			{ kind: 'part' },
			{ kind: 'steps', working: false, failed: 1 }
		])
		expect(
			foldToolParts(parts, {
				isStep,
				busy: true,
				messageId: 'a1',
				latestAssistantId: 'a2',
				last: true
			})
		).toMatchObject([
			{ kind: 'steps', working: false, failed: 1 },
			{ kind: 'part' },
			{ kind: 'steps', working: false, failed: 1 }
		])
	})
})

describe('createScreenContextStack', () => {
	test('reads the screen focused last, pins it, and lets a chat tab be about no screen', () => {
		const stack = createScreenContextStack<string>()
		const action = defineClientAction({
			name: 'save',
			description: 'Save',
			inputSchema: z.object({}),
			handler: async () => undefined
		})
		let budget = 'Budget: 100'

		stack.focus('home', { read: () => 'Home' })
		stack.focus('budget', { read: () => budget, actions: [action] })
		stack.focus('home', { read: () => 'Home' })

		expect(stack.read()).toBe('Home')

		stack.leave('home')

		expect(stack.read()).toBe('Budget: 100')
		expect(stack.actions()).toEqual([action])

		stack.pinTop()
		budget = 'Budget: 200'
		stack.leave('budget')

		expect(stack.read()).toBe('Budget: 100')

		stack.unpin()
		stack.focusNone('chat-tab')

		expect(stack.read()).toBeUndefined()
		expect(stack.actions()).toEqual([])
	})
})

describe('createOptimisticRatings', () => {
	test('shows a rating at once and rolls it back when the server does not take it', async () => {
		type Rating = { messageId: string; rating: 'up' | 'down' }
		const stored: Rating[] = [{ messageId: 'a1', rating: 'up' }]
		let take = true
		const ratings = createOptimisticRatings<Rating>(async () => take)

		ratings.rate({ messageId: 'a1', rating: 'down' })

		expect(ratings.get(stored).get('a1')?.rating).toBe('down')

		take = false
		ratings.rate({ messageId: 'a2', rating: 'up' })
		await Promise.resolve()
		await Promise.resolve()

		expect(ratings.get(stored).get('a1')?.rating).toBe('down')
		expect(ratings.get(stored).has('a2')).toBe(false)
		expect(ratings.get(stored)).toBe(ratings.get(stored))
	})
})
