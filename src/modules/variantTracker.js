import * as crypto from 'crypto'
import { isPurgeRequest } from './cache.js'
import { transform, VARIANTS_TRACKER } from './bff.js'

export function initVariantsTracker(server, opts) {

    const trackedUrlPatterns = []
    opts.variantsTracker.urlPatterns.forEach(trackedUrlPattern => {
        try {
            trackedUrlPatterns.push(new RegExp(trackedUrlPattern))
        } catch (error) {
            server.log.fatal(error,
                `Origin: ${opts.id}. urlPattern ${trackedUrlPattern} is not a valid regular expression.`)
            throw new Error(`Origin: ${opts.id}. The variant tracker configuration is invalid.`, { cause: error })
        }
    })

    server.decorateReply("variantId", null)

    // https://fastify.dev/docs/latest/Reference/Reply/#senddata
    server.addHook('onSend', async (request, reply, payload) => {

        if (isPurgeRequest(server, opts, request)) return

        let urlTracked = false
        for (const urlPattern of trackedUrlPatterns) {
            if (urlPattern.test(request.raw.url)) {
                urlTracked = true
                break
            }
        }

        if (urlTracked) {
            // Transformations are performed using actions that work with targets 
            // of type request or response. Therefore, we build a response that 
            // can hold the data to be transformed.
            const mockResponse = {
                path: request.path,
                statusCode: reply.statusCode,
                headers: reply.getHeaders(),
                body: payload
            }
            if (opts.bff) transform(opts, VARIANTS_TRACKER, mockResponse)

            const typeOfBody = typeof mockResponse.body
            // https://fastify.dev/docs/latest/Reference/Reply/#type-of-the-final-payload
            if ("string" === typeOfBody) {
                if (reply.getHeader('content-type')?.toLowerCase().includes('application/json')) {
                    try {
                        const json = JSON.parse(mockResponse.body)
                        const normalized = _normalizeSimpleObject(json)
                        mockResponse.body = JSON.stringify(normalized)
                    } catch (error) {
                        server.log.error(error,
                            `Origin: ${opts.id}. URL ${request.raw.url}. An error occurred while normalizing the JSON ${mockResponse.body}.`)
                    }
                }
                reply.variantId = crypto.createHash("md5").update(mockResponse.body).digest("hex")
                reply.header("etag", 'W/"' + reply.variantId + '"')
            } else {
                server.log.warn(`Origin: ${opts.id}. URL ${request.raw.url} has a not supported type of body ${typeOfBody}.`)
            }
        }
    })

    // The onResponse hook is executed when a response has been sent, 
    // so you will not be able to send more data to the client. 
    // It can however be useful for sending data to external services, 
    // for example, to gather statistics.
    server.addHook('onResponse', async (request, reply) => {
        if (reply.variantId) {
            const counters = 'vary:' + buildVaryKey(opts, request)
            try {
                server.redisBreaker
                    ? await server.redisBreaker.fire('zIncrBy', [counters, 1, reply.variantId])
                    : await server.redis.zIncrBy(counters, 1, reply.variantId)
            } catch (error) {
                const msg = `Origin: ${opts.id}. An error occurred while counting the variants ${counters} - ${reply.variantId}.`
                server.log.warn(error, msg)
            }
        }
    })

}

/**
 * Returns the key that identifies the resource whose variants are counted.
 *
 * It is the cache key when the cache module generated one. It can be missing when
 * the cache is disabled, or when a hook answered the request before the handler
 * generated it (e.g. a 401 raised while resolving the user). In that case the key
 * is built from the origin id, the method and the path, in the same format used
 * by the cache. The query parameters are always sorted, like the cache does with
 * `sortQueryParams`, so the same URL with its parameters in a different order is
 * counted once.
 *
 * Unlike the cache key, this fallback does not include the body fingerprint
 * nor the fields named by the Vary header.
 *
 * @param {object} opts - The origin configuration.
 * @param {object} request - The Fastify request.
 * @returns {string} The key.
 */
export function buildVaryKey(opts, request) {

    if (request.cacheKey) return request.cacheKey

    const [base, queryString] = request.path.split('?')
    let path = base
    if (queryString) {
        const sortedParams = [...new URLSearchParams(queryString).entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => `${key}=${value}`)
            .join('&')
        if (sortedParams) path = `${base}?${sortedParams}`
    }

    let urlKey = path.replaceAll('/', ':')
    if (urlKey.startsWith(':')) urlKey = urlKey.slice(1)

    return [opts.id, request.method, urlKey].join(':')

}

export function _normalizeComplexObject(obj) {
    if (Array.isArray(obj)) {
        return obj.map(_normalizeComplexObject)
    } else if (obj !== null && typeof obj === 'object') {
        return Object.keys(obj).sort().reduce((result, key) => {
            result[key] = _normalizeComplexObject(obj[key])
            return result
        }, {})
    }
    return obj
}

export function _normalizeSimpleObject(obj) {
    if (Array.isArray(obj)) {
        return obj.map(_normalizeSimpleObject)
    } else if (obj !== null && typeof obj === 'object') {
        const normalized = {}
        for (const key of Object.keys(obj).sort()) {
            normalized[key] = _normalizeSimpleObject(obj[key])
        }
        return normalized
    }
    return obj
}