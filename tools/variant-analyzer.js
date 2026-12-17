#!/usr/bin/env node
// variant-analyzer: ranks the URLs tracked by the Speedis Variant Tracker by the
// number of requests to the origin that a cache could save. Read-only.
// Usage: node tools/variant-analyzer.js --help
// Docs: doc/VariantAnalyzer.md
import { parseArgs } from 'node:util'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createClient } from 'redis'

// Pure functions: no I/O here, so they can be tested without Redis.
//
// Input data comes from the Variant Tracker of Speedis. For every cache key the
// tracker keeps a sorted set `vary:<cacheKey>` whose members are fingerprints
// and whose scores are the number of responses seen with that fingerprint:
//   - 32 hexadecimal characters: the MD5 of a 200 response with a body.
//   - three digits: the status code of any other response (204, 304, 404, 500...).

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
const BODY_FINGERPRINT = /^[0-9a-f]{32}$/
const STATUS_FINGERPRINT = /^\d{3}$/

export const VARY_PREFIX = 'vary:'

/**
 * Builds the literal key prefix that selects an origin and, when there is only
 * one, a method. The trailing `:` keeps `cache` from matching `cache2`. The
 * method can only be part of the prefix together with the origin.
 *
 * @param {{origin?: string, methods?: string[]|null}} filters
 * @returns {string}
 */
export function buildPrefix({ origin, methods } = {}) {
    if (!origin) return ''
    return methods?.length === 1 ? `${origin}:${methods[0]}:` : `${origin}:`
}

/**
 * Builds the SCAN pattern for a literal key prefix. The prefix is the text as
 * it is stored in Redis after `vary:` (for instance `cache:GET:mocks:public`),
 * so the glob characters it may contain (`* ? [ ] \\`) are escaped.
 *
 * @param {string} [prefix] - The literal prefix. A leading `vary:` is accepted.
 * @returns {string}
 */
export function buildScanPattern(prefix = '') {
    const literal = prefix.startsWith(VARY_PREFIX) ? prefix.slice(VARY_PREFIX.length) : prefix
    return VARY_PREFIX + literal.replace(/[*?[\]\\]/g, '\\$&') + '*'
}

/**
 * Splits a tracker key (`vary:originId:METHOD[:...]:urlKey`) into its parts.
 *
 * The cache key replaces `/` with `:`, so the URL is rebuilt on a best-effort
 * basis. If the key has pieces between the method and the URL (body
 * fingerprint, user id) they are part of `path`. The cache key is always
 * returned, and it is the reliable identifier.
 *
 * @param {string} varyKey - The Redis key, with or without the `vary:` prefix.
 * @returns {{cacheKey: string, origin: string, method: string|null, path: string}}
 */
export function parseVaryKey(varyKey) {

    const cacheKey = varyKey.startsWith(VARY_PREFIX) ? varyKey.slice(VARY_PREFIX.length) : varyKey
    const tokens = cacheKey.split(':')
    const methodIndex = tokens.findIndex(token => HTTP_METHODS.includes(token))

    if (methodIndex === -1) {
        return { cacheKey, origin: '', method: null, path: cacheKey }
    }

    return {
        cacheKey,
        origin: tokens.slice(0, methodIndex).join(':'),
        method: tokens[methodIndex],
        path: '/' + tokens.slice(methodIndex + 1).join('/')
    }

}

/**
 * Computes the numbers of one tracker key.
 *
 * `potentialSavings` is an upper bound (it assumes an unlimited TTL):
 *   - every distinct body needs one request to the origin, and any repetition of
 *     a body (bodyTotal - bodyVariants) could have been served by a cache;
 *   - every 304 (notModified) could have been answered by the cache too, with
 *     its own copy, instead of reaching the origin.
 * Errors and the rest of the responses are not counted: a cache would not
 * normally store them.
 *
 * @param {{value: string, score: number}[]} members - The sorted set with its scores.
 * @returns {object}
 */
