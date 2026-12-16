import { suite, test } from 'node:test'
import assert from 'node:assert'
import Fastify from 'fastify'
import { initCache } from '../../src/modules/cache.js'

suite('Cache cacheables urlPattern', () => {

    // Builds a server where request.path is the URL without the origin prefix,
    // as the Speedis plugin does in its first onRequest hook.
    async function build(urlPattern) {
        const server = Fastify()
        server.decorateRequest('path', null)
        server.addHook('onRequest', (request, reply, done) => {
            request.path = request.raw.url.replace('/cache', '')
            done()
        })
        initCache(server, {
            id: 'shop',
            prefix: '/cache',
            cache: {
                purgePath: '/purge',
                cacheables: [{ urlPattern }],
                defaultCacheSettings: { methods: ['GET', 'HEAD'], private: false, ttl: -1 }
            }
        })
        server.get('/*', async (request, reply) => reply.send({
            cacheable: request.cacheable,
            pattern: request.cacheableUrlPattern
        }))
        return server
    }

    test('should match anchored patterns against the path without the prefix', async () => {
        const server = await build('^/api/users/')
        const hit = await server.inject('/cache/api/users/1?lang=es')
        assert.strictEqual(hit.json().cacheable, true)
        assert.strictEqual(hit.json().pattern, '^/api/users/')
        const miss = await server.inject('/cache/other/1')
        assert.strictEqual(miss.json().cacheable, false)
        await server.close()
    })

    test('should not match patterns that include the prefix', async () => {
        const server = await build('^/cache/api/users/')
        const response = await server.inject('/cache/api/users/1')
        assert.strictEqual(response.json().cacheable, false)
        await server.close()
    })
})
