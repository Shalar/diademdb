# Changelog

## 0.1.2

- First release published from GitHub Actions with npm trusted publishing (provenance attached).
- The design notes are now docs/DESIGN.md, organised by topic. No code changes.

## 0.1.1

First public release on npmjs.

- `publishConfig` no longer points at a private registry; the package is published with `access: public`.
- `prepublishOnly` runs the full check (typecheck, lint, unit tests, build).
- Adds this changelog, an install section, homepage and issue links, and a release workflow using npm trusted publishing.

## 0.1.0

- `DatabaseConnector`: `connect()` with retries, `checkHealth()`, `verify()` with a typed per-check report, `migrate()` and `rollback()` per dialect with a cross-process migration lock.
- Connection URL parsing, driver loading, typed errors and password redaction.
- Offline migration generator (`@diademwom/db/generator`) and the `diadem-db-generate` CLI.
- Tested on PostgreSQL 15, MariaDB 10.11 and SQLite.
