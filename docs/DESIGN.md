# Design notes

Why `@diademwom/db` behaves the way it does. Most of these choices come from how MikroORM 7.2.8 and its drivers actually behave, checked against PostgreSQL 15, MariaDB 10.11 and SQLite; the tests named below keep them true.

## Scope

The package is a thin connector around MikroORM: it parses connection URLs, connects with retries, checks health, verifies a database before an app uses it, and generates and runs migrations for all three dialects. It doesn't wrap MikroORM. Once `connect()` returns, apps use MikroORM directly. A dialect-independent ORM of our own would mean rebuilding relations, hydration and migrations, which MikroORM already does well.

## Compatibility

- **MikroORM 7.2.8, exact.** v7 drivers peer-depend on `@mikro-orm/core` at an exact version, so every `@mikro-orm/*` dependency is pinned to one version and the peer ranges start at it. `test/unit/package-manifest.test.ts` enforces this.
- **ESM only, Node 22.17 or later.** Every `@mikro-orm/*` v7 package is `"type": "module"` and requires Node 22.17.
- **MariaDB, not MySQL.** `mysql://` is accepted as an alias that selects the MariaDB driver, but `verify()` fails the version check against real MySQL: its version numbers aren't comparable and it isn't a supported target.
- **Drivers bring their native clients** (`pg`, `mysql2`, `better-sqlite3`), so a "missing driver" error names `@mikro-orm/<driver>`.

## Connection URLs

- **Query parameters are parsed by us or rejected.** MikroORM takes only host, port, user, password, database and `?schema` from `clientUrl` and silently drops the rest, so `postgres://…?sslmode=require` would connect *without* TLS.
  - Accepted: `sslmode` (`disable`, `require`, `verify-full`) for Postgres and MariaDB, and `schema` for Postgres. Everything else is rejected.
  - `verify-ca` and libpq's `prefer`/`allow` are rejected because Node's TLS can't express them faithfully.
  - Parsed parameters are removed from the `clientUrl` given to MikroORM.
- **SQLite URLs:** `sqlite::memory:` is in-memory; `sqlite:rel/path.db` resolves against a base directory (the working directory by default); `sqlite:/abs.db` and `sqlite:///abs.db` are absolute. `sqlite://name` is rejected as ambiguous, and SQLite URLs take no query or fragment.
- **IPv6:** MikroORM passes bracketed hosts such as `[::1]` to the drivers unchanged, which fails with `ENOTFOUND [::1]`. The host is passed explicitly with the brackets removed.

## Connecting

- **`ensureDatabase` is off.** MikroORM's default silently creates a missing database on connect, so a typo in a production URL would become a new, empty database. `connect()` turns it off (callers can opt in through `orm`), and a test checks that nothing is created.
- **Failures surface from `checkConnection()`.** With `ensureDatabase: false`, `orm.connect()` doesn't throw for an unreachable server because the pool is lazy. `connect()` calls `orm.checkConnection()` and treats `{ ok: false }` as the failure.
- **Environment variables can't override the URL.** MikroORM prefers `MIKRO_ORM_*` variables over values derived from `clientUrl`, so host, port (5432/3306 by default), user, password, database and schema are all set explicitly. A test sets hostile variables to prove they're ignored.
- **TLS is mapped explicitly.** `pg` gets `ssl: false`, `{ rejectUnauthorized: false }` or `{ rejectUnauthorized: true }`; `mysql2` gets no `ssl` for `disable`, otherwise the same objects. The URL's setting wins over caller `driverOptions`. Tests cover the "server has no TLS" path; certificate verification needs a TLS-enabled server, which the test containers don't have.
- **10-second connect timeout per attempt** (`pg` `connectionTimeoutMillis`, `mysql2` `connectTimeout`). `pg` has none by default, so a black-holed host would hang forever.
- **Retries only for failures that can clear by themselves.** `ConnectionFailureClassifier` sorts driver errors into kinds:

