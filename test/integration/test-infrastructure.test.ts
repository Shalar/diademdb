import { rmSync } from "node:fs";
import { join } from "node:path";
import { MikroORM as MariaDbMikroORM } from "@mikro-orm/mariadb";
import { MikroORM as PostgreSqlMikroORM } from "@mikro-orm/postgresql";
import { MikroORM as SqliteMikroORM } from "@mikro-orm/sqlite";
import { afterAll, describe, expect, it } from "vitest";
import * as TestDatabases from "../support/test-databases.js";

/**
 * Proves the test fixtures behave the way later phases rely on, using raw MikroORM
 * (the connector under test does not exist yet). If this file fails, fix the
 * containers before debugging anything else.
 */

interface SqlRunner {
  execute(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

const NO_ENTITIES = { discovery: { warnWhenNoEntities: false } } as const;

async function openPostgres(clientUrl: string): Promise<SqlRunner> {
  const orm = await PostgreSqlMikroORM.init({ clientUrl, entities: [], ...NO_ENTITIES });
  return {
    execute: async (sql: string): Promise<unknown> => orm.em.getConnection().execute(sql),
    close: async (): Promise<void> => orm.close(true),
  };
}

async function openMariaDb(clientUrl: string): Promise<SqlRunner> {
  const orm = await MariaDbMikroORM.init({ clientUrl, entities: [], ...NO_ENTITIES });
  return {
    execute: async (sql: string): Promise<unknown> => orm.em.getConnection().execute(sql),
    close: async (): Promise<void> => orm.close(true),
  };
}

async function firstValue(runner: SqlRunner, sql: string): Promise<unknown> {
  const rows = (await runner.execute(sql)) as Record<string, unknown>[];
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`Query returned no rows: ${sql}`);
  }
  return Object.values(row)[0];
}

async function expectCanCreateTable(runner: SqlRunner): Promise<void> {
  await runner.execute("create table diadem_infra_probe (id int primary key)");
  await runner.execute("drop table diadem_infra_probe");
}

describe("test infrastructure: PostgreSQL", () => {
  it("serves at least the default minimum version (15)", async () => {
    const pg = await openPostgres(TestDatabases.postgresUrl);
    try {
      const versionNum = Number(await firstValue(pg, "show server_version_num"));
      expect(versionNum).toBeGreaterThanOrEqual(150000);
      await expectCanCreateTable(pg);
    } finally {
      await pg.close();
    }
  });

  it("has a readonly user that can connect but cannot create tables", async () => {
    const pg = await openPostgres(TestDatabases.postgresReadonlyUrl);
    try {
      expect(await firstValue(pg, "select 1 as one")).toBe(1);
      await expect(pg.execute("create table diadem_infra_denied (id int)")).rejects.toThrow(/permission denied/i);
    } finally {
      await pg.close();
    }
  });
});

describe("test infrastructure: MariaDB", () => {
  it("serves MariaDB at least the default minimum version (10.11)", async () => {
    const maria = await openMariaDb(TestDatabases.mariadbUrl);
    try {
      const version = String(await firstValue(maria, "select version() as v"));
      expect(version).toMatch(/MariaDB/);
      const [major = 0, minor = 0] = version.split(/[.-]/).map(Number);
      expect(major * 100 + minor).toBeGreaterThanOrEqual(1011);
      await expectCanCreateTable(maria);
    } finally {
      await maria.close();
    }
  });

  it("has a readonly user that can connect but cannot create tables", async () => {
    const maria = await openMariaDb(TestDatabases.mariadbReadonlyUrl);
    try {
      expect(Number(await firstValue(maria, "select 1 as one"))).toBe(1);
      await expect(maria.execute("create table diadem_infra_denied (id int)")).rejects.toThrow(/denied/i);
    } finally {
      await maria.close();
    }
  });
});

describe("test infrastructure: SQLite", () => {
  const directory = TestDatabases.createSqliteDirectory();
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("opens a database file in a temporary directory, at SQLite >= 3.35", async () => {
    const orm = await SqliteMikroORM.init({ dbName: join(directory, "infra.db"), entities: [], ...NO_ENTITIES });
    try {
      const rows = await orm.em.getConnection().execute<{ v: string }[]>("select sqlite_version() as v");
      const [major = 0, minor = 0] = (rows[0]?.v ?? "").split(".").map(Number);
      expect(major * 1000 + minor).toBeGreaterThanOrEqual(3035);
    } finally {
      await orm.close(true);
    }
  });
});
