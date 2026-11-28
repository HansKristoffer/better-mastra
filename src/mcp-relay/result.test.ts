import { describe, expect, test } from 'bun:test'
import type { CallToolResult } from '@modelcontextprotocol/client'

import { mcpResultText } from './index'

describe('mcpResultText', () => {
	test('joins text, embedded text and links, and puts a placeholder for what the model cannot read', () => {
		const text = mcpResultText({
			content: [
				{ type: 'text', text: 'Filed #12.' },
				{
					type: 'resource',
					resource: { uri: 'feedreply://12', text: 'Export fails' }
				},
				{
					type: 'resource',
					resource: { uri: 'feedreply://12/log', blob: 'AAAA' }
				},
				{
					type: 'resource_link',
					uri: 'https://feedreply.dev/12',
					name: 'item',
					title: 'Item 12'
				},
				{ type: 'image', data: 'AAAA', mimeType: 'image/png' }
			]
		})

		expect(text).toBe(
			[
				'Filed #12.',
				'Export fails',
				'[resource feedreply://12/log]',
				'[link https://feedreply.dev/12: Item 12]',
				'[image omitted]'
			].join('\n')
		)
	})

	test('`link` writes the line for a resource link', () => {
		const text = mcpResultText(
			{
				content: [
					{ type: 'resource_link', uri: 'hugsi://files/1', name: 'chart' }
				]
			},
			{ link: (uri) => `Shown to the person: ${uri}` }
		)

		expect(text).toBe('Shown to the person: hugsi://files/1')
	})

	test('a result with no content gives its structured content as JSON', () => {
		expect(
			mcpResultText({ content: [], structuredContent: { created: true } })
		).toBe('{"created":true}')
	})

	test('`maxChars` cuts the text and says how much was left out', () => {
		const text = mcpResultText(
			{ content: [{ type: 'text', text: 'abcdefghij' }] },
			{ maxChars: 4 }
		)

		expect(text).toBe('abcd\n[Truncated 6 characters.]')
	})

	test('an error result is text too: what it means is the caller’s to decide', () => {
		expect(
			mcpResultText({
				content: [{ type: 'text', text: 'No such item.' }],
				isError: true
			})
		).toBe('No such item.')
	})

	test("reads a 2024 remote's toolResult when there is no content", () => {
		const legacy = (toolResult: unknown) =>
			mcpResultText({ toolResult } as unknown as CallToolResult)

		expect(legacy('Filed #12.')).toBe('Filed #12.')
		expect(legacy({ id: 12 })).toBe('{"id":12}')
	})
})