| Case | Postgres (`pg`) | MariaDB (`mysql2`) | Kind / retried? |
|---|---|---|---|
| Wrong password | `28P01` | `ER_ACCESS_DENIED_ERROR` (1045) | `authentication` / no |
| Unknown database | `3D000` | `ER_BAD_DB_ERROR`, or `ER_DBACCESS_DENIED_ERROR` without grants | `databaseNotFound` / no |
| Closed port | `ECONNREFUSED` | `ECONNREFUSED` | `unreachable` / yes |
| Bad host | `ENOTFOUND` | `ENOTFOUND` | `unreachable` / yes (container DNS can lag) |
| Socket dropped | "Connection terminated unexpectedly" | `PROTOCOL_CONNECTION_LOST` | `unreachable` / yes |
| TLS required, server has none | "The server does not support SSL connections" | `HANDSHAKE_NO_SSL_SUPPORT` | `tls` / no |
| SQLite directory missing | `TypeError` "Cannot open database because the directory does not exist" | | `sqliteFile` / no |

  On SQLite, `SQLITE_BUSY` is retried; missing directories and files that aren't databases are not.
- **`checkHealth()` never throws.** Closing an ORM while a query is stalled can make `orm.close()` re-throw the query's "Connection lost" on MariaDB; that's MikroORM's behaviour and outside this package.

## Keeping secrets out of errors and logs

- **Errors never echo the URL.** Parse errors name the scheme or the problem. An unsupported parameter's name is shown only if it looks like an identifier and doesn't contain the password, so a credential pasted into the query string can't leak. `new URL()`'s own error text is never surfaced.
- **Causes are sanitized copies.** Raw driver errors can carry config objects with passwords, so they're never attached. `SecretRedactor.sanitize()` keeps only the name, message, `code`, stack and cause chain (depth 5 at most), all redacted. `AggregateError`s (which `pg` raises when every resolved address fails) are flattened into the message.
- **Two layers of redaction:** known secrets are replaced in raw, percent-encoded and decoded forms, and any `scheme://user:password@` is masked even when the password isn't known.
- **MikroORM's `debug` logging** masks passwords itself; a test guards this.
- **The secret sweep** (`test/integration/secret-sweep.test.ts`) logs in with a password that needs percent-encoding (`p@ss:w/rd%#?&é$x`) and drives every public path: connect with debug logging captured, `verify()` (valid, unreachable, missing database, higher minimum), connect failures (unreachable, missing database, TLS required, the password pasted as a query parameter), an unhealthy health check, and a migration whose error message embeds the full URL. Every message, stack, property and cause is searched for the raw, encoded and double-encoded password. The detector was checked once with a deliberate leak, which it caught.

## Loading drivers

Drivers are loaded with dynamic `import()`, with typed failures:
- the package is missing: `DatabaseDriverMissingError`, including `npm install <pkg>@<core version>` (v7 needs exact versions);
- a dependency of the driver is missing, a native binding is broken (hint: `npm rebuild better-sqlite3`), or an export is missing because of version skew: `DatabaseDriverLoadError`.

## `verify()`

- **Order:** connection → credentials → serverVersion → permissions → json. A check is `skipped` only when an earlier failure makes it impossible (no connection, failed authentication, no scratch table). A failed version check doesn't skip permissions or JSON, so a setup screen can show everything that's wrong at once. SQLite's credentials check is `notApplicable`, which is distinct from `skipped`.
- **Mapping connection failures:** `authentication` means the server was reached, so connection passes and credentials fail. Every other kind (`unreachable`, `timeout`, `tls`, `databaseNotFound`, `sqliteFile`, `driver`, and `configuration` for an invalid URL) fails the connection check. A missing database counts as a connection failure because the *database* can't be reached.
- **Nothing expected is thrown.** Invalid URLs, unsupported schemes and missing drivers come back in the report. Only programmer errors throw `RangeError`: an unparseable `minimumVersion` such as `"latest"`, or a non-positive timeout.
- **Server versions:** Postgres `current_setting('server_version')`, MariaDB `version()` (a server without the `MariaDB` marker is real MySQL and fails), SQLite `sqlite_version()`. Minimums are compared component-wise and callers can raise or lower them. Defaults are unit-tested with real version strings from older servers; the integration tests cover higher and lower minimums against live ones.
- **Scratch table:** `diadem_verify_<12 hex>`, created with a JSON column and always dropped once it exists, even if the JSON step throws (a test injects that failure). If the drop itself fails, permissions fails and the message names the table to remove. "Permission denied" is recognised as `42501` (pg), `ER_TABLEACCESS_DENIED_ERROR` (mysql2) or `SQLITE_READONLY`. SQLite opens an unwritable file read-only without complaint, so that case fails at `create table`.
- **JSON round trip:** the sample includes non-ASCII text (`Grüße ✓ 日本語`), floats, integers, booleans, null and nesting. Postgres returns parsed `jsonb`; MariaDB (JSON is LONGTEXT) and SQLite return text, which is parsed and compared with `isDeepStrictEqual`, so `jsonb` key reordering doesn't matter.

