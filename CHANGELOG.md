# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

### Changed

### Fixed

## [2.7.0] - 2026-12-16

### Variant Tracker: bounded counters, status-code fingerprints and prefix-free URL patterns
Several improvements to the Variant Tracker, plus a change in how URL patterns are evaluated that affects the cache and the Variant Tracker.

### Added
- New optional `ttl` setting in `variantsTracker`: seconds a `vary:<key>` sorted set is kept without receiving a new tracked response. The expiration is renewed on every tracked response. When not set, the counters never expire.
- New optional `maxVariants` setting in `variantsTracker`: maximum number of members (variants) each `vary:<key>` sorted set can hold. When exceeded, the variants with the lowest counters are discarded. It limits the size of each sorted set, not the number of `vary:*` keys. When not set, there is no limit.
- New `zremrangebyrank` command supported by the Redis circuit breaker.
- JSON normalization in the Variant Tracker now applies to any `+json` content type (`application/problem+json`, `application/vnd.api+json`...), not only to `application/json`.
- Mock services to try the Variant Tracker: `/mocks/public/variants/constant/:id` (always the same response), `/mocks/public/variants/random/:id` (a different response every time) and `/mocks/public/variants/periodic/:id?period=N` (the same response during N seconds, with support for conditional GET: `If-None-Match` and `If-Modified-Since`).
- New Artillery scenario `3rparties/artillery/variant-tracker.yml` to exercise those services, and a new section in `doc/Configuration.md` explaining how URL patterns are evaluated.

### Changed
- **Behavior change:** the `urlPattern` of the `cache.cacheables` and the `variantsTracker.urlPatterns` are now tested against the request path **without the origin `prefix`** (query string included), like the BFF `urlPattern` already was. The prefix is only used to select the origin. Patterns that included the prefix or anchored on it (e.g. `^/cache/api/users/`) must be updated (`^/api/users/`). Patterns that do not mention the prefix and are not anchored keep working.
- The Variant Tracker fingerprint of a response is now: the MD5 of the body for a `200` response with body; the status code (`200`, `204`, `304`, `404`, `500`...) for any other response. Now every response of a tracked URL is counted, so the score of a status code member shows how many times a URL returned it (for instance, a URL failing systematically). The members of previously stored counters (MD5 hashes) are still valid. Note that `ZCARD` now also counts the members that are status codes.
- The Variant Tracker no longer overwrites the `ETag` header of the responses. The previous value was never stored by the cache, so conditional requests using it could never be validated.
- The sample origin `conf/origins/cache.json` tracks the new mock services (which are not cacheable) and sets `ttl: 3600` and `maxVariants: 20` for the Variant Tracker.

### Fixed
- Counters are no longer written to `vary:undefined` when the request has no cache key (cache disabled, or a hook answered before the key was generated). The key is built from the origin id, the method and the path, with the query parameters sorted.
- Error responses whose message changes on every request (e.g. those that include the request id) no longer create a new variant each time.
- The Variant Tracker no longer logs a warning for responses without body (`204`, `304`...) nor an error when parsing an empty JSON body.

