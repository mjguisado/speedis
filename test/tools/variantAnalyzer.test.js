import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeVariants, buildPrefix, buildScanPattern, parseVaryKey, rank, toCsv, toTable } from '../../tools/variant-analyzer.js'

const md5 = n => n.toString(16).padStart(32, '0')
const members = (...scores) => scores.map((score, i) => ({ value: md5(i + 1), score }))

describe('parseVaryKey', () => {
    it('splits origin, method and path', () => {
        assert.deepEqual(parseVaryKey('vary:cache:GET:mocks:public:variants:constant:1'), {
            cacheKey: 'cache:GET:mocks:public:variants:constant:1',
            origin: 'cache',
            method: 'GET',
            path: '/mocks/public/variants/constant/1'
        })
    })
    it('keeps what is between the method and the url as part of the path', () => {
        const parsed = parseVaryKey('vary:api:POST:abc123:items')
        assert.equal(parsed.method, 'POST')
        assert.equal(parsed.path, '/abc123/items')
    })
    it('survives a key without method', () => {
        assert.equal(parseVaryKey('vary:weird').method, null)
    })
})

describe('analyzeVariants', () => {
    it('constant: one body, all the repetitions are savings', () => {
        const result = analyzeVariants(members(10000))
        assert.equal(result.potentialSavings, 9999)
        assert.equal(result.dominantShare, 1)
    })
    it('random: every body is different, no savings', () => {
        const result = analyzeVariants(members(...Array(50).fill(1)))
        assert.equal(result.potentialSavings, 0)
        assert.equal(result.bodyVariants, 50)
    })
    it('counts status code fingerprints apart from bodies', () => {
        const result = analyzeVariants([
            { value: md5(1), score: 8 },
            { value: '304', score: 5 },
            { value: '500', score: 2 },
            { value: '204', score: 1 }
        ])
        assert.equal(result.total, 16)
        assert.equal(result.bodyTotal, 8)
        assert.equal(result.potentialSavings, 7 + 5)
        assert.equal(result.notModified, 5)
        assert.equal(result.errorShare, 2 / 16)
        assert.equal(result.other, 1)
    })
    it('counts every 304 as a request a cache would save', () => {
        const result = analyzeVariants([{ value: md5(1), score: 3 }, { value: '304', score: 10 }])
        assert.equal(result.potentialSavings, 2 + 10)
    })
    it('does not count the errors', () => {
        assert.equal(analyzeVariants([{ value: '500', score: 9 }]).potentialSavings, 0)
    })
    it('gives the share of the requests of the URL that a cache could serve', () => {
        assert.equal(analyzeVariants(members(1000)).urlShare, 999 / 1000)
        assert.equal(analyzeVariants(members(...Array(10).fill(1))).urlShare, 0)
        assert.equal(analyzeVariants([{ value: md5(1), score: 3 }, { value: '304', score: 1 }, { value: '500', score: 6 }]).urlShare, (2 + 1) / 10)
    })
    it('handles an empty sorted set', () => {
        const result = analyzeVariants([])
        assert.equal(result.total, 0)
        assert.equal(result.dominantShare, 0)
        assert.equal(result.urlShare, 0)
    })
})

describe('rank', () => {
    const entries = [
        { varyKey: 'vary:o:GET:random:1', members: members(...Array(20).fill(1)) },
        { varyKey: 'vary:o:GET:periodic:1', members: members(30, 30, 30) },
        { varyKey: 'vary:o:GET:constant:1', members: members(1000), cached: true },
        { varyKey: 'vary:o:POST:orders', members: members(500) }
    ]

    it('orders by potential savings, keeps everything and skips other methods', () => {
        const { rows, totalSavings, skipped } = rank(entries)
        assert.deepEqual(rows.map(row => row.path), ['/constant/1', '/periodic/1', '/random/1'])
        assert.equal(skipped, 1)
        assert.equal(totalSavings, 999 + 87 + 0)
        assert.equal(rows[0].cached, true)
    })
    it('gives each URL its share of the total traffic', () => {
        const { rows, totals } = rank(entries)
        const traffic = 1000 + 90 + 20
        assert.equal(totals.total, traffic)
        assert.equal(rows[0].trafficShare, 999 / traffic)
        assert.equal(rows[1].trafficShare, 87 / traffic)
        assert.equal(rows[2].trafficShare, 0)
        assert.equal(totals.savingsShare, (999 + 87) / traffic)
    })
    it('includes every method when asked', () => {
        assert.equal(rank(entries, { methods: null }).rows.length, 4)
    })
    it('does not divide by zero when there are no savings', () => {
        const { rows } = rank([{ varyKey: 'vary:o:GET:r', members: members(1, 1) }])
        assert.equal(rows[0].trafficShare, 0)
    })
})