## Running migrations

- **Sources:** `migrate(orm, { basePath })` reads `<basePath>/<dialect>/`; `migrate(orm, { migrationsList: { [dialect]: [...] } })` serves apps bundled into one file, which can't discover migration files at runtime. The dialect comes from `connect()`, or from the driver class for ORMs created elsewhere.
- **The app's Migrator config is left alone.** The Migrator copies `config.get('migrations')` when constructed, so the runner sets its options, constructs `new Migrator(orm.em.fork())` and restores the app's config straight away. A test checks the config is unchanged.
- **No snapshots at runtime** (`snapshot: false`, `snapshotOnMigrate: false`), so `up()` never writes `.snapshot.json` into the app's folder.
- **One transaction per migration.** With MikroORM's default (`allOrNothing: true`), Postgres and SQLite roll back the whole batch when a later migration fails, but MariaDB commits DDL implicitly, leaving earlier migrations applied *and recorded*. With per-migration transactions, all three keep every migration before the failure and don't record the failing one. On MariaDB the failing migration's DDL may still be partly applied, which is inherent to MySQL-family DDL.
- **The failing migration is named** in `DatabaseMigrationError.migrationName`, taken from the Migrator's `migrating` event. A missing folder or a bad `migrationsList` leaves it undefined and says where it looked.
- **Migration files are ESM `.js` that import `@mikro-orm/migrations`**, so they must live where that package resolves, inside the app.
- **`rollback()`** uses each migration's `down()`, with the same sources and per-migration transactions. It reverts the latest migration by default; `to` reverts everything after the named migration (matching MikroORM's `filterDown`); `all: true` reverts everything. A `to` that hasn't been applied is rejected before anything runs (MikroORM would otherwise revert everything). A failing `down()` throws and stays recorded.
- **A lock around every run**, because MikroORM's Migrator takes none and app instances starting together could apply a migration twice:
  - Postgres: `pg_try_advisory_lock` with a constant key, polled, on a dedicated connection (released at the end, or by the server if the connection drops).
  - MariaDB: `GET_LOCK` on a dedicated connection; lock names are server-wide, so the name includes the database (hashed past 64 characters).
  - SQLite: a `<db>.migration-lock` file created with `O_EXCL`, plus an in-process queue. A lock whose owner process has exited, or that is older than ten minutes, is taken over. In-memory databases take no lock.
  - `lockTimeoutMs` defaults to 60 000; a timeout applies nothing.

## Generating migrations

- **Offline.** MikroORM's `Migrator.create()` needs a live database only when there's no snapshot file. The generator seeds an empty snapshot (`{"namespaces":[],"tables":[],"views":[],"nativeEnums":{}}`) and uses the synchronous `new MikroORM({...})` constructor, which never connects, with a placeholder `dbName` and a fixed `snapshotName: '.snapshot'` (the default name depends on the database name). The generator tests start no database.
- **What the same entity becomes:**

| Dialect | uuid | json | datetime | boolean |
|---|---|---|---|---|
| PostgreSQL | `uuid` | `jsonb` | `timestamptz` | `boolean` |
| MariaDB | `varchar(36)` | `json` | `datetime` (no fractional seconds) | `tinyint(1)` |
| SQLite | `text` | `json` | `datetime` | `integer` |

  MariaDB's `datetime` defaults to second precision: use `length: 3` where millisecond round trips matter.
