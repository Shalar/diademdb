import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DIALECTS, DatabaseConnector, DatabaseMigrationError, type Dialect } from "../../src/index.js";
import { POSTGRES_LOCK_KEYS, mariaDbLockName, sqliteLockPath } from "../../src/migrations/migration-lock.js";
import { createFreshDatabase, type FreshDatabase } from "../support/fresh-databases.js";
import * as TestDatabases from "../support/test-databases.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/migrations", import.meta.url));
/**
 * Temporary migration folders live inside the repo, like an app's own migrations folder.
 * Migration files import `@mikro-orm/migrations`, which only resolves from a directory with
 * this project's node_modules above it, not from /tmp.
 */
const TEMP_ROOT = fileURLToPath(new URL("../.tmp", import.meta.url));
mkdirSync(TEMP_ROOT, { recursive: true });
const CREATE_NOTES = "Migration20261123000001_create_notes";
const ADD_PINNED = "Migration20261123000002_add_pinned";
const NO_ENTITIES = { discovery: { warnWhenNoEntities: false } } as const;

const connector = new DatabaseConnector();

/** A temporary app-owned migrations base path holding the given fixture migrations for `dialect`. */
function migrationsBase(dialect: Dialect, names: readonly string[]): string {
  const base = mkdtempSync(join(TEMP_ROOT, "migrations-"));
  mkdirSync(join(base, dialect));
  for (const name of names) {
    cpSync(join(FIXTURES, dialect, `${name}.js`), join(base, dialect, `${name}.js`));
  }
  return base;
}

async function rows(orm: MikroORM<AbstractSqlDriver>, sql: string): Promise<Record<string, unknown>[]> {
  return orm.em.getConnection().execute<Record<string, unknown>[]>(sql);
}

async function executedMigrations(orm: MikroORM<AbstractSqlDriver>): Promise<string[]> {
  return (await rows(orm, "select name from mikro_orm_migrations order by id")).map((row) => String(row["name"]));
}

describe.each(DIALECTS)("migrate() on %s", (dialect) => {
  let database: FreshDatabase;
  let orm: MikroORM<AbstractSqlDriver>;
  const bases: string[] = [];

  beforeEach(async () => {
    database = await createFreshDatabase(dialect);
    orm = await connector.connect({ url: database.url, entities: [], orm: NO_ENTITIES });
  });

  afterEach(async () => {
    await orm.close(true);
    await database.dispose();
    for (const base of bases.splice(0)) {
      rmSync(base, { recursive: true, force: true });
    }
  });

  function base(names: readonly string[]): string {
    const created = migrationsBase(dialect, names);
    bases.push(created);
    return created;
  }

  it("applies the dialect's migrations to an empty database and returns their names in order", async () => {
    const basePath = base([CREATE_NOTES, ADD_PINNED]);
    const result = await connector.migrate(orm, { basePath });

    expect(result).toEqual({ dialect, applied: [CREATE_NOTES, ADD_PINNED], source: join(basePath, dialect) });
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES, ADD_PINNED]);
    await orm.em.getConnection().execute("insert into diadem_mig_note (body) values ('works')", [], "run");
    expect(await rows(orm, "select body from diadem_mig_note")).toEqual([{ body: "works" }]);
  });

  it("upgrades a database holding data from the previous migration, keeping that data", async () => {
    const basePath = base([CREATE_NOTES]);
    expect((await connector.migrate(orm, { basePath })).applied).toEqual([CREATE_NOTES]);
    await orm.em.getConnection().execute("insert into diadem_mig_note (body) values ('kept')", [], "run");

    cpSync(join(FIXTURES, dialect, `${ADD_PINNED}.js`), join(basePath, dialect, `${ADD_PINNED}.js`));
    expect((await connector.migrate(orm, { basePath })).applied).toEqual([ADD_PINNED]);

    const [row] = await rows(orm, "select body, pinned from diadem_mig_note");
    expect(row?.["body"]).toBe("kept");
    expect(Number(row?.["pinned"])).toBe(0); // false / 0 depending on the dialect
  });

  it("applies nothing when run again", async () => {
    const basePath = base([CREATE_NOTES, ADD_PINNED]);
    await connector.migrate(orm, { basePath });
    expect(await connector.migrate(orm, { basePath })).toMatchObject({ applied: [] });
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES, ADD_PINNED]);
  });

  it("throws a typed error naming the failed migration, keeping earlier migrations applied and recorded", async () => {
    const basePath = base([CREATE_NOTES]);
    const broken = "Migration20261123000002_broken";
    writeFileSync(
      join(basePath, dialect, `${broken}.js`),
      `import { Migration } from '@mikro-orm/migrations';
export class ${broken} extends Migration {
  name = '${broken}';
  async up() { this.addSql('select * from diadem_no_such_table'); }
}
`,
    );

    const error = await connector.migrate(orm, { basePath }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(DatabaseMigrationError);
    const migrationError = error as DatabaseMigrationError;
    expect(migrationError.dialect).toBe(dialect);
    expect(migrationError.migrationName).toBe(broken);
    expect(migrationError.message).toContain(`Migration "${broken}" failed on ${dialect}`);
    expect(migrationError.message).toContain("diadem_no_such_table");
    for (const password of TestDatabases.knownPasswords) {
      expect(JSON.stringify(migrationError) + migrationError.message).not.toContain(password);
    }
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES]);
  });

  it("gives a clear error when the dialect's migrations folder is missing", async () => {
    const basePath = mkdtempSync(join(TEMP_ROOT, "migrations-empty-"));
    bases.push(basePath);

    const error = await connector.migrate(orm, { basePath }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DatabaseMigrationError);
    expect((error as DatabaseMigrationError).migrationName).toBeUndefined();
    expect((error as DatabaseMigrationError).message).toContain(`No ${dialect} migrations folder at ${join(basePath, dialect)}`);
  });

  it("never writes a snapshot into the app's migrations folder and restores the ORM's migration config", async () => {
    const basePath = base([CREATE_NOTES, ADD_PINNED]);
    const before = orm.config.get("migrations");
    await connector.migrate(orm, { basePath });

    expect(readdirSync(join(basePath, dialect)).sort()).toEqual([`${CREATE_NOTES}.js`, `${ADD_PINNED}.js`]);
    expect(orm.config.get("migrations")).toEqual(before);
  });

  it("runs migrations from a migrationsList for bundled apps", async () => {
    const modules = await Promise.all(
      [CREATE_NOTES, ADD_PINNED].map(async (name) => {
        const loaded = (await import(join(FIXTURES, dialect, `${name}.js`))) as Record<string, new (...args: never[]) => unknown>;
        const migrationClass = loaded[name];
        if (migrationClass === undefined) {
          throw new Error(`fixture ${name} has no matching export`);
        }
        return { name, class: migrationClass as never };
      }),
    );

    const result = await connector.migrate(orm, { migrationsList: { [dialect]: modules } });
    expect(result).toEqual({ dialect, applied: [CREATE_NOTES, ADD_PINNED], source: "migrationsList" });
  });
});

