# Decisions

## 2026-11-23: Build a thin MikroORM `DatabaseConnector`

An earlier Drizzle-based "dialect-lowering compiler" scaffold (an EF Core-style builder, IR and validation) was dropped. Finishing it would have meant building a dialect-agnostic runtime, relations, hydration and migration lowering, which is most of an ORM. MikroORM already provides these across PostgreSQL, MariaDB and SQLite. The scaffold was never committed, and the directory was cleared for a fresh start.

Baseline:

- **MikroORM 7.2.8, pinned.** It is the newest release at least two weeks old (latest was 7.2.11, released 2026-11-20).
- **ESM-only, Node >= 22.17.** Every `@mikro-orm/*` v7 package is `"type": "module"` and declares `engines: node >= 22.17.0`.
- **Exact-version peers.** v7 drivers peer-depend on `@mikro-orm/core` at an exact version. All `@mikro-orm/*` dev dependencies are therefore pinned to one version, and the peer ranges start at it. `test/unit/package-manifest.test.ts` enforces this.
- **MariaDB only.** `mysql://` is an alias that selects the MariaDB driver. `verify()` fails the version check when the server is real MySQL.
- **Drivers bundle their native clients.** The drivers ship `pg`, `mysql2` and `better-sqlite3`, so "missing driver" errors name `@mikro-orm/<driver>`.

## 2026-11-23: Spike result, offline migration generation

**Question:** does MikroORM's migration generator need a live Postgres or MariaDB?

**Answer: no, provided a snapshot file exists.**

- `Migrator.create()` checks `hasSnapshot()`. When the snapshot exists, it calls only `initPaths()` and diffs the entity metadata against the snapshot, without connecting.
- Without a snapshot, it calls `init()`, which runs `ensureDatabase()` and needs a live database.
- Seeding an empty snapshot, `{"namespaces":[],"tables":[],"views":[],"nativeEnums":{}}`, makes even the *first* migration offline.

**How it was verified:** ran against a closed TCP port (`127.0.0.1:1`) for Postgres and MariaDB, and a nonexistent directory for SQLite. Each dialect generated an initial migration, then an `add column` diff migration. `orm.isConnected()` stayed `false` throughout.

Generated DDL for the same entity: uuid PK, string, json, datetime, boolean.

| Dialect | uuid | json | datetime | boolean |
|---|---|---|---|---|
| PostgreSQL | `uuid` | `jsonb` | `timestamptz` | `boolean` |
| MariaDB | `varchar(36)` | `json` | `datetime` (**no fractional seconds**) | `tinyint(1)` |
| SQLite | `text` | `json` | `datetime` | `integer` |

### Consequences

1. **Generator uses the sync `new MikroORM({...})` constructor.** It never connects. A dummy `dbName` and a fixed `snapshotName: '.snapshot'` are used, because the default `.snapshot-<dbName>` differs between environments.
2. **`emit: 'js'` emits CommonJS** (`require`/`exports`), which breaks in `"type": "module"` apps. `emit: 'ts'` emits ESM with TypeScript-only syntax. We ship our own `IMigrationGenerator`, passed via `migrations.generator`, which emits plain **ESM JavaScript**.
3. **The timestamp comes from `new Date()` inside each `generate()` call.** The class name, the `name` field and the file name can therefore differ per dialect and from each other. Our generator takes one shared timestamp so all three dialects get identical names.
4. **Atomic "all three or none".**
   - Generate into a staging copy of each dialect folder, with the existing snapshot copied in.
   - Commit by `rename` only if every dialect succeeds.
   - If every diff is empty, report "no changes". If the dialects disagree on emptiness, that is an error.
5. **Runtime `migrate()` sets `snapshotOnMigrate: false`.** Otherwise `up()` rewrites the snapshot inside the app's migrations folder.
6. **MariaDB `datetime` defaults to second precision.** Use `length: 3` on datetime properties where millisecond round-trips matter.

## 2026-11-23: Tooling

- **TypeScript 6.0.3, not 7.x.** typescript-eslint 8.72.1 supports `typescript <6.1`. TS 6 defaults `types` to `[]`, so `tsconfig.json` sets `"types": ["node"]`.
- **Two tsconfigs.**
  - `tsconfig.json` type-checks `src/`, `test/` and the config files, so compile-time assertions in tests are enforced by `npm run typecheck`. The earlier scaffold silently skipped them.
  - `tsconfig.build.json` covers `src/` only and is used by tsup for declarations.
- **Integration databases via docker compose in CI too, not service containers.** Service containers can't mount the repo's init scripts, which create the read-only users the permission tests need. One compose file keeps local runs and CI identical.
- **`publishConfig.registry` points at local Verdaccio**, so an accidental `npm publish` can't reach the public registry.

## 2026-11-23: Phase 2 (URLs, drivers, errors, redaction)

- **Query parameters are parsed by us or rejected.**
  - MikroORM takes only host, port, user, password, database and `?schema` from `clientUrl`, and silently drops everything else. `postgres://…?sslmode=require` would therefore connect *without TLS*.
  - The parser accepts `sslmode` (`disable`, `require`, `verify-full`) for Postgres and MariaDB, plus `schema` for Postgres. It rejects every other parameter.
  - Parsed parameters are stripped from the `clientUrl` handed to MikroORM. Phase 3 maps `tls` to each driver's `ssl` option.
  - `verify-ca` and libpq's `prefer`/`allow` are rejected: Node's TLS can't express them faithfully.
- **SQLite URL grammar:**
  - `sqlite::memory:` is in-memory.
  - `sqlite:rel/path.db` resolves against a base directory, which defaults to the working directory.
  - `sqlite:/abs.db` and `sqlite:///abs.db` are absolute.
  - `sqlite://name` is rejected as ambiguous, and SQLite URLs take no query parameters or fragments.
- **Errors never echo the URL.** Parse errors name the scheme or problem only.
  - An unsupported parameter's *name* is shown only if it looks like an identifier and doesn't contain the password. A credential pasted into the query string must not leak.
  - `new URL()`'s own error text is never surfaced.
- **Causes are sanitized copies.** `SecretRedactor.sanitize()` produces a `SanitizedError` that keeps only the name, message, `code`, stack and cause chain (depth ≤ 5), all redacted. Raw driver errors can carry config objects with passwords, so they're never attached. `AggregateError`s, which `pg` raises when every resolved address fails, are flattened into the message.
- **Redaction has two layers.** Known secrets are replaced in raw, percent-encoded and decoded forms. On top of that, any `scheme://user:password@` is masked even when the password isn't known.
- **Driver loading uses dynamic `import()` with typed failure modes:**
  - Package absent: `DatabaseDriverMissingError`, with `npm install <pkg>@<core version>`, because v7 needs exact version matches.
  - A dependency of the driver absent, a native binding broken (hint: `npm rebuild better-sqlite3`), or the expected export missing because of version skew: `DatabaseDriverLoadError`.
- **Testing a missing package needs a real child `node` process.** Vitest rewrites dynamic imports and falls back to the project's `node_modules`, so in-process "missing package" probes always resolve.
- **Open for Phase 3:** confirm that IPv6 hosts in bracket form (`[::1]`) survive MikroORM's `clientUrl` handling for `pg` and `mysql2`.
