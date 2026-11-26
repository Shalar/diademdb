# @diademwom/db

Connects `@diademwom` apps to PostgreSQL, MariaDB or SQLite through [MikroORM](https://mikro-orm.io).

Given a connection string, it:

- picks the MikroORM driver;
- verifies the database for setup screens;
- returns a normal `MikroORM` instance;
- reports health;
- runs the migrations for the connected dialect.

A development command generates migrations for all three dialects at once.

The package doesn't wrap MikroORM. After `connect()` returns, apps use MikroORM directly. Entities, config storage, setup screens and app features belong to the apps.

> **Status:** 0.1.0 is published to the private Verdaccio registry (see [Publishing](#publishing)). Tested on PostgreSQL 15, MariaDB 10.11 and SQLite 3.53; design notes are in [docs/DECISIONS.md](docs/DECISIONS.md).

## Usage

```ts
import { DatabaseConnectionError, DatabaseConnector } from "@diademwom/db";

const connector = new DatabaseConnector();

try {
  const orm = await connector.connect({
    url: process.env.DATABASE_URL!, // postgres://…, mariadb://… or sqlite:data/app.db
    entities: [Author, Book],
    retry: { attempts: 10, delayMs: 1_000 }, // optional; the default is a single attempt
  });

  // A normal MikroORM instance from here on.
  const status = await connector.checkHealth(orm); // never throws
  console.log(status.healthy ? "ok" : `${status.reason}: ${status.message}`);
} catch (error: unknown) {
  if (error instanceof DatabaseConnectionError) {
    console.error(error.kind, error.message); // e.g. "authentication"; never contains the password
  }
  throw error;
}
```

For setup screens, `verify()` runs each check on a temporary connection and returns a typed report instead of throwing:

```ts
const report = await connector.verify({ url, minimumVersion: "16" }); // minimumVersion is optional
for (const check of report.orderedChecks) {
  console.log(check.status, check.name, check.message); // passed | failed | skipped | notApplicable
}
```

The checks are connection, credentials, server version (Postgres ≥ 15, MariaDB ≥ 10.11 and SQLite ≥ 3.35 by default), permissions (a scratch table is created and always dropped) and a JSON round trip.

Migrations belong to the app, with one subfolder per dialect:

```ts
// migrations/postgresql/*.js, migrations/mariadb/*.js, migrations/sqlite/*.js
const { applied } = await connector.migrate(orm, { basePath: "migrations" });

// Revert with each migration's down(): the most recent one, everything after a named one, or all.
await connector.rollback(orm, { basePath: "migrations" });
await connector.rollback(orm, { basePath: "migrations", to: "Migration20261123000001_create_notes" });
await connector.rollback(orm, { basePath: "migrations", all: true });
```

`migrate()` and `rollback()` hold a database lock while they run, so app instances starting together never apply the same migration twice. A second instance waits up to `lockTimeoutMs` (default 60 000) and then throws `DatabaseMigrationError`.

Generate migrations during development, without a database. One file is written per dialect, all three or none:

```sh
npx diadem-db-generate --entities dist/entities.js --path migrations --name add_email
```

The generator needs every target dialect's driver installed (devDependencies are enough). Pass `--dialects sqlite,postgresql` to target fewer. It is also available programmatically from `@diademwom/db/generator`.

Each migration runs in its own transaction, so a failure leaves every earlier migration applied and recorded on all three databases. The thrown `DatabaseMigrationError` names the migration that failed.

Entities are written once with MikroORM's portable types and keep PostgreSQL semantics on every dialect. UUIDs, JSON (`jsonb` on Postgres), timestamps with time zone (stored as epoch milliseconds on SQLite), booleans and NULL round-trip exactly on SQLite and MariaDB. The exception is `decimal`/`numeric` on SQLite, which is stored as floating point and loses precision. Store exact amounts as integer minor units, or as strings, if SQLite is a target.

Connection URLs accept `?sslmode=disable|require|verify-full` (and `?schema=` for Postgres). Any other parameter is rejected rather than silently ignored. `connect()` never creates a missing database unless you pass `orm: { ensureDatabase: true }`.

## Requirements

- Node.js ≥ 22.17, ESM only. Both requirements come from MikroORM v7.
- `@mikro-orm/core`, `@mikro-orm/sql` and `@mikro-orm/migrations`.
- The driver for each database you support: `@mikro-orm/postgresql`, `@mikro-orm/mariadb` and/or `@mikro-orm/sqlite`. All `@mikro-orm/*` packages must be the same exact version.
- With `exactOptionalPropertyTypes`, set `skipLibCheck: true`: MikroORM 7.2.8's own declarations don't compile under that flag.

## Development

```sh
npm install
npm run check              # typecheck (src + tests), lint, unit tests, build

npm run db:up              # Postgres 15 + MariaDB 10.11 via docker compose
npm run test:integration   # runs against Postgres, MariaDB and a temp SQLite file
npm run db:down
```

The integration suite reads `DIADEM_TEST_PG_URL`, `DIADEM_TEST_PG_READONLY_URL`, `DIADEM_TEST_MARIADB_URL`, `DIADEM_TEST_MARIADB_READONLY_URL` and `DIADEM_TEST_MARIADB_ROOT_URL`. Each defaults to the matching service in `docker-compose.test.yml`.

## Publishing

During testing the package is published only to the private [Verdaccio](https://verdaccio.org) registry at `https://registry.example.invalid/`; this is set in `publishConfig`, so `npm publish` can't reach the public registry by accident. Installing apps need only the `@diademwom` scope pointed at it:

```ini
# .npmrc
@diademwom:registry=https://registry.example.invalid/
```

Leave the default registry on public npm. The Verdaccio currently has no npmjs uplink, so routing everything through it fails for `@mikro-orm/*` and their dependencies. A public npm release comes later, once the `@diademwom` scope has been confirmed as available.
