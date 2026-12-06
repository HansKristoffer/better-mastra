import { describe, expect, test } from 'bun:test'
import type { UIMessage } from 'ai'

import {
	findStrandedToolCalls,
	isShowingProgress,
	isToolResultPart,
	mergeThreadMessages,
	readReplySuggestions,
	readStopReason,
	selectRequestMessages,
	toMessageBlocks,
	toolPartStatus
} from './messages'
import { isUserFacingPart } from '../protocol/index.js'
import { streamingTurn } from './clientFixtures.test'
import type { ToolPart } from './parts'
import {
	expiredChanges,
	isApprovalStepAnswered,
	type PendingApproval,
	type PendingChange,
	pendingApproval,
	readWaitingChanges,
	rebuildPendingApprovals
} from './pending'
import { readTurnView } from './view'

const user = (id: string, text = id): UIMessage => ({
	id,
	role: 'user',
	parts: [{ type: 'text', text }]
})

const assistant = (id: string, parts: UIMessage['parts']): UIMessage => ({
	id,
	role: 'assistant',
	parts
})

const tool = (
	toolCallId: string,
	state:
		| 'input-available'
		| 'output-available'
		| 'output-error'
		| 'approval-requested'
		| 'approval-responded',
	toolName = 'openScreen'
): UIMessage['parts'][number] =>
	({
		type: 'dynamic-tool',
		toolName,
		toolCallId,
		state,
		input: {},
		...(state === 'output-available' ? { output: {} } : {}),
		...(state === 'output-error' ? { errorText: 'x' } : {}),
		...(state.startsWith('approval')
			? { approval: { id: `run-1::${toolCallId}`, approved: true } }
			: {})
	}) as UIMessage['parts'][number]

const suspended = (
	toolCallId: string,
	extra: Record<string, unknown> = {}
): UIMessage['parts'][number] =>
	({
		type: 'data-tool-call-suspended',
		id: toolCallId,
		data: {
			runId: 'run-2',
			toolCallId,
			toolName: 'proposeChangePlan',
			suspendPayload: { n: 1 },
			...extra
		}
	}) as UIMessage['parts'][number]

const isClientResult = (part: { toolCallId: string }) =>
	part.toolCallId.startsWith('client')

describe('selectRequestMessages', () => {
	const earlier = [
		user('u0'),
		assistant('a0', [{ type: 'text', text: 'Svar' }])
	]

	test('sends only the new user message for a new user turn', () => {
		expect(selectRequestMessages([...earlier, user('u1')])).toEqual([
			user('u1')
		])
	})

	test('sends the current user turn when the answer carries the client results', () => {
		const answer = assistant('a1', [tool('client-1', 'output-available')])

		expect(
			selectRequestMessages([...earlier, user('u1'), answer], {
				isClientResult
			})
		).toEqual([user('u1'), answer])
		expect(selectRequestMessages([...earlier, user('u1'), answer])).toEqual([
			user('u1')
		])
	})

	test('sends the current user turn with approval answers', () => {
		const answer = assistant('a1', [tool('call-1', 'approval-responded')])

		expect(selectRequestMessages([user('u1'), answer])).toEqual([
			user('u1'),
			answer
		])
	})

	test('sends the waiting answer alone to resume its suspended run', () => {
		const answer = assistant('a1', [
			tool('call-2', 'input-available'),
			suspended('call-2')
		])

		expect(selectRequestMessages([...earlier, user('u1'), answer])).toEqual([
			answer
		])
	})
})

