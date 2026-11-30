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
- **`publishConfig.registry` points at a private Verdaccio** (changed from the original `http://localhost:4873/` placeholder), so an accidental `npm publish` can't reach the public registry. (Superseded on 2026-11-29: the package is now public on npmjs.)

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

## 2026-11-23: Phase 3 (`connect`, retries, `checkHealth`)

Failure shapes recorded with MikroORM 7.2.8 against Postgres 15.20 and MariaDB 10.11.19, then encoded in `ConnectionFailureClassifier`:

| Case | Postgres (`pg`) | MariaDB (`mysql2`) | Kind / retried? |
|---|---|---|---|
| Wrong password | `28P01` | `ER_ACCESS_DENIED_ERROR` (1045) | `authentication` / no |
| Unknown database | `3D000` | `ER_BAD_DB_ERROR`, or `ER_DBACCESS_DENIED_ERROR` without grants | `databaseNotFound` / no |
| Closed port | `ECONNREFUSED` | `ECONNREFUSED` | `unreachable` / yes |
| Bad host | `ENOTFOUND` | `ENOTFOUND` | `unreachable` / yes (compose DNS can lag) |
| Socket dropped | "Connection terminated unexpectedly" | `PROTOCOL_CONNECTION_LOST` | `unreachable` / yes |
| TLS required, server has none | "The server does not support SSL connections" (no code) | `HANDSHAKE_NO_SSL_SUPPORT` | `tls` / no |
| SQLite directory missing | `TypeError` "Cannot open database because the directory does not exist" | | `sqliteFile` / no |

Findings that changed the design:

- **`ensureDatabase` defaults to `true` and silently creates a missing database on connect.** Against our superuser test login, `postgres://…/nope_db` "succeeded" by creating `nope_db`. A URL typo in production would become a new, empty database. `connect()` defaults it to `false`; callers can opt in through `orm`. A test asserts the database isn't created.
- **With `ensureDatabase: false`, `orm.connect()` doesn't throw for an unreachable server**, because the pool is lazy. The failure only surfaces from `orm.checkConnection()`, which returns `{ ok: false, error }` with the raw driver error. `connect()` treats `ok: false` as the failure.
- **MikroORM passes IPv6 bracket hosts to the drivers unchanged.** `[::1]` produced `ENOTFOUND [::1]`. We pass `host` explicitly with the brackets removed.
- **MikroORM prefers `MIKRO_ORM_*` env vars over values it derives from `clientUrl`.** We set `host`, `port` (defaulting to 5432/3306), `user`, `password`, `dbName` and `schema` explicitly, and a test sets hostile env vars to prove they're ignored.
- **TLS is mapped explicitly:**
  - `pg`: `ssl: false`, `{ rejectUnauthorized: false }` or `{ rejectUnauthorized: true }`.
  - `mysql2`: no `ssl` for `disable`, otherwise the same objects.
  - The URL's setting wins over caller `driverOptions`.
  - Only the "server has no TLS" path is exercised by tests; certificate verification needs a TLS-enabled server, which the test containers don't have.
- **Connect timeout:** default 10 s per attempt, as `pg` `connectionTimeoutMillis` and `mysql2` `connectTimeout`. `pg` has no connect timeout by default, so a black-holed host would hang forever.
- **Sockets close asynchronously after `orm.close()`.** Handle counts taken immediately over-report. Tests poll until they settle (`test/support/open-handles.ts`).
- **Force-closing with a stalled query in flight:** `mysql2`/Kysely re-throw the query's "Connection lost" from `orm.close()`. That's MikroORM's behaviour and outside this package. `checkHealth()` itself never throws.
- **MikroORM's `debug` logging masks passwords itself.** A test guards this.
- **SQLite and retries:** missing-directory and not-a-database errors aren't retried, since they won't clear by themselves. `SQLITE_BUSY` is. There's no SQLite equivalent of "server not up yet", so the retry-success test runs on Postgres and MariaDB only.