describe("migrate() with migrationsList", () => {
  it("rejects a list that has no entry for the connected dialect", async () => {
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [], orm: NO_ENTITIES });
    try {
      await expect(connector.migrate(orm, { migrationsList: { postgresql: [] } })).rejects.toThrow(/no entry for sqlite/);
    } finally {
      await orm.close(true);
    }
    expect(existsSync(FIXTURES)).toBe(true);
  });
});

/** Writes a migration whose `up()` is harmless and whose `down()` fails. */
function writeUndroppable(basePath: string, dialect: Dialect, name: string): void {
  writeFileSync(
    join(basePath, dialect, `${name}.js`),
    `import { Migration } from '@mikro-orm/migrations';
export class ${name} extends Migration {
  name = '${name}';
  async up() { this.addSql('select 1'); }
  async down() { this.addSql('select * from diadem_no_such_table'); }
}
`,
  );
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

describe.each(DIALECTS)("rollback() on %s", (dialect) => {
  let database: FreshDatabase;
  let orm: MikroORM<AbstractSqlDriver>;
  let basePath: string;

  beforeEach(async () => {
    database = await createFreshDatabase(dialect);
    orm = await connector.connect({ url: database.url, entities: [], orm: NO_ENTITIES });
    basePath = migrationsBase(dialect, [CREATE_NOTES, ADD_PINNED]);
  });

  afterEach(async () => {
    await orm.close(true);
    await database.dispose();
    rmSync(basePath, { recursive: true, force: true });
  });

  it("reverts only the most recent migration by default", async () => {
    await connector.migrate(orm, { basePath });
    const result = await connector.rollback(orm, { basePath });

    expect(result).toEqual({ dialect, reverted: [ADD_PINNED], source: join(basePath, dialect) });
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES]);
    await orm.em.getConnection().execute("insert into diadem_mig_note (body) values ('still here')", [], "run");
  });

  it("with `to`, reverts every later migration and keeps the named one", async () => {
    await connector.migrate(orm, { basePath });
    expect((await connector.rollback(orm, { basePath, to: CREATE_NOTES })).reverted).toEqual([ADD_PINNED]);
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES]);
  });

  it("with `all: true`, reverts everything, newest first", async () => {
    await connector.migrate(orm, { basePath });
    expect((await connector.rollback(orm, { basePath, all: true })).reverted).toEqual([ADD_PINNED, CREATE_NOTES]);
    expect(await executedMigrations(orm)).toEqual([]);
    await expect(rows(orm, "select * from diadem_mig_note")).rejects.toThrow();
  });

  it("rejects a `to` that has not been applied, reverting nothing", async () => {
    await connector.migrate(orm, { basePath });
    const missing = "Migration20991231000000_never";
    const error = await caught(connector.rollback(orm, { basePath, to: missing }));

    expect(error).toBeInstanceOf(DatabaseMigrationError);
    expect((error as DatabaseMigrationError).message).toContain(`Cannot roll back to "${missing}"`);
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES, ADD_PINNED]);
  });

  it("reverts nothing on a database without migrations", async () => {
    expect((await connector.rollback(orm, { basePath })).reverted).toEqual([]);
  });

  it("throws a typed error naming the migration whose down() failed, keeping it recorded", async () => {
    const broken = "Migration20261123000003_undroppable";
    writeUndroppable(basePath, dialect, broken);
    await connector.migrate(orm, { basePath });

    const error = await caught(connector.rollback(orm, { basePath }));

    expect(error).toBeInstanceOf(DatabaseMigrationError);
    expect((error as DatabaseMigrationError).migrationName).toBe(broken);
    expect((error as DatabaseMigrationError).message).toContain(`Migration "${broken}" could not be reverted on ${dialect}`);
    expect(await executedMigrations(orm)).toEqual([CREATE_NOTES, ADD_PINNED, broken]);
  });
});