describe('isApprovalStepAnswered', () => {
	const step = (...parts: UIMessage['parts']) => [
		user('u1'),
		assistant('a1', [{ type: 'step-start' }, ...parts])
	]
	const declined = {
		...tool('c1', 'approval-responded'),
		approval: { id: 'run-1::c1', approved: false }
	} as UIMessage['parts'][number]

	test('sends an answer with a call queued behind it, approval or read', () => {
		expect(
			isApprovalStepAnswered(
				step(tool('c1', 'approval-responded'), tool('c2', 'input-available'))
			)
		).toBe(true)
		expect(
			isApprovalStepAnswered(
				step(tool('r1', 'output-available'), tool('c1', 'approval-responded'))
			)
		).toBe(true)
		expect(
			isApprovalStepAnswered(step(declined, tool('c2', 'input-available')))
		).toBe(true)
	})

	test('waits while an approval of the step still asks', () => {
		expect(
			isApprovalStepAnswered(
				step(tool('c1', 'approval-responded'), tool('c2', 'approval-requested'))
			)
		).toBe(false)
	})

	test('counts only the last step of the newest answer', () => {
		expect(
			isApprovalStepAnswered(
				step(
					tool('c1', 'approval-responded'),
					{ type: 'step-start' },
					tool('r1', 'input-available')
				)
			)
		).toBe(false)
		expect(
			isApprovalStepAnswered([
				assistant('a1', [tool('c1', 'approval-responded')]),
				user('u2')
			])
		).toBe(false)
	})
})

describe('mergeThreadMessages', () => {
	test('shows a message in both once, as the live copy, after the stored ones', () => {
		const live = [user('u2'), assistant('a2', [{ type: 'text', text: 'Ny' }])]

		expect(
			mergeThreadMessages([user('u1'), user('u2', 'gammel')], live)
		).toEqual([user('u1'), ...live])
	})

	test('joins an answer resumed after a client result into one answer', () => {
		const first = assistant('a1', [tool('client-1', 'output-available')])
		const second = assistant('a2', [{ type: 'text', text: 'Der er du.' }])

		expect(mergeThreadMessages([user('u1'), first, second], [])).toEqual([
			user('u1'),
			{ ...first, parts: [...first.parts, ...second.parts] }
		])
	})

	test('joins only after the parts isResumePoint names', () => {
		const screen = assistant('a1', [tool('screen-1', 'output-available')])
		const resumed = assistant('a2', [{ type: 'text', text: 'Der er du.' }])
		const lookup = assistant('a3', [tool('server-1', 'output-available')])
		const heartbeat = assistant('a4', [{ type: 'text', text: 'Hej igen.' }])
		const isScreenAction = (part: UIMessage['parts'][number]) =>
			isToolResultPart(part) &&
			'toolCallId' in part &&
			part.toolCallId.startsWith('screen-')

		expect(
			mergeThreadMessages(
				[user('u1'), screen],
				[resumed, user('u2'), lookup, heartbeat],
				{ isResumePoint: isScreenAction }
			)
		).toEqual([
			user('u1'),
			{ ...screen, parts: [...screen.parts, ...resumed.parts] },
			user('u2'),
			lookup,
			heartbeat
		])
	})
})

describe('findStrandedToolCalls', () => {
	test('finds server calls left without a result, not client, suspended or provider calls', () => {
		const message = assistant('a1', [
			tool('server-1', 'input-available', 'listGoals'),
			tool('client-1', 'input-available', 'openScreen'),
			tool('server-2', 'input-available', 'proposeChangePlan'),
			suspended('server-2'),
			{
				...tool('server-3', 'input-available', 'webSearch'),
				providerExecuted: true
			} as UIMessage['parts'][number],
			tool('server-4', 'output-available', 'listGoals')
		])

		expect(
			findStrandedToolCalls(message, (name) => name === 'openScreen')
		).toEqual([{ toolCallId: 'server-1', toolName: 'listGoals' }])
	})
})

describe('isShowingProgress', () => {
	test('is true for answer text and a running tool, false after a finished tool or a new step', () => {
		expect(
			isShowingProgress([assistant('a', [{ type: 'text', text: 'Hej' }])])
		).toBe(true)
		expect(
			isShowingProgress([assistant('a', [tool('c', 'input-available')])])
		).toBe(true)
		expect(
			isShowingProgress([assistant('a', [tool('c', 'output-available')])])
		).toBe(false)
		expect(
			isShowingProgress([
				assistant('a', [{ type: 'text', text: 'Hej' }, { type: 'step-start' }])
			])
		).toBe(false)
		expect(isShowingProgress([user('u')])).toBe(false)
	})
})

