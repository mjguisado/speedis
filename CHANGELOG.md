# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

### Changed

### Fixed

## [2.7.1] - 2026-12-17

### Variant analyzer: rank the tracked URLs by the requests a cache could save
A new read-only command line tool reads the data left in Redis by the Variant Tracker and lists the URLs ordered by the number of requests to the origin that a cache could save.

### Added
- New tool `tools/variant-analyzer.js` (executable, no extra dependencies). It reads the `vary:*` sorted sets and, for every URL, shows the responses seen, the distinct bodies, the share of the dominant body, the share of errors, the potential savings, what they represent over the traffic of that URL and over the total traffic, and whether the URL is already cached. The result is ordered by potential savings and is never cut.
- The potential savings of a URL are the repetitions of bodies already seen plus every `304 Not Modified`. Errors and the rest of the responses are not counted. It is an upper bound (it assumes an unlimited TTL), not a measure of load or time.
- The output ends with a `TOTAL` row and a summary: keys, responses by class (200 with body, 304, 4xx and 5xx, other), potential savings and the part that belongs to keys that are not cached yet. Available as table, `csv` or `json`.
- Filters applied before the totals and the percentages are computed: `--origin`, `--method` (default `GET,HEAD`), `--url` (regular expression on the path) and `--prefix` (literal key prefix). The scan is restricted to sorted sets (`SCAN ... TYPE zset`), and the origin and the method are resolved by Redis.
- The Redis to analyze is always explicit (`--redis` or `REDIS_URL`), since every origin can have its own Redis. The tool never writes to Redis.
- New documentation `doc/VariantAnalyzer.md` (usage, Redis requirements, the criterion, how every value and total is calculated with a worked example, and how to read the ranking), with references in `README.md` and `doc/Configuration.md`.
- Unit tests in `test/tools/variantAnalyzer.test.js`.

### Changed
- The sample origin `conf/origins/cache.json` now caches `/mocks/public/variants/constant/.*` (the mock does not send freshness information, so a BFF `setHeaders` action adds `Cache-Control: public, max-age=3600` to the origin response). It is still tracked by the Variant Tracker, so the tool can show an already cached URL.