Test technique: `test/support/tcp-proxy.ts` sits in front of the real containers and can forward, drop or stall connections. It simulates a database that appears late, a server dropping connections (to count attempts), and a hung server (for health timeouts), without stopping containers.

## 2026-11-23: Phase 4 (`verify()`)

- **Check order and skipping:**
  - The order is connection → credentials → serverVersion → permissions → json.
  - A check is `skipped` only when an earlier failure makes it impossible: no connection, failed authentication, or no scratch table.
  - A failed version check doesn't skip permissions or JSON. They're independent, and a setup screen should show everything that's wrong at once.
  - SQLite's credentials check is always `notApplicable`, which is distinct from `skipped`.
- **Mapping connection failures to checks:**
  - `authentication` means the server was reached, so connection `passed` and credentials `failed`.
  - Every other kind fails the connection check: `unreachable`, `timeout`, `tls`, `databaseNotFound`, `sqliteFile`, `driver`, and `configuration` (an invalid URL).
  - `databaseNotFound` counts as a connection failure because the *database* can't be reached, even though the server accepted the login.
- **Nothing expected is thrown.** Invalid URLs, unsupported schemes and missing drivers all come back in the report. Only programmer errors throw `RangeError`: an unparseable `minimumVersion` such as `"latest"` or `">=15"`, or a non-positive timeout.
- **Version probes:**
  - Postgres: `current_setting('server_version')`, e.g. `15.20 (Debian …)`.
  - MariaDB: `version()`, e.g. `10.11.19-MariaDB-ubu2204`.
  - SQLite: `sqlite_version()`.
  - A `mariadb`/`mysql` URL whose server version lacks the `MariaDB` marker is real MySQL and fails: its version numbers aren't comparable, and it isn't a supported target.
  - Minimums are compared component-wise. A caller may set them higher or lower.
- **Scratch table:**
  - The table is `diadem_verify_<12 hex>`, created with a JSON column (`jsonb`, `json` or `json`), then dropped.
  - The drop always runs once the table exists, even if the JSON step throws. A test injects that failure through `VerifierHooks`, an internal seam, and asserts no `diadem_verify_%` table remains.
  - If the drop itself fails, permissions fails and the message names the table to remove.
  - "Permission denied" is recognised as `42501` (pg), `ER_TABLEACCESS_DENIED_ERROR` (mysql2) or `SQLITE_READONLY`.
- **JSON round trip:**
  - The sample includes non-ASCII text (`Grüße ✓ 日本語`), floats, integers, booleans, null and nesting.
  - Postgres returns parsed `jsonb`. MariaDB's JSON is LONGTEXT and returns text, as does SQLite. Text results are `JSON.parse`d and compared with `isDeepStrictEqual`, so jsonb key reordering doesn't matter.
- **Test fixtures for permission failures:** each server's read-only user, plus a `chmod 0444` SQLite file. SQLite silently opens unwritable files read-only, then `create table` fails with `SQLITE_READONLY`. That test is skipped under root, which ignores file modes.
- **Default minimums can't be tested against older servers in CI.** "Below the default minimum" is covered by unit tests of `evaluateServerVersion` with real version strings (Postgres 14.13, MariaDB 10.6.21, SQLite 3.34.1, MySQL 8.4.3). The integration tests cover a caller's higher and lower minimums against live servers.

## 2026-11-23: Phase 5 (`migrate()`)

- **API:**
  - `migrate(orm, { basePath })` reads `<basePath>/<dialect>/`.
  - `migrate(orm, { migrationsList: { [dialect]: [...] } })` serves apps bundled into one file, which can't discover migration files at runtime.
  - It returns `{ dialect, applied: string[], source }`.
  - The dialect comes from `connect()`'s registry, or from the driver class for ORMs created elsewhere.
