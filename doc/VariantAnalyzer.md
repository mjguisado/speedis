# variant-analyzer

Reads the data that the Speedis **Variant Tracker** leaves in Redis and lists
the URLs ordered by how many requests to the origin a cache could save.

It is **read-only** (`SCAN`, `ZRANGE ... WITHSCORES`, `EXISTS`) and independent
of the Speedis runtime: it is a single script, `tools/variant-analyzer.js`, and
the only contract is the Redis data format described below.

## Usage

The Redis to analyze is always given explicitly (each origin can have its own
Redis, and the tool does not read the Speedis configuration), either with
`--redis` or with the `REDIS_URL` variable, which avoids leaving a password in
the shell history. All the options use the long form (`--option value`).

```bash
# Everything in that Redis (GET and HEAD)
node tools/variant-analyzer.js --redis redis://localhost:6379

# Only the origin with id "cache", GET requests, URLs whose path matches /public/
node tools/variant-analyzer.js --redis redis://localhost:6379 --origin cache --method GET --url '/public/'

# Complete CSV, with the connection in a variable
REDIS_URL=redis://localhost:6379 node tools/variant-analyzer.js --origin cache --format csv > ranking.csv
```

The script is executable, so it can also be run as `./tools/variant-analyzer.js ...`.

| Option | Description |
|---|---|
| `--redis` | Redis that holds the data. Required, unless `REDIS_URL` is set |
| `--origin` | Only the origin with this `id` |
| `--method` | Methods to include, comma separated, or `all`. Default `GET,HEAD` |
| `--url` | Regular expression the path of the URL must match |
| `--prefix` | Literal prefix of the key, as it is stored after `vary:`. Advanced, not compatible with `--origin` |
| `--format` | `table` (default), `csv` or `json` |
| `--limit` | Rows shown in the table. By default all of them. `csv` and `json` are always complete |
| `--batch` | Keys read per round trip (default 200) |
| `--help` | Shows the help |

### Filters

All the filters are applied **before** the ranking is computed: the totals, the
potential savings and the percentages refer only to the selected keys.

A key looks like `vary:<originId>:<METHOD>:<path with / replaced by :>`.

- `--origin` (and `--method`, when it is a single method) are turned into a key
  prefix (`cache:` or `cache:GET:`) that Redis resolves in the `SCAN`, so the
  keys of other origins are never read. With several methods (the default
  `GET,HEAD`) the method is filtered after reading the key.
- `--url` is applied on the path rebuilt from the key, the one shown in the table
  (`/mocks/public/...`).
- `--prefix` is the literal text of the key after `vary:`, for cases the other
  options do not cover, for instance `cache:GET:mocks:public`. The glob characters
  it contains are escaped.

Notice that:

- The prefix of the origin (`"prefix": "/cache"` in its configuration) is **not**
  stored in Redis. What is stored is the origin `id`, and the path **without**
  the prefix.
- The origin `id` is only in the key when `includeOriginIdInCacheKey` is enabled
  (it is by default). Otherwise the key starts with the method, and `--origin`
  finds nothing.

## Input: the Variant Tracker data

For each cache key Speedis keeps a sorted set `vary:<cacheKey>`. Its members are
fingerprints and its scores are the number of responses seen with each one:

- 32 hexadecimal characters: MD5 of a `200` response **with body**.
- Three digits: the status code of any other response (`204`, `304`, `404`, `500`...).

## Redis requirements

- **One Redis per run.** The tool connects to the Redis given in `--redis`. The
  Variant Tracker and the cache of an origin use the same Redis, so the `CACHED`
  mark is only right if the connection points to the Redis (and the logical
  database, `redis://host:6379/2`) used by that origin. With `--origin` and the
  wrong Redis the list is simply empty.
- **Sharded databases (Redis Enterprise).** It uses a plain client, like Speedis, so
  it expects a single endpoint that routes the keys to the shards. It only runs
  single-key commands (`ZRANGE` and `EXISTS`), which do not depend on where the
  keys live. A database with the OSS Cluster API enabled would need a
  cluster-aware client, which the tool does not have.
