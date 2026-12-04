import { suite, test } from 'node:test'
import assert from 'node:assert'
import Fastify from 'fastify'
import { _normalizeSimpleObject, _normalizeComplexObject, buildVaryKey, initVariantsTracker } from '../../src/modules/variantTracker.js'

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

    suite('_normalizeComplexObject', () => {

        test('should normalize object with sorted keys', (t) => {
            const input = {
                z: 'last',
                a: 'first',
                m: 'middle'
            }

            const result = _normalizeComplexObject(input)

            const keys = Object.keys(result)
            assert.deepStrictEqual(keys, ['a', 'm', 'z'])
        })

        test('should normalize nested objects', (t) => {
            const input = {
                user: {
                    name: 'Jane',
                    id: 42
                }
            }

            const result = _normalizeComplexObject(input)

            assert.deepStrictEqual(Object.keys(result.user), ['id', 'name'])
        })

        test('should normalize arrays of objects', (t) => {
            const input = [
                { z: 1, a: 2 },
                { b: 3, a: 4 }
            ]

            const result = _normalizeComplexObject(input)

            assert.deepStrictEqual(Object.keys(result[0]), ['a', 'z'])
            assert.deepStrictEqual(Object.keys(result[1]), ['a', 'b'])
        })

        test('should handle null values', (t) => {
            const result = _normalizeComplexObject(null)
            assert.strictEqual(result, null)
        })

        test('should handle primitive values', (t) => {
            assert.strictEqual(_normalizeComplexObject('test'), 'test')
            assert.strictEqual(_normalizeComplexObject(100), 100)
            assert.strictEqual(_normalizeComplexObject(false), false)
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

        test('should count the variant under the cache key and emit a weak ETag', async () => {
            const calls = []
            const server = await build(opts, { zIncrBy: async (...args) => { calls.push(args) } }, 'shop:GET:tracked')
            const response = await server.inject('/tracked')
            await waitFor(calls)
            assert.match(response.headers.etag, /^W\/"[0-9a-f]{32}"$/)
            assert.strictEqual(calls.length, 1)
            assert.strictEqual(calls[0][0], 'vary:shop:GET:tracked')
            assert.strictEqual(calls[0][1], 1)
            assert.strictEqual(calls[0][2], response.headers.etag.slice(3, -1))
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
