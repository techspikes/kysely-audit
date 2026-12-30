# Changelog

All notable changes to this project will be documented in this file.

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.1] - 2026-12-30

### Changed

- Consolidate database setup guidance in the README and link to Kysely's dialect setup documentation.

### Security

- Update the transitive development dependency `minimatch` to address [CVE-2026-162207](https://github.com/advisories/GHSA-p9q2-3w37-w9wr).

## [1.1.0] - 2026-12-30

### Added

- Support SQL Server primary-key discovery with `discoverAuditTables()` and document SQL Server auditing through `wrapDialect()`.

### Changed

- Clarify UUID key configuration and add captions that identify the audit log fields described by each table in the README.

## [1.0.1] - 2026-12-13

### Changed

- Bump the package version for npm publication through GitHub Actions.

## [1.0.0] - 2026-12-13

### Added

- Add read-scope auditing through `createAudit().wrapDialect()`. Record returned keys, infer candidate scope from supported query predicates, and flag unresolved scope and opaque reads.
- Aggregate observations in 15-minute UTC windows by default and flush the final window with `audit.close()`.
- Add detailed events for individual executions and stream observations, with execution IDs and optional OpenTelemetry trace correlation.
- Support integer and string keys, native UUID keys on PostgreSQL and PGlite, and hyphenated, hex, and ShortUUID text formats. Record ASCII bounds for returned ShortUUIDs.
- Discover single-column primary keys with `discoverAuditTables()` on PostgreSQL, PGlite, MySQL, and SQLite 3.37 or later.
- Write newline-delimited JSON audit events by default and support independent callbacks for event delivery and error reporting.