describe('toMessageBlocks', () => {
	test('draws texts and runs of tool parts, skipping blank text and memory parts', () => {
		const message = assistant('a', [
			{ type: 'text', text: 'Først' },
			tool('c1', 'output-available'),
			{ type: 'data-om-observation', data: {} } as UIMessage['parts'][number],
			tool('c2', 'output-available'),
			{ type: 'text', text: '  ' },
			{ type: 'text', text: 'Sidst', state: 'streaming' }
		])

		expect(
			toMessageBlocks(message).map((block) =>
				block.kind === 'text' ? block.text : block.parts.length
			)
		).toEqual(['Først', 2, 'Sidst'])
		expect(isUserFacingPart({ type: 'data-om-status' })).toBe(false)
	})
})

describe('readReplySuggestions', () => {
	test('keeps at most three distinct, short, non-blank replies', () => {
		expect(
			readReplySuggestions({
				suggestions: [
					' Ja ',
					'ja',
					'',
					'x'.repeat(81),
					'Nej',
					'Måske',
					'Fire',
					4
				]
			})
		).toEqual(['Ja', 'Nej', 'Måske'])
		expect(readReplySuggestions({ other: true })).toBeUndefined()
	})
})

describe('readStopReason', () => {
	test('reads why the server stopped an answer early, and nothing for one that ended on its own', () => {
		const stopped: UIMessage = {
			id: 'a1',
			role: 'assistant',
			parts: [
				{ type: 'text', text: 'Jeg kigger…' },
				{
					type: 'data-tripwire',
					data: { reason: 'tool_call_budget' }
				} as UIMessage['parts'][number]
			]
		}

		expect(readStopReason(stopped)).toBe('tool_call_budget')
		expect(
			readStopReason({ ...stopped, parts: stopped.parts.slice(0, 1) })
		).toBeUndefined()
		expect(readStopReason({ ...stopped, role: 'user' })).toBeUndefined()
	})
})

describe('toolPartStatus', () => {
	const of = (
		state: Parameters<typeof tool>[1] | 'input-streaming' | 'output-denied'
	) => ({ ...(tool('c', 'input-available') as ToolPart), state }) as ToolPart

	test('reads a finished call the same whether the turn runs or not', () => {
		for (const busy of [true, false]) {
			expect(toolPartStatus(of('output-available'), { busy })).toBe('done')
			expect(toolPartStatus(of('output-error'), { busy })).toBe('failed')
			expect(toolPartStatus(of('output-denied'), { busy })).toBe('declined')
			expect(toolPartStatus(of('approval-requested'), { busy })).toBe('waiting')
		}
	})

	test('reads a call without a result as failed once the turn has ended: it never ran', () => {
		for (const state of [
			'input-streaming',
			'input-available',
			'approval-responded'
		] as const) {
			expect(toolPartStatus(of(state), { busy: true })).toBe('running')
			expect(toolPartStatus(of(state), { busy: false })).toBe('failed')
			expect(toolPartStatus(of(state), { busy: false, waiting: true })).toBe(
				'waiting'
			)
		}
	})

	test('reads a marked change by its mark, not as waiting: it will never run', () => {
		const expired = new Map([['c', 'expired' as const]])
		const movedOn = new Map([['c', 'movedOn' as const]])

		for (const state of ['approval-requested', 'input-available'] as const) {
			expect(
				toolPartStatus(of(state), { busy: false, changeMarks: expired })
			).toBe('failed')
			expect(
				toolPartStatus(of(state), {
					busy: false,
					waiting: true,
					changeMarks: movedOn
				})
			).toBe('declined')
		}
		expect(
			toolPartStatus(of('output-available'), {
				busy: false,
				changeMarks: expired
			})
		).toBe('done')
		expect(
			toolPartStatus(of('approval-requested'), {
				busy: false,
				changeMarks: new Map([['other', 'expired' as const]])
			})
		).toBe('waiting')
	})

	test('reads a call cut off in an older answer as failed while a new answer streams', () => {
		const cutOff = tool('old', 'input-available') as ToolPart
		const view = readTurnView(
			{
				turn: streamingTurn
			},
			{
				messages: [
					user('u1'),
					assistant('a1', [cutOff]),
					user('u2'),
					assistant('a2', [tool('new', 'input-available')])
				],
				error: undefined
			}
		)

		expect(toolPartStatus(cutOff, view)).toBe('running')
		expect(toolPartStatus(cutOff, { ...view, messageId: 'a1' })).toBe('failed')
		expect(
			toolPartStatus(cutOff, { ...view, waiting: true, messageId: 'a1' })
		).toBe('failed')
		expect(
			toolPartStatus(of('input-available'), { ...view, messageId: 'a2' })
		).toBe('running')
		// Without the newest answer's id, the turn speaks for every message.
		expect(toolPartStatus(cutOff, { busy: true, messageId: 'a1' })).toBe(
			'running'
		)
	})
})

