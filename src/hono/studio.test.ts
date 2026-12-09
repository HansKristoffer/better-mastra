import { describe, expect, test } from 'bun:test'
import { Mastra } from '@mastra/core/mastra'
import { RequestContext } from '@mastra/core/request-context'
import { Hono } from 'hono'

import { type MountStudioOptions, mountStudio } from './studio.js'

async function studioApp(
	overrides: Partial<Pick<MountStudioOptions, 'remoteAddress' | 'path'>> = {}
) {
	const app = new Hono()
	const mounted = await mountStudio(app, {
		mastra: new Mastra({}),
		enabled: true,
		prepareRequestContext: async () => new RequestContext(),
		...overrides
	})
	expect(mounted).toBe(true)
	return app
}

const requestWith = (headers: Record<string, string> = {}) =>
	new Request('http://localhost/ai/api/agents', { headers })

const envWithRequestIp = (address: string | null) => ({
	address,
	requestIP(this: { address: string | null }, _req: Request) {
		return this.address === null ? null : { address: this.address }
	}
})

const envWithServerRequestIp = (address: string | null) => ({
	server: {
		address,
		requestIP(this: { address: string | null }, _req: Request) {
			return this.address === null ? null : { address: this.address }
		}
	}
})

describe('mountStudio loopback guard', () => {
	test('should allow loopback peer addresses from c.env.requestIP and preserve this binding', async () => {
		const app = await studioApp()

		for (const ip of [
			'127.0.0.1',
			'127.0.1.5',
			'::1',
			'0:0:0:0:0:0:0:1',
			'::ffff:127.0.0.1',
			'::FFFF:127.0.0.1'
		]) {
			const res = await app.fetch(requestWith(), envWithRequestIp(ip))
			expect(res.status).toBe(200)
		}
	})

	test('should allow loopback peer addresses from c.env.server.requestIP and preserve this binding', async () => {
		const app = await studioApp()

		for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
			const res = await app.fetch(requestWith(), envWithServerRequestIp(ip))
			expect(res.status).toBe(200)
		}
	})

	test('should reject missing, null, malformed or non-loopback peer addresses with 403', async () => {
		const app = await studioApp()

		expect((await app.fetch(requestWith())).status).toBe(403)
		expect((await app.fetch(requestWith(), {})).status).toBe(403)
		expect(
			(await app.fetch(requestWith(), envWithRequestIp(null))).status
		).toBe(403)
		expect(
			(await app.fetch(requestWith(), envWithServerRequestIp(null))).status
		).toBe(403)

		for (const ip of [
			'',
			'203.0.113.1',
			'10.0.0.1',
			'192.168.1.1',
			'::2',
			'::ffff:10.0.0.1',
			'127.0.0.256',
			'0177.0.0.1',
			'[127.0.0.1]'
		]) {
			const res = await app.fetch(requestWith(), envWithRequestIp(ip))
			expect(res.status).toBe(403)
			expect(await res.json()).toEqual({
				error: 'Studio answers only requests from this machine.'
			})
		}
	})

	test('should enforce loopback on x-forwarded-for across all hops and fail closed on empty/malformed values', async () => {
		const app = await studioApp()
		const env = envWithServerRequestIp('127.0.0.1')

		for (const allowed of [
			'127.0.0.1',
			'127.0.0.1, ::1',
			'127.0.0.1:54321, [::1]:4711',
			'[::FFFF:127.0.0.1]:8080, 0:0:0:0:0:0:0:1',
			'127.255.255.254'
		]) {
			const res = await app.fetch(
				requestWith({ 'x-forwarded-for': allowed }),
				env
			)
			expect(res.status).toBe(200)
		}

		for (const rejected of [
			'',
			'   ',
			'127.0.0.1,',
			',127.0.0.1',
			'203.0.113.1',
			'203.0.113.1, 127.0.0.1',
			'127.0.0.1, 203.0.113.1',
			'127.0.0.1:0',
			'127.0.0.1:65536',
			'127.0.0.1:abc',
			'[::1]:99999',
			'[127.0.0.1]',
			'127.0.0.256',
			'::ffff:127.0.0.1:8080'
		]) {
			const res = await app.fetch(
				requestWith({ 'x-forwarded-for': rejected }),
				env
			)
			expect(res.status).toBe(403)
		}
	})

	test('should enforce single loopback address on x-real-ip and cf-connecting-ip', async () => {
		const app = await studioApp()
		const env = envWithRequestIp('127.0.0.1')

		for (const header of ['x-real-ip', 'cf-connecting-ip'] as const) {
			for (const allowed of [
				'127.0.0.1',
				'127.0.0.1:54321',
				'::1',
				'[::1]',
				'[::1]:4711',
				'::FFFF:127.0.0.1',
				'[::ffff:127.0.0.1]:8080'
			]) {
				const res = await app.fetch(requestWith({ [header]: allowed }), env)
				expect(res.status).toBe(200)
			}

			for (const rejected of [
				'',
				'203.0.113.1',
				'127.0.0.1, 127.0.0.1',
				'127.0.0.1, ::1',
				'unknown'
			]) {
				const res = await app.fetch(requestWith({ [header]: rejected }), env)
				expect(res.status).toBe(403)
			}
		}
	})

	test('should parse RFC 7239 Forwarded header strictly with quote awareness and require loopback for= on every element', async () => {
		const app = await studioApp()
		const env = envWithRequestIp('127.0.0.1')

		for (const allowed of [
			'for=127.0.0.1',
			'FOR=127.0.0.1;proto=http',
			'for="127.0.0.1:4711"',
			'for="[::1]"',
			'for="[::1]:4711"',
			'for="[::FFFF:127.0.0.1]:8080"',
			'for=127.0.0.1;proto=https, for="[::1]";by=127.0.0.1',
			'host="example.com:3000";for="127.0.0.1"'
		]) {
			const res = await app.fetch(requestWith({ forwarded: allowed }), env)
			expect(res.status).toBe(200)
		}

		for (const rejected of [
			'',
			'proto=https',
			'for=unknown',
			'for=_obfuscated',
			'for=203.0.113.1',
			'for="[2001:db8::1]"',
			'for=127.0.0.1, for=203.0.113.1',
			'for=127.0.0.1; for=203.0.113.1',
			'for=127.0.0.1, proto=https',
			'for="127.0.0.1',
			'host="a;for=127.0.0.1"',
			'for="127.0.0.1", host="a;for=127.0.0.1"',
			'for="127.0.0.1"junk',
			'for=127.0.0.1,',
			'for="[::1]:0"',
			'for="::1:4711"',
			'for=127.0.0.1; malformed'
		]) {
			const res = await app.fetch(requestWith({ forwarded: rejected }), env)
			expect(res.status).toBe(403)
		}
	})

	test('should still reject non-loopback proxy headers when a custom remoteAddress is supplied', async () => {
		const app = await studioApp({ remoteAddress: () => '127.0.0.1' })

		expect((await app.fetch(requestWith())).status).toBe(200)
		expect(
			(
				await app.fetch(
					requestWith({ 'x-forwarded-for': '203.0.113.1, 127.0.0.1' })
				)
			).status
		).toBe(403)
		expect(
			(await app.fetch(requestWith({ 'x-real-ip': '203.0.113.1' }))).status
		).toBe(403)
		expect(
			(await app.fetch(requestWith({ 'cf-connecting-ip': '203.0.113.1' })))
				.status
		).toBe(403)
		expect(
			(await app.fetch(requestWith({ forwarded: 'for=203.0.113.1' }))).status
		).toBe(403)
	})
})
