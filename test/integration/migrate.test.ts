import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DIALECTS, DatabaseConnector, DatabaseMigrationError, type Dialect } from "../../src/index.js";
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