- **The Migrator's options are overridden for one run, then restored.** The Migrator copies `config.get('migrations')` in its constructor, so the runner sets path, glob and flags, constructs `new Migrator(orm.em.fork())`, and immediately restores the app's config. A test asserts the config is unchanged afterwards. No `Migrator` extension needs registering.
- **No snapshots at runtime.** `snapshot: false` and `snapshotOnMigrate: false` are set, so `up()` never writes `.snapshot.json` into the app's folder. A test asserts the folder contents are unchanged.
- **One transaction per migration (`allOrNothing: false`)**, verified against MariaDB 10.11 with MikroORM's default `allOrNothing: true`:
  - Postgres and SQLite roll back the *whole batch* when a later migration fails.
  - MariaDB commits DDL implicitly, so the earlier migration stays applied **and recorded**.
  - The dialects would therefore disagree. With per-migration transactions, all three keep every migration before the failure applied and recorded, and the failing one isn't recorded. On MariaDB a failing migration's DDL may still be partially applied, which is inherent to MySQL-family DDL.
- **Naming the failed migration:** the runner records the name from the Migrator's `migrating` event and clears it on `migrated`. Whatever's set when `up()` throws is the failed migration and goes into `DatabaseMigrationError.migrationName`. A missing folder or a bad `migrationsList` gives `migrationName: undefined` and says where it looked.
- **Migration files are ESM `.js`.** Each `import`s `@mikro-orm/migrations`, so it must sit somewhere that package resolves from, i.e. inside the app. Tests therefore create temporary migration folders under the git-ignored `test/.tmp/`, not `/tmp`. From `/tmp` the import failed, which conveniently showed that the runner reports even that as a typed error naming the migration.
- **Fresh databases per test:** `diadem_t_<random>` on Postgres and MariaDB (the MariaDB test user may create `diadem_%` databases, per `test/docker/mariadb-init.sql`), or a temp SQLite file. They're dropped in `afterEach`, and a check after the suite found none left behind.

## 2026-11-23: Phase 6 (migration generator)

- **Surface:**
  - The programmatic `MigrationGenerator` and `runGenerateCli()` live in a separate `@diadem/db/generator` entry point, so apps never load dev tooling at runtime.
  - The `diadem-db-generate` bin wraps `runGenerateCli()`: `--entities <module> --path <migrations> [--name <label>]`.
  - The entities module must export an array as `entities` or as its default export.
  - Entities must be classes or schemas, because the synchronous `new MikroORM()` used for offline generation can't do folder discovery.
  - TypeScript entity modules need compiling first, or a TS loader.
- **Offline, as the Phase 0 spike established.** Each dialect gets a sync `new MikroORM({ driver, dbName: placeholder, extensions: [Migrator] })` that never connects. `Migrator.create()` diffs entities against `<dialect>/.snapshot.json`, with an empty snapshot seeded when none exists. No database is involved at any point, and none of the generator tests start one. Only the apply-through-`migrate()` tests use databases.
- **ESM output and identical names.** A custom `IMigrationGenerator`, returned by `esmMigrationGeneratorFor(className)`, overrides `generate()`. It writes `<ClassName>.js` as plain ESM under one class name built from a shared timestamp, so file name, class name and the migration's `name` match across all three dialects.
- **Atomic "all three or none":**
  - Each dialect is generated into `<basePath>/.diadem-staging-*/<dialect>/`, inside `basePath` so the renames stay on one filesystem.
  - Files are moved into place only after all three succeed.
  - If a move fails part-way, moved migrations are deleted, replaced snapshots are restored from backups, newly created dialect folders are removed, and `MigrationGenerationError` says nothing was changed.
  - The staging folder is always deleted.
  - Two tests prove it: one dialect's driver missing, and a read-only `sqlite/` folder making the *last* commit step fail. Both compare the full folder tree before and after.
