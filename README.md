# @diadem/db

Connects `@diadem` apps to PostgreSQL, MariaDB or SQLite through [MikroORM](https://mikro-orm.io).

Given a connection string, it:

- picks the MikroORM driver;
- verifies the database for setup screens;
- returns a normal `MikroORM` instance;
- reports health;
- runs the migrations for the connected dialect.

A development command generates migrations for all three dialects at once.

The package doesn't wrap MikroORM. After `connect()` returns, apps use MikroORM directly. Entities, config storage, setup screens and app features belong to the apps.

> **Status:** in progress. Connection-URL parsing, driver loading and typed errors are done; `DatabaseConnector` is next. See [docs/DECISIONS.md](docs/DECISIONS.md).

## Requirements

- Node.js ≥ 22.17, ESM only. Both requirements come from MikroORM v7.
- `@mikro-orm/core`, `@mikro-orm/sql` and `@mikro-orm/migrations`.
- The driver for each database you support: `@mikro-orm/postgresql`, `@mikro-orm/mariadb` and/or `@mikro-orm/sqlite`. All `@mikro-orm/*` packages must be the same exact version.

## Development

```sh
npm install
npm run check              # typecheck (src + tests), lint, unit tests, build

npm run db:up              # Postgres 15 + MariaDB 10.11 via docker compose
npm run test:integration   # runs against Postgres, MariaDB and a temp SQLite file
npm run db:down
```

The integration suite reads `DIADEM_TEST_PG_URL`, `DIADEM_TEST_PG_READONLY_URL`, `DIADEM_TEST_MARIADB_URL` and `DIADEM_TEST_MARIADB_READONLY_URL`. Each defaults to the matching service in `docker-compose.test.yml`.

## Publishing

During testing the package is published only to a local [Verdaccio](https://verdaccio.org) registry at `http://localhost:4873/`; this is set in `publishConfig`. A public npm release comes later, once the `@diadem` scope has been confirmed as available.