export function analyzeVariants(members) {

    let total = 0
    let bodyTotal = 0
    let bodyVariants = 0
    let dominant = 0
    let errors = 0
    let notModified = 0
    let other = 0

    for (const { value, score } of members) {
        total += score
        if (BODY_FINGERPRINT.test(value)) {
            bodyTotal += score
            bodyVariants++
            if (score > dominant) dominant = score
        } else if (STATUS_FINGERPRINT.test(value)) {
            const status = Number(value)
            if (status >= 400) errors += score
            else if (status === 304) notModified += score
            else other += score
        } else {
            other += score
        }
    }

    const potentialSavings = Math.max(0, bodyTotal - bodyVariants) + notModified

    return {
        total,
        bodyTotal,
        bodyVariants,
        potentialSavings,
        // Share of the requests of this URL that a cache could serve.
        urlShare: total > 0 ? potentialSavings / total : 0,
        dominantShare: bodyTotal > 0 ? dominant / bodyTotal : 0,
        errors,
        errorShare: total > 0 ? errors / total : 0,
        notModified,
        other
    }

}

/**
 * Totals of the selected keys. They add up what the rows show.
 *
 * @param {object[]} rows - The ranked rows.
 * @param {number} skipped - Keys left out by the filters.
 * @returns {object}
 */
export function computeTotals(rows, skipped = 0) {

    const totals = {
        keys: rows.length,
        cachedKeys: 0,
        skipped,
        total: 0,
        bodyTotal: 0,
        bodyVariants: 0,
        notModified: 0,
        errors: 0,
        other: 0,
        potentialSavings: 0,
        uncachedSavings: 0
    }

    for (const row of rows) {
        if (row.cached) totals.cachedKeys++
        else totals.uncachedSavings += row.potentialSavings
        for (const field of ['total', 'bodyTotal', 'bodyVariants', 'notModified', 'errors', 'other', 'potentialSavings']) {
            totals[field] += row[field]
        }
    }

    totals.errorShare = totals.total > 0 ? totals.errors / totals.total : 0
    // Share of the total traffic that a cache could serve.
    totals.savingsShare = totals.total > 0 ? totals.potentialSavings / totals.total : 0

    return totals

}

/**
 * Builds the ranking: every URL ordered by potential savings, from the highest
 * to the lowest, with the share of the total traffic that each one represents. Nothing is cut.
 *
 * @param {{varyKey: string, members: {value: string, score: number}[], cached?: boolean}[]} entries
 * @param {{methods?: string[]|null, path?: RegExp|null}} [options] - Methods to keep
 *   (null keeps all of them) and a regular expression the reconstructed path must match.
 *   The filters are applied before the totals and the shares are computed.
 * @returns {{rows: object[], totalSavings: number, skipped: number}}
 */
export function rank(entries, { methods = ['GET', 'HEAD'], path = null } = {}) {

    let skipped = 0
    const rows = []

    for (const { varyKey, members, cached = false } of entries) {
        const parsed = parseVaryKey(varyKey)
        if ((methods && !methods.includes(parsed.method)) || (path && !path.test(parsed.path))) {
            skipped++
            continue
        }
        rows.push({ ...parsed, cached, ...analyzeVariants(members) })
    }

    rows.sort((a, b) =>
        b.potentialSavings - a.potentialSavings ||
        b.total - a.total ||
        a.cacheKey.localeCompare(b.cacheKey))

    const totalSavings = rows.reduce((sum, row) => sum + row.potentialSavings, 0)
    const totalTraffic = rows.reduce((sum, row) => sum + row.total, 0)
    for (const row of rows) {
        // What this URL could save, over all the responses of the selected keys.
        row.trafficShare = totalTraffic > 0 ? row.potentialSavings / totalTraffic : 0
    }

    return { rows, totalSavings, skipped, totals: computeTotals(rows, skipped) }

}

const pct = value => (value * 100).toFixed(1) + '%'

const COLUMNS = [
    { header: '#', get: (row, i) => String(i + 1), right: true },
    { header: 'ORIGIN', get: row => row.origin },
    { header: 'M', get: row => row.method ?? '' },
    { header: 'URL', get: row => row.path },
    { header: 'TOTAL', get: row => String(row.total), right: true },
    { header: 'VARIANTS', get: row => String(row.bodyVariants), right: true },
    { header: 'DOMINANT', get: row => pct(row.dominantShare), right: true },
    { header: 'ERRORS', get: row => pct(row.errorShare), right: true },
    { header: 'SAVINGS', get: row => String(row.potentialSavings), right: true },
    { header: 'OF URL', get: row => pct(row.urlShare), right: true },
    { header: 'OF TOTAL', get: row => pct(row.trafficShare), right: true },
    { header: 'CACHED', get: row => (row.cached ? 'yes' : '') }
]

