import { describe, expect, test } from 'bun:test'

import { createToolRefresh } from './cards.js'

describe('createToolRefresh', () => {
	test('should refresh what the tool invalidates, and nothing for a read', () => {
		const manifest = {
			deal_move: { invalidates: ['deals', 'pipeline'] },
			deal_get: { invalidates: [] }
		} as const
		const refreshed: string[] = []
		const onToolResult = createToolRefresh(manifest, {
			deals: () => refreshed.push('deals'),
			pipeline: () => refreshed.push('pipeline')
		})

		onToolResult({ toolName: 'deal_get' })
		onToolResult({ toolName: 'deal_move' })
		onToolResult({ toolName: 'unknown' })

		expect(refreshed).toEqual(['deals', 'pipeline'])
	})
})
