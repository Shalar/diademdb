import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseConnector, type Dialect } from "../../src/index.js";
import * as TestDatabases from "./test-databases.js";
import { uniqueSuffix, withUrlParts } from "./urls.js";

const admin = new DatabaseConnector();
const NO_ENTITIES = { discovery: { warnWhenNoEntities: false } } as const;

export interface FreshDatabase {
  readonly dialect: Dialect;
  /** URL of an empty database that exists only for this test. */
  readonly url: string;
  /** Drops the database (or removes the SQLite directory). */
  dispose(): Promise<void>;
}

async function runAsAdmin(url: string, sql: string): Promise<void> {
  const orm = await admin.connect({ url, entities: [], orm: NO_ENTITIES });
  try {
    await orm.em.getConnection().execute(sql, [], "run");
  } finally {
    await orm.close(true);
  }
}

/**
 * Creates an empty database for one test: a new Postgres or MariaDB database named
 * `diadem_t_<random>` (the MariaDB test user may create `diadem_*` databases), or a SQLite
 * file in a new temporary directory.
 */
export async function createFreshDatabase(dialect: Dialect): Promise<FreshDatabase> {
  if (dialect === "sqlite") {
    const directory = mkdtempSync(join(tmpdir(), "diadem-fresh-"));
    return {
      dialect,
      url: `sqlite:${join(directory, "app.db")}`,
      dispose: (): Promise<void> => {
        rmSync(directory, { recursive: true, force: true });
        return Promise.resolve();
      },
    };
  }

  const name = `diadem_t_${uniqueSuffix()}`;
  const serverUrl = dialect === "postgresql" ? TestDatabases.postgresUrl : TestDatabases.mariadbUrl;
  const quoted = dialect === "postgresql" ? `"${name}"` : `\`${name}\``;
  await runAsAdmin(serverUrl, `create database ${quoted}`);
  return {
    dialect,
    url: withUrlParts(serverUrl, { database: name }),
    dispose: async (): Promise<void> => {
      await runAsAdmin(serverUrl, dialect === "postgresql" ? `drop database if exists ${quoted} with (force)` : `drop database if exists ${quoted}`);
    },
  };
}
