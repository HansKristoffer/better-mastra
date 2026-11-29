import { describe, expect, test } from 'bun:test'

import { describeToolInput, humanizeToolName } from './tool-labels'

describe('describeToolInput', () => {
	test('gives every field, unclipped, with limit and maxLength Infinity', () => {
		const input = Object.fromEntries(
			Array.from({ length: 10 }, (_, index) => [
				`field${index}`,
				'x'.repeat(200)
			])
		)
		const lines = describeToolInput(input, {
			limit: Number.POSITIVE_INFINITY,
			maxLength: Number.POSITIVE_INFINITY
		})

		expect(lines).toHaveLength(10)
		expect(lines.every((line) => line.value.length === 200)).toBe(true)
	})

	test('gives one line per field with a value, in order', () => {
		expect(
			describeToolInput({
				title: '  Ny aftale ',
				amount: 1200,
				urgent: false,
				note: '',
				owner: null,
				missing: undefined,
				tags: ['a', 'b'],
				none: [],
				empty: {},
				filter: { status: 'open' },
				rows: [{ id: 1 }]
			})
		).toEqual([
			{ key: 'title', value: 'Ny aftale' },
			{ key: 'amount', value: '1200' },
			{ key: 'urgent', value: 'false' },
			{ key: 'tags', value: 'a, b' },
			{ key: 'filter', value: '{"status":"open"}' },
			{ key: 'rows', value: '[{"id":1}]' }
		])
	})

	test('clips long values, leaves fields out and stops at the limit', () => {
		const lines = describeToolInput(
			{ request_id: 'r1', a: 'x'.repeat(100), b: 1, c: 2 },
			{ omit: ['request_id'], limit: 2, maxLength: 10 }
		)

		expect(lines).toEqual([
			{ key: 'a', value: `${'x'.repeat(9)}…` },
			{ key: 'b', value: '1' }
		])
		expect(describeToolInput({ a: 'x'.repeat(100) })[0]?.value).toHaveLength(80)
	})

	test('gives no lines for input that is not an object', () => {
		expect(describeToolInput(undefined)).toEqual([])
		expect(describeToolInput('text')).toEqual([])
		expect(describeToolInput([1, 2])).toEqual([])
	})
})

describe('humanizeToolName', () => {
	test('reads camelCase and snake_case names as labels', () => {
		expect(humanizeToolName('create_document')).toBe('Create document')
		expect(humanizeToolName('vault_access_grant')).toBe('Vault access grant')
		expect(humanizeToolName('navigateToPage')).toBe('Navigate to page')
		expect(humanizeToolName('get-page2Title')).toBe('Get page2 title')
		expect(humanizeToolName('__')).toBe('__')
	})

	test('splits a namespace off when asked, keeping it after a bare verb', () => {
		const options = {
			namespaceSeparator: '_',
			withoutNamespace: new Set(['search_tools'])
		}

		expect(humanizeToolName('deal_getKanbanStats', options)).toBe(
			'Get kanban stats'
		)
		expect(humanizeToolName('knowledgeReadiness_get', options)).toBe(
			'Get knowledge readiness'
		)
		expect(humanizeToolName('applyEntityFilters', options)).toBe(
			'Apply entity filters'
		)
		expect(humanizeToolName('search_tools', options)).toBe('Search tools')
	})
})