- **ESM output with identical names.** MikroORM's `emit: 'js'` writes CommonJS, which breaks in `"type": "module"` apps, and it timestamps each dialect separately. The package's own generator writes plain ESM JavaScript, with one shared timestamp, so the file name, class name and migration name match across dialects.
- **All three or none.** Each dialect is generated into a staging folder inside `basePath` (so renames stay on one filesystem) and moved into place only when all succeed. If a move fails part-way, everything is put back and `MigrationGenerationError` says nothing changed. Tests compare the whole folder tree before and after, with a driver missing and with the last move failing.
- **A change can need SQL on some dialects only** (a longer `varchar` alters Postgres and MariaDB but is `text` either way on SQLite). The unaffected dialect gets an empty no-op migration and keeps its snapshot, so every dialect lists the same migrations. Only when no dialect changes is `noChanges` reported.
- **Timestamp clashes are rejected**, because migrations run in file-name order. The check runs only when there's something to write.
- **Every target dialect's driver is needed.** Apps supporting fewer dialects pass `dialects` / `--dialects`.
- **Entities** must be classes or schemas exported as `entities` or as the default export (the synchronous constructor can't discover folders); TypeScript entity modules need compiling or a TS loader. Migrations generated for successive entity versions apply on fresh databases of all three dialects, after which `schema.getUpdateSchemaSQL()` is empty.

## Postgres semantics on SQLite

`test/integration/postgres-semantics.test.ts` defines one audit-log entity with portable types, generates and applies its migrations, and round-trips data on all three dialects, with the process time zone set to `Pacific/Auckland` to catch timestamp shifts.

| Postgres semantics | Postgres DDL | SQLite storage | Round trip on SQLite |
|---|---|---|---|
| UUID primary key | `uuid` | `text` | exact |
| JSONB (nested, unicode, quotes, null) | `jsonb` | `json` (text; `json_extract` works) | exact |
| TIMESTAMPTZ with ms | `timestamptz(3)` | integer epoch ms | exact, same instant in any time zone |
| boolean | `boolean` | integer 0/1 | exact, read back as a boolean |
| NULL | `null` | `null` | exact |
| numeric(12,2) | `numeric(12,2)` | NUMERIC affinity, stored as a float | **lossy** |

**Decimals on SQLite are lossy:** `1234.50` reads back as `"1234.5"` and `123456789012345678.91` as `"123456789012345680"`. Postgres and MariaDB are exact. Apps that need exact amounts on SQLite should store integer minor units or strings; that's the app's choice, so the package doesn't impose a custom type. A test pins the current behaviour.

## Packaging and types

- Two library entry points (`.` and `/generator`, so apps never load dev tooling at runtime). tsup's code splitting is on, or each entry would get its own copy of the error classes and `instanceof DatabaseError` would fail across them. The `diadem-db-generate` bin is built separately with a shebang.
- The package's `.d.ts` files type-check in a strict consumer with `skipLibCheck: false`. MikroORM 7.2.8's own declarations don't compile under `exactOptionalPropertyTypes`, so apps using that flag need `skipLibCheck: true` (this repo does too).

## Testing notes

- **Integration databases come from `docker-compose.test.yml`, in CI as well.** Service containers can't mount the init scripts that create the read-only users the permission tests need.
- **`test/support/tcp-proxy.ts`** sits in front of the real containers and can forward, drop or stall connections, to simulate a database that starts late, one that drops connections, and a hung server.
- **A missing driver needs a real child `node` process:** Vitest rewrites dynamic imports and falls back to the project's `node_modules`.
- **Each test gets a fresh database** (`diadem_t_<random>`, or a temporary SQLite file), dropped afterwards. Temporary migration folders live under the git-ignored `test/.tmp/`, because migration files must resolve `@mikro-orm/migrations` from inside the project.
- **Sockets close asynchronously after `orm.close()`,** so open-handle checks poll until they settle (`test/support/open-handles.ts`).
- **Two tsconfigs:** `tsconfig.json` type-checks `src/`, `test/` and config files (so compile-time assertions in tests are enforced by `npm run typecheck`); `tsconfig.build.json` covers `src/` only for declarations. TypeScript stays on 6.0.x until typescript-eslint supports newer versions.