export function toTable(result, { limit } = {}) {

    const { totals } = result
    const rows = limit ? result.rows.slice(0, limit) : result.rows
    const cells = rows.map((row, i) => COLUMNS.map(column => column.get(row, i)))

    // The totals row sits under the same columns, and always adds up all the keys,
    // even when --limit hides some rows.
    const totalCells = COLUMNS.map(column => ({
        '#': '',
        ORIGIN: 'TOTAL',
        TOTAL: String(totals.total),
        VARIANTS: String(totals.bodyVariants),
        ERRORS: pct(totals.errorShare),
        SAVINGS: String(totals.potentialSavings),
        'OF URL': totals.keys > 0 ? pct(totals.savingsShare) : '',
        'OF TOTAL': totals.keys > 0 ? pct(totals.savingsShare) : ''
    }[column.header] ?? ''))

    const widths = COLUMNS.map((column, c) =>
        Math.max(column.header.length, ...cells.map(line => line[c].length), totalCells[c].length))

    const render = line => line
        .map((cell, c) => (COLUMNS[c].right ? cell.padStart(widths[c]) : cell.padEnd(widths[c])))
        .join('  ')
        .trimEnd()

    const separator = widths.map(width => '-'.repeat(width)).join('  ')
    const lines = [render(COLUMNS.map(column => column.header)), ...cells.map(render), separator, render(totalCells)]

    if (limit && result.rows.length > limit) lines.push(`(showing the first ${limit} of ${result.rows.length} keys; the totals include all of them)`)

    const keys = [`${totals.keys}`]
    const notes = []
    if (totals.cachedKeys) notes.push(`${totals.cachedKeys} already cached`)
    if (totals.skipped) notes.push(`${totals.skipped} filtered out`)
    if (notes.length) keys.push(`(${notes.join(', ')})`)

    const summary = [
        ['Keys', keys.join(' ')],
        ['Responses', String(totals.total)],
        ['  200 with body', `${totals.bodyTotal} (${totals.bodyVariants} distinct bodies)`],
        ['  304 Not Modified', String(totals.notModified)],
        ['  4xx and 5xx', `${totals.errors} (${pct(totals.errorShare)})`],
        ['  other', String(totals.other)],
        ['Potential savings', `${totals.potentialSavings} requests (${pct(totals.savingsShare)} of all the responses)`],
        ['  in keys not cached yet', `${totals.uncachedSavings} requests`]
    ]
    const labelWidth = Math.max(...summary.map(([label]) => label.length))
    lines.push('', ...summary.map(([label, value]) => `${label.padEnd(labelWidth)}  ${value}`))

    return lines.join('\n')

}