describe('buildScanPattern', () => {
    it('matches every key without prefix', () => {
        assert.equal(buildScanPattern(), 'vary:*')
    })
    it('uses the prefix literally, with or without the vary: part', () => {
        assert.equal(buildScanPattern('cache:GET:mocks'), 'vary:cache:GET:mocks*')
        assert.equal(buildScanPattern('vary:cache'), 'vary:cache*')
    })
    it('escapes glob characters', () => {
        assert.equal(buildScanPattern('a*b?c[d]e\\f'), 'vary:a\\*b\\?c\\[d\\]e\\\\f*')
    })
})

describe('buildPrefix', () => {
    it('is empty without origin, since the method cannot be in the prefix on its own', () => {
        assert.equal(buildPrefix({ methods: ['GET'] }), '')
    })
    it('selects the origin, with a trailing colon so that cache does not match cache2', () => {
        assert.equal(buildPrefix({ origin: 'cache', methods: ['GET', 'HEAD'] }), 'cache:')
        assert.equal(buildPrefix({ origin: 'cache', methods: null }), 'cache:')
    })
    it('adds the method when there is only one', () => {
        assert.equal(buildPrefix({ origin: 'cache', methods: ['GET'] }), 'cache:GET:')
    })
})

describe('rank filters', () => {
    const entries = [
        { varyKey: 'vary:o:GET:api:users:1', members: members(100) },
        { varyKey: 'vary:o:GET:api:orders:1', members: members(50) },
        { varyKey: 'vary:o:GET:static:logo', members: members(10) }
    ]
    it('applies the path filter before computing the totals and percentages', () => {
        const { rows, totalSavings, skipped } = rank(entries, { path: /^\/api\// })
        assert.equal(rows.length, 2)
        assert.equal(skipped, 1)
        assert.equal(totalSavings, 99 + 49)
        assert.equal(rows[0].trafficShare, 99 / 150)
    })
})

describe('totals', () => {
    const result = rank([
        { varyKey: 'vary:o:GET:a', members: [...members(10), { value: '304', score: 4 }, { value: '500', score: 1 }], cached: true },
        { varyKey: 'vary:o:GET:b', members: members(5, 5) },
        { varyKey: 'vary:o:POST:c', members: members(7) }
    ])
    it('add up what the rows show', () => {
        assert.deepEqual(
            { ...result.totals, errorShare: undefined, savingsShare: undefined },
            {
                keys: 2, cachedKeys: 1, skipped: 1, total: 25, bodyTotal: 20, bodyVariants: 3,
                notModified: 4, errors: 1, other: 0, potentialSavings: 21, uncachedSavings: 8,
                errorShare: undefined, savingsShare: undefined
            })
        assert.equal(result.totals.errorShare, 1 / 25)
        assert.equal(result.totals.savingsShare, 21 / 25)
    })
    it('are zero without keys', () => {
        const empty = rank([])
        assert.equal(empty.totals.keys, 0)
        assert.equal(empty.totals.savingsShare, 0)
    })
    it('are printed at the end of the table, including the hidden rows when limited', () => {
        const text = toTable(result, { limit: 1 })
        assert.match(text, /TOTAL\s+25\s+3/)
        assert.match(text, /Potential savings\s+21 requests \(84\.0% of all the responses\)/)
        assert.match(text, /in keys not cached yet\s+8 requests/)
        assert.match(text, /2 \(1 already cached, 1 filtered out\)/)
        assert.match(text, /the totals include all of them/)
        assert.ok(text.trimEnd().split('\n').at(-1).includes('requests'))
    })
})

describe('format', () => {
    const result = rank([
        { varyKey: 'vary:o:GET:a', members: members(10) },
        { varyKey: 'vary:o:GET:b,"x"', members: members(5) }
    ])
    it('table respects the limit and reports the total', () => {
        const text = toTable(result, { limit: 1 })
        assert.match(text, /showing the first 1/)
        assert.equal(text.split('\n').filter(line => line.includes('/a')).length, 1)
    })
    it('csv escapes commas and quotes, and is never truncated', () => {
        const lines = toCsv(result).split('\n')
        assert.equal(lines.length, 3)
        assert.match(lines[2], /"o:GET:b,""x"""|"\/b,""x"""/)
    })
})