- **Changed from the original plan: dialects that disagree aren't an error.** A change can legitimately need SQL on some dialects only. A longer `varchar` alters the column on Postgres and MariaDB but is `text` either way on SQLite. The unaffected dialect gets a **no-op migration** (empty `up()`) with its snapshot left untouched, so every dialect folder lists the same migrations and `migrate()` stays in step. Only when *no* dialect has changes does the generator report `noChanges` and write nothing.
- **Timestamp clashes** are rejected because migrations run in file-name order. The check runs only when there's something to write. Running it first wrongly rejected a no-change run within the same second as the previous migration, which a regression test now covers.
- **Packaging:** with two library entry points, tsup without code splitting gave each entry its own copy of the error classes, so `instanceof DatabaseError` failed across them. Splitting is enabled for the library entries, and the bin is built separately with a shebang banner.
- **End to end:** generated migrations for v1 → v2 → v3 entities apply through `migrate()` on fresh Postgres, MariaDB and SQLite databases, keeping data. Afterwards `schema.getUpdateSchemaSQL()` with the v3 entities is empty on all three, so the generated history reproduces the entity schema exactly.

## 2026-11-23: Phase 7 (hardening and packaging)

- **Secret sweep** (`test/integration/secret-sweep.test.ts`):
  - A real login per server whose password needs percent-encoding (`p@ss:w/rd%#?&é$x`) goes through every public path: successful connect (with MikroORM `debug` logging captured), verify (valid, unreachable, missing database, higher minimum), connect failures (unreachable, missing database, TLS required, the password pasted as a query parameter), an unhealthy health check, and a migration whose error message embeds the full URL.
  - Each output's message, stack, own properties and cause chain are checked for the raw, encoded and double-encoded password.
  - The detector was confirmed by a throwaway copy of the test with a deliberate canary leak, which failed on both dialects.
  - This also proves special-character passwords authenticate end to end, from URL parser to explicit driver `password`.
- **Packaging, checked from an `npm pack` tarball** installed into a fresh consumer project outside the repo, with *only* `@mikro-orm/{core,sql,migrations,sqlite}`:
  - generate, verify, connect, migrate, ORM save/read and health all work;
  - a Postgres URL raises `DatabaseDriverMissingError` with the exact install command;
  - `verify()` reports it as `connection: failed (driver)`;
  - the `diadem-db-generate` bin is linked and runs;
  - the tarball holds 13 files (73 kB): `dist/`, README and `package.json`.
- **The generator takes `dialects` / `--dialects`.** The smoke test showed generation needs every target dialect's driver. That's right for `@diadem` apps, which support all three (drivers as devDependencies). An app that deliberately supports fewer can pass a subset, and the missing-driver error now says so.
- **Types:**
  - Our `.d.ts` files type-check cleanly in a strict consumer with `skipLibCheck: false`.
  - MikroORM 7.2.8's own `EntitySerializer.d.ts` fails under `exactOptionalPropertyTypes` without `skipLibCheck`. A bare `import type { MikroORM } from '@mikro-orm/core'` reproduces it, so this is upstream. Apps using `exactOptionalPropertyTypes` need `skipLibCheck: true`, which this repo also uses.
- **Not done:**
  - **Verdaccio:** 0.1.0 was published on 2026-11-24 and verified by installing it into a fresh consumer (bin linked, `verify()` passes).
    - The registry has **no working npmjs uplink**: `@mikro-orm/*` and unscoped packages such as `kysely` return "does not exist on uplink".
    - Consumers must keep public npm as their default registry and scope only `@diadem` to Verdaccio.
    - The publish warning about `bin` was only npm normalizing `./dist/cli.js` to `dist/cli.js` (applied via `npm pkg fix`); the published manifest kept the bin.
  - ~~LICENSE file~~: added later (MIT, copyright Shalar).

## 2026-11-24: Postgres semantics on SQLite (verification)

`test/integration/postgres-semantics.test.ts` defines the original README's `AuditLog` once, using MikroORM's portable types (`uuid`, `json`, `datetime` with `length: 3`, `boolean`, `decimal(12,2)`, nullable `text`). The test generates migrations with the generator, applies them with `migrate()`, and round-trips data on all three dialects. It runs with the process time zone set to `Pacific/Auckland` (UTC+13) to catch any timestamp shifting.