const csvCell = value => {
    const text = String(value)
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function toCsv(result) {

    const header = ['rank', 'origin', 'method', 'path', 'cacheKey', 'total', 'bodyVariants',
        'dominantShare', 'errorShare', 'potentialSavings', 'urlShare', 'trafficShare', 'cached']

    const lines = result.rows.map((row, i) => [
        i + 1, row.origin, row.method ?? '', row.path, row.cacheKey, row.total, row.bodyVariants,
        row.dominantShare.toFixed(4), row.errorShare.toFixed(4), row.potentialSavings,
        row.urlShare.toFixed(4), row.trafficShare.toFixed(4), row.cached
    ].map(csvCell).join(','))

    return [header.join(','), ...lines].join('\n')

}

export function toJson(result) {
    return JSON.stringify(result, null, 2)
}

// ---------------------------------------------------------------- CLI

const USAGE = `Usage: variant-analyzer --redis <redis-url> [options]

Ranks the URLs tracked by the Speedis Variant Tracker by the number of requests
to the origin that a cache could save. Read-only: it never writes to Redis.

The filters are applied before the totals and the percentages are computed, so
they refer only to the selected keys.

Options:
  --redis <url>      Redis that holds the data (or the REDIS_URL variable). Required
  --origin <id>      Only the origin with this id
  --method <list>    Methods to include, comma separated, or "all" (default GET,HEAD)
  --url <regex>      Keep only the URLs whose path matches the regular expression
  --prefix <text>    Literal prefix of the key, as it is stored after "vary:"
                     (cache:GET:mocks:public). Advanced; it cannot be used with --origin
  --format <format>  table | csv | json (default table)
  --limit <n>        Show only the first n rows of the table (csv and json are always complete)
  --batch <n>        Keys read per round trip (default 200)
  --help             Show this help
`

const KNOWN_OPTIONS = ['redis', 'origin', 'method', 'url', 'prefix', 'format', 'limit', 'batch', 'help']

function fail(message) {
    console.error(`${message}\n\n${USAGE}`)
    process.exit(2)
}

async function main() {

    const { values, positionals } = parseArgs({
        options: {
            redis: { type: 'string' },
            origin: { type: 'string' },
            method: { type: 'string', default: 'GET,HEAD' },
            url: { type: 'string' },
            prefix: { type: 'string' },
            format: { type: 'string', default: 'table' },
            limit: { type: 'string' },
            batch: { type: 'string', default: '200' },
            help: { type: 'boolean', default: false }
        },
        strict: false
    })

    // Only the long form of the options is accepted: anything else is a mistake.
    const unknown = Object.keys(values).find(name => !KNOWN_OPTIONS.includes(name))
    if (unknown) fail(`Unknown option: ${unknown.length === 1 ? '-' : '--'}${unknown}`)
    if (positionals.length) fail(`Unexpected argument: ${positionals[0]}`)
    const withoutValue = Object.keys(values).find(name => name !== 'help' && typeof values[name] !== 'string')
    if (withoutValue) fail(`The option --${withoutValue} needs a value`)

    if (values.help) {
        console.log(USAGE)
        process.exit(0)
    }

    const redisUrl = values.redis ?? process.env.REDIS_URL
    if (!redisUrl) fail('The Redis URL is required (--redis or REDIS_URL)')
    if (values.origin && values.prefix) fail('--origin and --prefix cannot be used together')

    if (!['table', 'csv', 'json'].includes(values.format)) fail(`Unknown format: ${values.format}`)

    const limit = values.limit ? Number.parseInt(values.limit, 10) : undefined
    const batchSize = Number.parseInt(values.batch, 10)
    if ((values.limit && !(limit > 0)) || !(batchSize > 0)) fail('--limit and --batch must be positive integers')

    let path = null
    if (values.url) {
        try {
            path = new RegExp(values.url)
        } catch (error) {
            fail(`Invalid --url expression: ${error.message}`)
        }
    }

    const methods = values.method.toLowerCase() === 'all'
        ? null
        : values.method.split(',').map(method => method.trim().toUpperCase()).filter(Boolean)

    const client = createClient({ url: redisUrl })
    client.on('error', error => console.error('Redis error:', error.message))

    try {

        await client.connect()

        // Read-only: SCAN, ZRANGE ... WITHSCORES and EXISTS. The prefix is
        // resolved by Redis in the SCAN, which only returns sorted sets (the
        // type of the Variant Tracker keys), so the other keys are never read.
        const varyKeys = []
        const match = buildScanPattern(values.prefix ?? buildPrefix({ origin: values.origin, methods }))
        for await (const chunk of client.scanIterator({ MATCH: match, COUNT: 1000, TYPE: 'zset' })) {
            varyKeys.push(...[].concat(chunk))
        }

        const entries = []
        for (let i = 0; i < varyKeys.length; i += batchSize) {
            const batch = varyKeys.slice(i, i + batchSize)
            const read = await Promise.all(batch.map(async varyKey => {
                const cacheKey = varyKey.slice(VARY_PREFIX.length)
                const [members, cached] = await Promise.all([
                    client.zRangeWithScores(varyKey, 0, -1),
                    client.exists(cacheKey)
                ])
                return { varyKey, members, cached: cached > 0 }
            }))
            entries.push(...read)
        }

        const result = rank(entries, { methods, path })

        if (values.format === 'csv') console.log(toCsv(result))
        else if (values.format === 'json') console.log(toJson(result))
        else console.log(toTable(result, { limit }))

    } catch (error) {
        console.error('Error:', error.message)
        process.exitCode = 1
    } finally {
        if (client.isOpen) await client.quit()
    }

}

// Run only when it is launched directly, not when it is imported (the tests do).
// The paths are resolved so that it also works through a symbolic link.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
    await main()
}