describe.each(DIALECTS)("migration lock on %s", (dialect) => {
  let database: FreshDatabase;
  const orms: MikroORM<AbstractSqlDriver>[] = [];
  let basePath: string;

  async function open(): Promise<MikroORM<AbstractSqlDriver>> {
    const orm = await connector.connect({ url: database.url, entities: [], orm: NO_ENTITIES });
    orms.push(orm);
    return orm;
  }

  beforeEach(async () => {
    database = await createFreshDatabase(dialect);
    basePath = migrationsBase(dialect, [CREATE_NOTES, ADD_PINNED]);
  });

  afterEach(async () => {
    for (const orm of orms.splice(0)) {
      await orm.close(true);
    }
    await database.dispose();
    rmSync(basePath, { recursive: true, force: true });
  });

  /** Takes the migration lock from outside `migrate()`; the returned function releases it. */
  async function holdLock(): Promise<() => Promise<void>> {
    if (dialect === "sqlite") {
      const path = sqliteLockPath(String((await open()).config.get("dbName")));
      writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: Date.now() }));
      return () => {
        rmSync(path, { force: true });
        return Promise.resolve();
      };
    }
    const holder = await connector.connect({ url: database.url, entities: [], orm: NO_ENTITIES });
    const sql =
      dialect === "postgresql"
        ? `select pg_advisory_lock(${String(POSTGRES_LOCK_KEYS[0])}, ${String(POSTGRES_LOCK_KEYS[1])})`
        : `select get_lock('${mariaDbLockName(String(holder.config.get("dbName")))}', 0)`;
    await holder.em.getConnection().execute(sql);
    // Closing the holder's connections releases the session lock server-side.
    return () => holder.close(true);
  }

  it("applies each migration once when two instances migrate at the same time", async () => {
    const [first, second] = [await open(), await open()];
    const results = await Promise.all([connector.migrate(first, { basePath }), connector.migrate(second, { basePath })]);

    expect(results.flatMap((r) => r.applied).sort()).toEqual([CREATE_NOTES, ADD_PINNED]);
    expect(await executedMigrations(first)).toEqual([CREATE_NOTES, ADD_PINNED]);
  });

  it("times out with a typed error, applying nothing, while another process holds the lock", async () => {
    const release = await holdLock();
    const orm = await open();
    try {
      const error = await caught(connector.migrate(orm, { basePath, lockTimeoutMs: 300 }));
      expect(error).toBeInstanceOf(DatabaseMigrationError);
      expect((error as DatabaseMigrationError).message).toMatch(/Timed out after 300 ms/);
    } finally {
      await release();
    }
    expect((await connector.migrate(orm, { basePath })).applied).toEqual([CREATE_NOTES, ADD_PINNED]);
  });

  if (dialect === "sqlite") {
    it("takes over a lock file left by a process that has exited, and removes its own", async () => {
      const orm = await open();
      const path = sqliteLockPath(String(orm.config.get("dbName")));
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      writeFileSync(path, JSON.stringify({ pid: dead, host: hostname(), acquiredAt: Date.now() }));

      expect((await connector.migrate(orm, { basePath, lockTimeoutMs: 2_000 })).applied).toEqual([CREATE_NOTES, ADD_PINNED]);
      expect(existsSync(path)).toBe(false);
    });

    it("takes over a lock file older than ten minutes", async () => {
      const orm = await open();
      const path = sqliteLockPath(String(orm.config.get("dbName")));
      writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: Date.now() - 11 * 60_000 }));

      expect((await connector.migrate(orm, { basePath, lockTimeoutMs: 2_000 })).applied).toEqual([CREATE_NOTES, ADD_PINNED]);
    });
  }
});

describe("lockTimeoutMs", () => {
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s", async (lockTimeoutMs) => {
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [], orm: NO_ENTITIES });
    try {
      await expect(connector.migrate(orm, { migrationsList: { sqlite: [] }, lockTimeoutMs })).rejects.toThrow(RangeError);
    } finally {
      await orm.close(true);
    }
  });
});
