import { suite, test } from 'node:test'
import assert from 'node:assert'
import Fastify from 'fastify'
import { _normalizeSimpleObject, _isEmptyBody, _isJsonContentType, buildVaryKey, initVariantsTracker } from '../../src/modules/variantTracker.js'

suite('VariantTracker Module', () => {

    suite('_normalizeSimpleObject', () => {

        test('should normalize object with sorted keys', (t) => {
            const input = {
                z: 'last',
                a: 'first',
                m: 'middle'
            }

            const result = _normalizeSimpleObject(input)

            const keys = Object.keys(result)
            assert.deepStrictEqual(keys, ['a', 'm', 'z'])
            assert.strictEqual(result.a, 'first')
            assert.strictEqual(result.m, 'middle')
            assert.strictEqual(result.z, 'last')
        })

        test('should normalize nested objects with sorted keys', (t) => {
            const input = {
                user: {
                    name: 'John',
                    age: 30,
                    email: 'john@example.com'
                },
                settings: {
                    theme: 'dark',
                    language: 'en'
                }
            }

            const result = _normalizeSimpleObject(input)

            assert.deepStrictEqual(Object.keys(result), ['settings', 'user'])
            assert.deepStrictEqual(Object.keys(result.user), ['age', 'email', 'name'])
            assert.deepStrictEqual(Object.keys(result.settings), ['language', 'theme'])
        })

        test('should normalize arrays preserving order', (t) => {
            const input = {
                items: [
                    { z: 3, a: 1 },
                    { b: 2, a: 1 }
                ]
            }

            const result = _normalizeSimpleObject(input)

            assert.strictEqual(result.items.length, 2)
            assert.deepStrictEqual(Object.keys(result.items[0]), ['a', 'z'])
            assert.deepStrictEqual(Object.keys(result.items[1]), ['a', 'b'])
        })

        test('should handle primitive values', (t) => {
            assert.strictEqual(_normalizeSimpleObject('string'), 'string')
            assert.strictEqual(_normalizeSimpleObject(123), 123)
            assert.strictEqual(_normalizeSimpleObject(true), true)
            assert.strictEqual(_normalizeSimpleObject(null), null)
        })

        test('should handle empty objects', (t) => {
            const result = _normalizeSimpleObject({})
            assert.deepStrictEqual(result, {})
        })

        test('should handle empty arrays', (t) => {
            const result = _normalizeSimpleObject([])
            assert.deepStrictEqual(result, [])
        })

        test('should handle deeply nested structures', (t) => {
            const input = {
                level1: {
                    z: 'z',
                    a: {
                        nested: {
                            z: 'deep',
                            a: 'value'
                        }
                    }
                }
            }

            const result = _normalizeSimpleObject(input)

            assert.deepStrictEqual(Object.keys(result.level1), ['a', 'z'])
            assert.deepStrictEqual(Object.keys(result.level1.a.nested), ['a', 'z'])
        })
    })

    suite('_isJsonContentType', () => {

        test('should accept application/json and the +json suffixes', () => {
            for (const type of [
                'application/json',
                'application/json; charset=utf-8',
                'Application/JSON',
                'application/problem+json',
                'application/vnd.api+json; charset=utf-8',
                'application/ld+json'
            ]) assert.strictEqual(_isJsonContentType(type), true, type)
        })

        test('should reject the rest', () => {
            for (const type of [
                undefined, null, '',
                'text/plain',
                'text/json',
                'application/xml',
                'application/jsonp',
                'application/x-json-stream',
                'application/json-patch+xml',
                'application/+json'
            ]) assert.strictEqual(_isJsonContentType(type), false, String(type))
        })
    })

    suite('empty body', () => {

        test('should detect an empty body', () => {
            for (const body of [undefined, null, '']) assert.strictEqual(_isEmptyBody(body), true)
            for (const body of ['a', ' ', '{}', Buffer.from('a')]) assert.strictEqual(_isEmptyBody(body), false)
        })
    })

    suite('buildVaryKey', () => {

        const opts = { id: 'shop' }

        test('should return the cache key when it exists', () => {
            const request = { cacheKey: 'shop:GET:a:b', method: 'GET', path: '/x' }
            assert.strictEqual(buildVaryKey(opts, request), 'shop:GET:a:b')
        })

        test('should build the key from origin id, method and path when there is no cache key', () => {
            const request = { cacheKey: null, method: 'GET', path: '/users/42' }
            assert.strictEqual(buildVaryKey(opts, request), 'shop:GET:users:42')
        })

        test('should sort the query parameters', () => {
            const a = { cacheKey: null, method: 'GET', path: '/users?b=2&a=1&c=3' }
            const b = { cacheKey: null, method: 'GET', path: '/users?c=3&a=1&b=2' }
            assert.strictEqual(buildVaryKey(opts, a), 'shop:GET:users?a=1&b=2&c=3')
            assert.strictEqual(buildVaryKey(opts, a), buildVaryKey(opts, b))
        })

        test('should keep the order of repeated parameters', () => {
            const request = { cacheKey: undefined, method: 'GET', path: '/q?t=2&t=1&a=0' }
            assert.strictEqual(buildVaryKey(opts, request), 'shop:GET:q?a=0&t=2&t=1')
        })

        test('should not append an empty query string', () => {
            const request = { cacheKey: null, method: 'GET', path: '/users?' }
            assert.strictEqual(buildVaryKey(opts, request), 'shop:GET:users')
        })

        test('should separate methods and origins', () => {
            const get = { cacheKey: null, method: 'GET', path: '/r' }
            const head = { cacheKey: null, method: 'HEAD', path: '/r' }
            assert.notStrictEqual(buildVaryKey(opts, get), buildVaryKey(opts, head))
            assert.notStrictEqual(buildVaryKey(opts, get), buildVaryKey({ id: 'other' }, get))
        })

    })

    suite('hooks', () => {

        async function build(opts, redis, cacheKey = null) {
            const server = Fastify()
            server.decorate('redis', redis)
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            server.addHook('onRequest', (request, reply, done) => {
                request.path = request.raw.url
                request.cacheKey = cacheKey
                done()
            })
            initVariantsTracker(server, opts)
            server.get('/*', async (request, reply) => reply.send({ b: 1, a: 2 }))
            return server
        }

        // onResponse runs after the response has been written.
        async function waitFor(calls, count = 1) {
            for (let i = 0; i < 50 && calls.length < count; i++) {
                await new Promise(resolve => setTimeout(resolve, 5))
            }
        }

        const opts = { id: 'shop', variantsTracker: { urlPatterns: ['^/tracked'] } }

        test('should count the variant under the cache key without touching the ETag', async () => {
            const calls = []
            const server = await build(opts, { zIncrBy: async (...args) => { calls.push(args) } }, 'shop:GET:tracked')
            const response = await server.inject('/tracked')
            await waitFor(calls)
            assert.strictEqual(response.headers.etag, undefined)
            assert.strictEqual(calls.length, 1)
            assert.strictEqual(calls[0][0], 'vary:shop:GET:tracked')
            assert.strictEqual(calls[0][1], 1)
            assert.match(calls[0][2], /^[0-9a-f]{32}$/)
            await server.close()
        })

        test('should use the fallback key when there is no cache key', async () => {
            const calls = []
            const server = await build(opts, { zIncrBy: async (...args) => { calls.push(args) } })
            await server.inject('/tracked/item?b=2&a=1')
            await waitFor(calls)
            assert.strictEqual(calls[0][0], 'vary:shop:GET:tracked:item?a=1&b=2')
            await server.close()
        })

        test('should give the same variant for JSON bodies with different key order', async () => {
            const calls = []
            const server = Fastify()
            server.decorate('redis', { zIncrBy: async (...args) => { calls.push(args) } })
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            server.addHook('onRequest', (request, reply, done) => { request.path = request.raw.url; done() })
            initVariantsTracker(server, opts)
            let n = 0
            server.get('/*', async (request, reply) => {
                reply.header('content-type', 'application/json')
                return reply.send(n++ === 0 ? '{"b":1,"a":2}' : '{"a":2,"b":1}')
            })
            await server.inject('/tracked')
            await server.inject('/tracked')
            await waitFor(calls, 2)
            assert.strictEqual(calls.length, 2)
            assert.strictEqual(calls[0][2], calls[1][2])
            await server.close()
        })

        test('should not count URLs that do not match the patterns', async () => {
            const calls = []
            const server = await build(opts, { zIncrBy: async (...args) => { calls.push(args) } })
            const response = await server.inject('/other')
            await waitFor(calls)
            assert.strictEqual(response.headers.etag, undefined)
            assert.strictEqual(calls.length, 0)
            await server.close()
        })

        test('should not send EXPIRE nor ZREMRANGEBYRANK when no limit is configured', async () => {
            const calls = []
            const redis = {
                zIncrBy: async (...args) => { calls.push(['zIncrBy', ...args]) },
                expire: async (...args) => { calls.push(['expire', ...args]) },
                zRemRangeByRank: async (...args) => { calls.push(['zRemRangeByRank', ...args]) }
            }
            const server = await build(opts, redis, 'shop:GET:tracked')
            await server.inject('/tracked')
            await waitFor(calls)
            await new Promise(resolve => setTimeout(resolve, 20))
            assert.deepStrictEqual(calls.map(c => c[0]), ['zIncrBy'])
            await server.close()
        })

        test('should renew the expiration and trim the variants when ttl and maxVariants are set', async () => {
            const calls = []
            const redis = {
                zIncrBy: async (...args) => { calls.push(['zIncrBy', ...args]) },
                expire: async (...args) => { calls.push(['expire', ...args]) },
                zRemRangeByRank: async (...args) => { calls.push(['zRemRangeByRank', ...args]) }
            }
            const limited = { id: 'shop', variantsTracker: { urlPatterns: ['^/tracked'], ttl: 60, maxVariants: 5 } }
            const server = await build(limited, redis, 'shop:GET:tracked')
            await server.inject('/tracked')
            await waitFor(calls, 3)
            assert.deepStrictEqual(calls.map(c => c[0]), ['zIncrBy', 'expire', 'zRemRangeByRank'])
            assert.deepStrictEqual(calls[1].slice(1), ['vary:shop:GET:tracked', 60])
            // Keeps the 5 highest ranks: removes from the lowest rank up to the 6th from the top.
            assert.deepStrictEqual(calls[2].slice(1), ['vary:shop:GET:tracked', 0, -6])
            await server.close()
        })

        test('should apply the limits through the Redis breaker when there is one', async () => {
            const fired = []
            const limited = { id: 'shop', variantsTracker: { urlPatterns: ['^/tracked'], ttl: 30, maxVariants: 2 } }
            const server = Fastify()
            server.decorate('redisBreaker', { fire: async (command, args) => { fired.push([command, args]) } })
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            server.addHook('onRequest', (request, reply, done) => { request.path = request.raw.url; done() })
            initVariantsTracker(server, limited)
            server.get('/*', async (request, reply) => reply.send({ a: 1 }))
            await server.inject('/tracked')
            await waitFor(fired, 3)
            assert.deepStrictEqual(fired.map(f => f[0]), ['zincrby', 'expire', 'zremrangebyrank'])
            assert.deepStrictEqual(fired[2][1], ['vary:shop:GET:tracked', 0, -3])
            await server.close()
        })

        test('should apply the urlPatterns to the path without the origin prefix', async () => {
            const calls = []
            const anchored = { id: 'shop', variantsTracker: { urlPatterns: ['^/api/users/'] } }
            const server = Fastify()
            server.decorate('redis', { zIncrBy: async (...args) => { calls.push(args) } })
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            // Same as the plugin: request.path is the URL without the prefix of the origin.
            server.addHook('onRequest', (request, reply, done) => {
                request.path = request.raw.url.replace('/cache', '')
                done()
            })
            initVariantsTracker(server, anchored)
            server.get('/*', async (request, reply) => reply.send({ a: 1 }))
            await server.inject('/cache/api/users/1?lang=es')
            await server.inject('/cache/other/1')
            await waitFor(calls)
            await new Promise(resolve => setTimeout(resolve, 20))
            assert.strictEqual(calls.length, 1)
            assert.strictEqual(calls[0][0], 'vary:shop:GET:api:users:1?lang=es')
            await server.close()
        })

        // Builds a server whose handler answers with the given status, body and headers.
        async function buildWithReply(status, body, headers = {}, logs = []) {
            const calls = []
            const server = Fastify({ logger: { level: 'warn', stream: { write: msg => logs.push(msg) } } })
            server.decorate('redis', { zIncrBy: async (...args) => { calls.push(args) } })
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            server.addHook('onRequest', (request, reply, done) => { request.path = request.raw.url; done() })
            initVariantsTracker(server, opts)
            server.get('/*', async (request, reply) => reply.code(status).headers(headers).send(body))
            return { server, calls }
        }

        test('should count the MD5 of the body of a 200 response', async () => {
            const { server, calls } = await buildWithReply(200, 'hello')
            await server.inject('/tracked')
            await waitFor(calls)
            assert.match(calls[0][2], /^[0-9a-f]{32}$/)
            await server.close()
        })

        for (const status of [204, 304]) {
            test(`should use the status code as fingerprint of a ${status} response without body`, async () => {
                const logs = []
                const { server, calls } = await buildWithReply(status, undefined, {}, logs)
                await server.inject('/tracked')
                await waitFor(calls)
                assert.strictEqual(calls.length, 1)
                assert.strictEqual(calls[0][2], String(status))
                assert.strictEqual(logs.length, 0, 'a response without body must not log anything')
                await server.close()
            })
        }

        test('should use the status code as fingerprint of a 200 response with an empty JSON body', async () => {
            const logs = []
            const { server, calls } = await buildWithReply(200, '', { 'content-type': 'application/json' }, logs)
            await server.inject('/tracked')
            await waitFor(calls)
            assert.strictEqual(calls[0][2], '200')
            assert.strictEqual(logs.length, 0)
            await server.close()
        })

        for (const status of [201, 206, 301, 400, 401, 404, 412, 500, 504]) {
            test(`should use the status code as fingerprint of a ${status} response, even with body`, async () => {
                const logs = []
                const { server, calls } = await buildWithReply(status, '{"msg":"RID: 42"}', { 'content-type': 'application/json' }, logs)
                await server.inject('/tracked')
                await waitFor(calls)
                assert.strictEqual(calls.length, 1)
                assert.strictEqual(calls[0][2], String(status))
                assert.strictEqual(logs.length, 0)
                await server.close()
            })
        }

        test('should count the same fingerprint for errors whose message is different every time', async () => {
            let n = 0
            const calls = []
            const server = Fastify()
            server.decorate('redis', { zIncrBy: async (...args) => { calls.push(args) } })
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            server.addHook('onRequest', (request, reply, done) => { request.path = request.raw.url; done() })
            initVariantsTracker(server, opts)
            server.get('/*', async (request, reply) => reply.code(500).send({ msg: `RID: ${n++}` }))
            await server.inject('/tracked')
            await server.inject('/tracked')
            await waitFor(calls, 2)
            assert.deepStrictEqual(calls.map(c => c[2]), ['500', '500'])
            await server.close()
        })

        test('should give the same variant for application/problem+json bodies with different key order', async () => {
            const calls = []
            const server = Fastify()
            server.decorate('redis', { zIncrBy: async (...args) => { calls.push(args) } })
            server.decorateRequest('path', null)
            server.decorateRequest('cacheKey', null)
            server.addHook('onRequest', (request, reply, done) => { request.path = request.raw.url; done() })
            initVariantsTracker(server, opts)
            let n = 0
            server.get('/*', async (request, reply) => {
                reply.header('content-type', 'application/problem+json')
                return reply.send(n++ === 0 ? '{"b":1,"a":2}' : '{"a":2,"b":1}')
            })
            await server.inject('/tracked')
            await server.inject('/tracked')
            await waitFor(calls, 2)
            assert.strictEqual(calls.length, 2)
            assert.strictEqual(calls[0][2], calls[1][2])
            await server.close()
        })

        test('should not fail the request when Redis fails', async () => {
            let attempted = false
            const server = await build(opts, { zIncrBy: async () => { attempted = true; throw new Error('down') } })
            const response = await server.inject('/tracked')
            await waitFor([], 1)
            assert.strictEqual(response.statusCode, 200)
            assert.strictEqual(attempted, true)
            await server.close()
        })

    })
})