| Postgres semantics | Postgres DDL | SQLite storage | Round trip on SQLite |
|---|---|---|---|
| UUID primary key | `uuid` | `text` | exact |
| JSONB (nested, unicode, quotes, null) | `jsonb` | `json` (text; `json_extract` works) | exact |
| TIMESTAMPTZ with ms | `timestamptz(3)` | integer epoch ms | exact, same instant regardless of time zone |
| boolean | `boolean` | integer 0/1 | exact, read back as a JS `boolean` |
| NULL | `null` | `null` | exact |
| numeric(12,2) | `numeric(12,2)` | NUMERIC affinity, stored as a float | **lossy** |

Boolean filters, NULL filters, ordering and range queries on timestamps behave identically.

**Known limitation: decimals on SQLite.**
- SQLite has no exact decimal type.
- `1234.50` reads back as `"1234.5"`, and `123456789012345678.91` as `"123456789012345680"`.
- Postgres and MariaDB return all values exactly.
- Apps needing exact amounts (money) on SQLite should store integer minor units (`bigint` cents) or a string. A custom MikroORM type that maps to `text` on SQLite only is possible, but it would break numeric ordering and aggregation there. That's an app-level choice, so the package doesn't impose it.
- A test documents the current behaviour, so a change in MikroORM or SQLite would be noticed.

## 2026-11-25: rollback() and a migration lock

- **`rollback()`** reverts with each migration's `down()`, using the same sources (`basePath` / `migrationsList`) and per-migration transactions as `migrate()`.
  - By default it reverts the most recent migration. `to` reverts everything applied after the named migration and keeps that migration, which matches MikroORM 7.2.8's `filterDown`. `all: true` reverts everything.
  - A `to` that has not been applied is rejected before anything is reverted. MikroORM would otherwise revert everything.
  - A failing `down()` throws `DatabaseMigrationError` naming that migration. It stays recorded.
- **A database lock around every run.** MikroORM's Migrator takes no lock, so app instances starting together could apply the same migration twice.
  - **Postgres:** `pg_try_advisory_lock` with a constant key, polled. Advisory locks belong to a session, so the lock is held on a dedicated pool connection. It is released at the end of the run, or server-side if that connection drops.
  - **MariaDB:** `GET_LOCK` on a dedicated connection. Lock names are server-wide, so the name includes the database (hashed when it exceeds 64 characters).
  - **SQLite:** a lock file `<db>.migration-lock`, created with `O_EXCL`, plus an in-process queue, since a file can't tell two ORMs in one process apart. A file whose owner pid on this host has exited, or that is older than ten minutes, is taken over. In-memory databases are private to one connection and take no lock.
  - `lockTimeoutMs` defaults to 60 000. A timeout throws `DatabaseMigrationError` and applies nothing.
- **Verification:** the rollback and lock integration tests in `test/integration/migrate.test.ts` cover default, `to`, `all`, an unknown `to`, a failing `down()`, concurrent `migrate()` calls, a lock held elsewhere timing out, and SQLite stale-lock takeover.

## 2026-11-25: npm scope renamed to `@diademwom`

- The package is now `@diademwom/db`, and consumers scope `@diademwom` to Verdaccio.
- `@diademwom/db@0.1.0` was published to Verdaccio on 2026-11-25. Before publishing, the integration suite passed on all three dialects, and the package was installed into a fresh consumer (`verify()` passes, bin linked).
- `@diadem/db` was unpublished from Verdaccio the same day, and the `@diadem` scope was removed from the maintainer's `.npmrc`.
- Entries above keep the name that was current when they were written.
- Unchanged: the `diadem-db-generate` bin, runtime identifiers (lock names, the `diadem_verify_` scratch table, `.diadem-staging-`) and test infrastructure names.

## 2026-11-29: public release on npmjs

- 0.1.1 is the first public release. `publishConfig` is now `{ "access": "public" }` with no registry, so `npm publish` goes to npmjs.
- Releases come from `.github/workflows/release.yml` on a `v*` tag, using npm trusted publishing (OIDC from GitHub Actions, provenance attached, no stored token). `prepublishOnly` runs `npm run check`.
- Consumers no longer need any registry setting for `@diademwom`.
