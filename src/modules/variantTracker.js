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
            // The patterns are applied to the path without the origin prefix (query string included).
            if (urlPattern.test(request.path)) {
                urlTracked = true
                break
            }
        }
        if (!urlTracked) return

        // Only a 200 response with body is fingerprinted from its body. Any other
        // response (no body, redirections, errors, 201, 204, 304...) is identified by
        // its status code. Thus the counters show how many times a URL returns each
        // status code, and the content of the error messages (which can be different
        // on every request) does not create variants. The status code can never
        // collide with the fingerprint of a body, which is a 32 characters MD5.
        const statusCode = reply.statusCode
        if (200 !== statusCode || _isEmptyBody(payload)) {
            reply.variantId = String(statusCode)
            return
        }

        // https://fastify.dev/docs/latest/Reference/Reply/#type-of-the-final-payload
        const typeOfBody = typeof payload
        if ("string" !== typeOfBody) {
            server.log.warn(`Origin: ${opts.id}. URL ${request.raw.url} has a not supported type of body ${typeOfBody}.`)
            return
        }

        // Transformations are performed using actions that work with targets
        // of type request or response. Therefore, we build a response that
        // can hold the data to be transformed.
        const mockResponse = {
            path: request.path,
            statusCode,
            headers: reply.getHeaders(),
            body: payload
        }
        if (opts.bff) transform(opts, VARIANTS_TRACKER, mockResponse)

        if (!_isEmptyBody(mockResponse.body)
            && _isJsonContentType(reply.getHeader('content-type'))) {
            try {
                const json = JSON.parse(mockResponse.body)
                const normalized = _normalizeSimpleObject(json)
                mockResponse.body = JSON.stringify(normalized)
            } catch (error) {
                server.log.error(error,
                    `Origin: ${opts.id}. URL ${request.raw.url}. An error occurred while normalizing the JSON ${mockResponse.body}.`)
            }
        }
        reply.variantId = _isEmptyBody(mockResponse.body)
            ? String(statusCode)
            : crypto.createHash("md5").update(mockResponse.body).digest("hex")
    })

    // The onResponse hook is executed when a response has been sent, 
    // so you will not be able to send more data to the client. 
    // It can however be useful for sending data to external services, 
    // for example, to gather statistics.
    server.addHook('onResponse', async (request, reply) => {
        if (reply.variantId) {
            const counters = 'vary:' + buildVaryKey(opts, request)
            const fire = (command, args) => server.redisBreaker
                ? server.redisBreaker.fire(command, args)
                : server.redis[COMMAND_METHODS[command]](...args)
            try {
                await fire('zincrby', [counters, 1, reply.variantId])
                // Sliding expiration: the key lives while it keeps receiving traffic.
                if (opts.variantsTracker.ttl) {
                    await fire('expire', [counters, opts.variantsTracker.ttl])
                }
                // Keeps only the maxVariants variants with the highest counters.
                // Ranks are ascending, so 0..-(max+1) are the ones over the limit.
                if (opts.variantsTracker.maxVariants) {
                    await fire('zremrangebyrank', [counters, 0, -(opts.variantsTracker.maxVariants + 1)])
                }
            } catch (error) {
                const msg = `Origin: ${opts.id}. An error occurred while counting the variants ${counters} - ${reply.variantId}.`
                server.log.warn(error, msg)
            }
        }
    })

}

// Maps the command names understood by the Redis breaker to the client methods.
const COMMAND_METHODS = {
    zincrby: 'zIncrBy',
    expire: 'expire',
    zremrangebyrank: 'zRemRangeByRank'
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

// Whether a Content-Type header is JSON: application/json and any structured
// syntax suffix +json (application/problem+json, application/vnd.api+json...).
// The parameters (charset...) are ignored.
export function _isJsonContentType(contentType) {
    if (!contentType) return false
    const mediaType = String(contentType).split(';')[0].trim().toLowerCase()
    return /^application\/(?:[a-z0-9!#$&^_.-]+\+)?json$/.test(mediaType)
}

// There is no body when the payload is missing (204, 304...) or it is an empty string (HEAD...).
export function _isEmptyBody(body) {
    return body === undefined || body === null || body === ''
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