- **Cost of the scan.** It uses `SCAN ... MATCH ... TYPE zset`: Redis returns only
  the sorted sets that match, but it still walks the whole keyspace, including
  the (bigger) cache entries. It is read-only and incremental, but on a big
  production database it is better to run it outside peak hours.

## Output

All the URLs, ordered by potential savings from highest to lowest. Nothing is cut.
The exact formulas are in [How the values are calculated](#how-the-values-are-calculated).

| Column | Meaning |
|---|---|
| `TOTAL` | Responses seen (all fingerprints) |
| `VARIANTS` | Distinct bodies |
| `DOMINANT` | Share of the most frequent body among the 200 responses with body. High: same content for everybody. Low with many variants: personalized or random |
| `ERRORS` | Share of 4xx and 5xx responses |
| `SAVINGS` | Potential savings: `(200 with body − distinct bodies) + 304`. Every distinct body needs one request to the origin, any repetition of it could have been served from a cache. Every 304 could have been answered by the cache with its own copy. Errors are not counted |
| `OF URL` | What the `SAVINGS` represent over the requests of **that URL**: `SAVINGS / TOTAL`. How much of the traffic of the URL could be served by a cache |
| `OF TOTAL` | What the `SAVINGS` of the URL represent over **all** the responses of the selected keys: `SAVINGS / sum of TOTAL`. The URL's share of the traffic that a cache could serve |
| `CACHED` | `yes` if the cache key already exists in Redis |

### Totals

At the end of the table there is a `TOTAL` row under the same columns and a summary:

```
Keys                      4 (1 already cached, 1 filtered out)
Responses                 1393
  200 with body           1330 (45 distinct bodies)
  304 Not Modified        60
  4xx and 5xx             3 (0.2%)
  other                   0
Potential savings         1345 requests (96.6% of all the responses)
  in keys not cached yet  1146 requests
```

- They add up the selected keys (after the filters), and **all** of them even when
  `--limit` hides some rows.
- `Potential savings in keys not cached yet` leaves out the keys marked as `CACHED`,
  which is the margin that is still open.
- `other` groups the responses that are neither 200 with body, 304 nor 4xx/5xx
  (204, 201, 3xx, 200 without body...).
- The `json` output includes them in the `totals` object. The `csv` output has only
  the rows, so that it can be loaded as it is.

## How the values are calculated

### The criterion

The data of the tracker is a counter per response that the client receives. The
tool does not try to find out whether each response was produced by the origin or
by the Speedis cache, and it applies this criterion by convention:

- A response **with a body that repeats** a body already seen in that URL is a
  response a cache serves cheaply. The first time each distinct body appears is
  not counted: it is the request that has to reach the origin.
- A **304 Not Modified** is also a response a cache serves cheaply, **whoever
  generated it, the origin or Speedis itself**. All the 304 count.
- Errors and any other response are **not** counted: a cache would not normally
  store them.

The potential savings are the number of responses that meet the first two points.

### 1. What is read

For every key `vary:<cacheKey>` the tool reads the whole sorted set with its
scores (`ZRANGE 0 -1 WITHSCORES`). A member is a **fingerprint** and its score is
the number of responses seen with it. Each member is classified by its shape:

| Fingerprint | Class | Used as |
|---|---|---|
| 32 hexadecimal characters | 200 with body (MD5 of the body) | `bodyTotal`, `bodyVariants`, `dominantShare`, savings |
| Three digits `>= 400` | Error (4xx, 5xx) | `errors` |
| `304` | Not Modified | `notModified`, savings |
| Any other three digits (`200` without body, `201`, `204`, `3xx`...) | Other | `other` |
| Anything else | Unknown | `other` |

It also runs `EXISTS <cacheKey>` to know whether that URL already has an entry in
the cache (`cached`).

### 2. Values of each key (one row)

Let `score(m)` be the score of the member `m`.

| Value | Column | Formula |
|---|---|---|
| `total` | `TOTAL` | Sum of the scores of **all** the members |
| `bodyTotal` | | Sum of the scores of the members that are a body (200 with body) |
| `bodyVariants` | `VARIANTS` | Number of members that are a body, that is, of **distinct** bodies |
| `dominantShare` | `DOMINANT` | `max(score of a body) / bodyTotal`. `0` if there are no bodies |
| `errors` | | Sum of the scores of the members with status `>= 400` |
| `errorShare` | `ERRORS` | `errors / total` |
| `notModified` | | Score of the member `304` |
| `other` | | Sum of the scores of the rest of the members |
| `potentialSavings` | `SAVINGS` | `max(0, bodyTotal − bodyVariants) + notModified` |
| `urlShare` | `OF URL` | `potentialSavings / total`. `0` if `total` is `0` |

The classes do not overlap, so `total = bodyTotal + notModified + errors + other`.

**Why `potentialSavings` is that.** It answers: *if this URL had been cached, how many
requests to the origin would have been avoided?* It is the sum of two parts:

- **`bodyTotal − bodyVariants`**: each distinct body had to be obtained from the
  origin once, and every other response with that same body could have been served
  by the cache. A URL that always returns the same body (`bodyVariants = 1`) saves
  all its requests but one. One that returns a different body every time
  (`bodyVariants = bodyTotal`) saves none.
- **`notModified`**: every 304 is counted, whether it was generated by the origin
  or by Speedis. Once the URL is cached, the cache answers the conditional requests
  with its own copy, so none of them would need to reach the origin.

Errors and the other responses are **not** counted: a cache would not normally
store them, so they would still reach the origin.

### 3. Order and share of the total traffic

The rows are ordered by `potentialSavings` from highest to lowest. Ties are broken
by `total` (highest first) and then by the key.

`OF URL` is the share of the traffic of **that URL** that a cache could serve:

```
urlShare(row) = potentialSavings of the row / total of the row
```

`OF TOTAL` says how much of **all the traffic** of the selected keys is the traffic
of that URL that a cache could serve:

```
trafficShare(row) = potentialSavings of the row / sum of total of all the rows
```

It is `0` if there is no traffic. The rows do not add up to `100%`: the
distance to `100%` is the traffic that a cache could not serve (the first
appearance of each body, the errors and the rest of the responses).

### 4. Totals

All the totals are computed over the keys that pass the filters (`--origin`,
`--method`, `--url`, `--prefix`), **including those hidden by `--limit`**. The keys
left out by the filters are only counted in `filtered out`.

| Line | Formula |
|---|---|
| `Keys` | Number of rows. `already cached`: rows with `cached = yes` |
| `Responses` | Sum of `total` of the rows |
| `200 with body` | Sum of `bodyTotal`. Between brackets, the sum of `bodyVariants` |
| `304 Not Modified` | Sum of `notModified` |
| `4xx and 5xx` | Sum of `errors`. Between brackets, `sum(errors) / sum(total)` |
| `other` | Sum of `other` |
| `Potential savings` | Sum of `potentialSavings`. Between brackets, `sum(potentialSavings) / sum(total)`: the share of all the responses that a cache could serve |
| `in keys not cached yet` | Sum of `potentialSavings` only of the rows with `cached = no`: what is still open |

The `TOTAL` row of the table is built from the same numbers: `TOTAL` is the sum of
`total`, `VARIANTS` the sum of `bodyVariants`, `SAVINGS` the sum of
`potentialSavings`, and `OF URL` and `OF TOTAL` are both `sum(potentialSavings) /
sum(total)`, the same percentage as in the summary: for the whole selection the
"traffic of the URL" and the "total traffic" are the same. Two details:

- `ERRORS` in that row is the **global** share (`sum(errors) / sum(total)`), not
  the average of the percentages of the rows. A URL with 10 requests weighs less
  than one with 10,000.
- `VARIANTS` adds the distinct bodies **of each key**. The same body served by two
  URLs counts twice, because each URL would be cached separately. `DOMINANT` is
  left blank, as it does not add up.

### 5. Worked example

Four keys of the same Redis (a `POST` key is also there and is left out by the
default `--method GET,HEAD`). Their sorted sets:

| Key | Members (fingerprint → score) |
|---|---|
| `constant/1` | body A → 1000 |
| `api/items` (already cached) | body B → 200, `500` → 3 |
| `periodic/1` | body C → 30, body D → 30, body E → 30, `304` → 60 |
| `random/1` | 40 different bodies → 1 each |

| Key | total | bodyTotal | bodyVariants | dominant | errors | 304 | savings |
|---|---|---|---|---|---|---|---|
| `constant/1` | 1000 | 1000 | 1 | 100.0% | 0 (0.0%) | 0 | 1000 − 1 = **999** |
| `api/items` | 203 | 200 | 1 | 100.0% | 3 (1.5%) | 0 | 200 − 1 = **199** |
| `periodic/1` | 150 | 90 | 3 | 33.3% | 0 (0.0%) | 60 | (90 − 3) + 60 = **147** |
| `random/1` | 40 | 40 | 40 | 2.5% | 0 (0.0%) | 0 | 40 − 40 = **0** |

The total traffic is `1000 + 203 + 150 + 40 = 1393` responses, and the sum of the
savings is `999 + 199 + 147 + 0 = 1345`.

- `OF URL` is the savings of each key over **its own** `total`: `999/1000 = 99.9%`,
  `199/203 = 98.0%`, `147/150 = 98.0%` and `0/40 = 0.0%`.
- `OF TOTAL` is the savings of each key over those `1393`: `999/1393 = 71.7%`,
  `199/1393 = 14.3%`, `147/1393 = 10.6%` and `0/1393 = 0.0%`.

Totals:

| Line | Calculation | Result |
|---|---|---|
| Keys | 4 rows, 1 with `cached`, 1 filtered out (`POST`) | `4 (1 already cached, 1 filtered out)` |
| Responses | 1000 + 203 + 150 + 40 | `1393` |
| 200 with body | 1000 + 200 + 90 + 40; bodies 1 + 1 + 3 + 40 | `1330 (45 distinct bodies)` |
| 304 | 0 + 0 + 60 + 0 | `60` |
| 4xx and 5xx | 3; `3 / 1393` | `3 (0.2%)` |
| Potential savings | `1345 / 1393` | `1345 requests (96.6%)` |
| in keys not cached yet | 1345 − 199 (`api/items` is cached) | `1146 requests` |

### 6. JSON output

The `json` format contains the same values with these names: for each entry of
`rows`, `total`, `bodyTotal`, `bodyVariants`, `dominantShare`, `errors`,
`errorShare`, `notModified`, `other`, `potentialSavings`, `urlShare`, `trafficShare`,
`cached`, plus `cacheKey`, `origin`, `method` and `path`. The object `totals`
holds `keys`, `cachedKeys`, `skipped`, `total`, `bodyTotal`, `bodyVariants`,
`notModified`, `errors`, `errorShare`, `other`, `potentialSavings`,
`savingsShare` and `uncachedSavings`. The shares are numbers between 0 and 1.

### 7. What the numbers are not

- `potentialSavings` is an **upper bound**: it is what a cache with an unlimited
  TTL would save. If a body comes back after having changed (A, B, A) the cache
  would have had to ask for A again, and the formula counts it as a repetition.
- It is not a measure of load or time: every request weighs the same, whatever
  it costs the origin.
- It does not tell whether the content may be shared. Few variants with a
  dominant body suggest it, but the same numbers also appear in content that
  depends on the user.

## Reading the ranking

- `SAVINGS` is an **upper bound** (it assumes an unlimited TTL). It orders the
  URLs, but it is not the real saving.
- Few variants with a clear dominant body are good candidates. Few variants with
  similar shares may be per-user content: check them before caching. Telling
  them apart from content that changes over time needs timestamps, which the
  tracker does not store yet.
- The tracker counts the responses seen by the client, including the ones served
  from the cache. A URL already cached (`CACHED = yes`) shows demand, not load on
  the origin.
- If a sorted set reached `maxVariants`, its savings are a minimum.
- Every 304 is counted as a response served cheaply, whoever generated it (the
  origin or Speedis). See [The criterion](#the-criterion).
- The marks `CACHED` and the line `in keys not cached yet` exist for a simpler
  reason: a URL that is already cached shows demand that is already being used,
  not an opportunity that is still open.
- The URL is rebuilt from the cache key (`/` was replaced by `:`), so it is
  best-effort. Query strings and keys with a body fingerprint or user id may look
  odd. The `csv` and `json` outputs include the exact `cacheKey`.

## Tests

```bash
node --test test/tools/variantAnalyzer.test.js
```