describe('pending changes', () => {
	const approval: PendingChange = {
		kind: 'approval',
		runId: 'run-1',
		toolCallId: 'call-1',
		toolName: 'updateGoal',
		approvalId: 'run-1::call-1'
	}
	const run: PendingChange = {
		kind: 'suspended',
		runId: 'run-2',
		toolCallId: 'call-2',
		toolName: 'proposeChangePlan',
		payload: { n: 1 }
	}

	test('reads the approvals and suspended runs a message leaves waiting', () => {
		const message = assistant('a', [
			tool('call-1', 'approval-requested', 'updateGoal'),
			tool('call-2', 'input-available', 'proposeChangePlan'),
			suspended('call-2'),
			suspended('call-3', { resumed: true })
		])

		expect(readWaitingChanges(message)).toEqual([
			{ ...approval, input: {} },
			run
		])
	})

	test("puts a stored thread's pending changes back as the live stream showed them", () => {
		const stored = [
			user('u1'),
			assistant('a1', [
				tool('call-1', 'input-available', 'updateGoal'),
				tool('call-2', 'input-available', 'proposeChangePlan'),
				suspended('call-2'),
				tool('call-9', 'input-available', 'updateGoal')
			])
		]
		const rebuilt = rebuildPendingApprovals(stored, [approval, run])

		expect(readWaitingChanges(rebuilt[1] as UIMessage)).toEqual([
			{ ...approval, input: {} },
			run
		])
		expect(expiredChanges(stored, [approval, run])).toEqual(
			new Map([['call-9', 'expired']])
		)
	})

	test("gives a stored approval without its input the server's", () => {
		const { input: _input, ...withoutInput } = tool(
			'call-1',
			'input-available',
			'updateGoal'
		) as ToolPart
		const rebuilt = rebuildPendingApprovals(
			[assistant('a1', [withoutInput as UIMessage['parts'][number]])],
			[{ ...approval, input: { goal: 'Bil' } }]
		)

		expect(readWaitingChanges(rebuilt[0] as UIMessage)).toEqual([
			{ ...approval, input: { goal: 'Bil' } }
		])
	})

	test('picks the approval a waiting turn waits for, with the input of its tool part', () => {
		const messages = [
			assistant('a1', [
				{
					...(tool('call-1', 'approval-requested', 'updateGoal') as ToolPart),
					input: { goal: 'Bil' }
				} as UIMessage['parts'][number]
			])
		]
		const turn = { kind: 'waiting', changes: [run, approval] }

		expect(pendingApproval(turn, messages)).toEqual({
			...approval,
			input: { goal: 'Bil' }
		})
		expect(pendingApproval(turn)).toBe(approval as PendingApproval)
		expect(pendingApproval({ kind: 'waiting', changes: [run] })).toBeNull()
		expect(pendingApproval({ kind: 'idle' })).toBeNull()
	})
})

describe('toMessageBlocks options', () => {
	test('toMessageBlocks optionally includes reasoning, files, and merges text', () => {
		const msg = {
			id: 'm1',
			role: 'assistant' as const,
			parts: [
				{
					type: 'reasoning' as const,
					text: 'Thinking...',
					state: 'done' as const
				},
				{ type: 'text' as const, text: 'Hello ' },
				{ type: 'text' as const, text: 'world' },
				{
					type: 'file' as const,
					url: 'https://example.com/a.pdf',
					mediaType: 'application/pdf'
				}
			]
		}
		const blocks = toMessageBlocks(msg, {
			includeReasoning: true,
			includeFiles: true,
			mergeText: true
		})
		expect(blocks.map((b) => b.kind)).toEqual(['reasoning', 'text', 'file'])
		expect(blocks[1]).toMatchObject({ kind: 'text', text: 'Hello world' })
	})
})
