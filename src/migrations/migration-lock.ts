import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { Dialect } from "../dialect.js";
import { DatabaseMigrationError } from "../errors.js";

/**
 * Postgres advisory lock key (two int4s): ASCII "diad" and "migr". Advisory locks are scoped
 * to one database, so a constant key serialises migrations per database.
 */
export const POSTGRES_LOCK_KEYS = [0x64696164, 0x6d696772] as const;

/** A SQLite lock file older than this is treated as abandoned, even if its owner's pid is in use. */
const SQLITE_STALE_LOCK_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 200;

/** Lock file next to a SQLite database. */
export function sqliteLockPath(dbName: string): string {
  return `${dbName}.migration-lock`;
}

/** The MariaDB GET_LOCK name for a database. Lock names are server-wide and at most 64 characters. */
export function mariaDbLockName(database: string): string {
  const name = `diadem_migrations:${database}`;
  return name.length <= 64 ? name : `diadem_migrations:${createHash("sha256").update(database).digest("hex").slice(0, 40)}`;
}

interface Lease {
  release(): Promise<void>;
}

/** The subset of a `pg` pool client this module uses. */
interface PgClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(destroy?: boolean): void;
}

/** The subset of a callback-style `mysql2` pool connection this module uses. */
interface MySqlConnection {
  query(sql: string, params: readonly unknown[], callback: (error: Error | null, rows: unknown) => void): void;
  release(): void;
  destroy(): void;
}

/** In-process queues per SQLite file, since a lock file can't tell two ORMs in one process apart. */
const sqliteQueues = new Map<string, Promise<void>>();

/**
 * Serialises migration runs against one database across processes, so app instances that
 * start together don't apply the same migration twice. MikroORM's Migrator takes no lock of
 * its own.
 *
 * - **Postgres:** `pg_try_advisory_lock`, held on a dedicated pool connection (advisory
 *   locks belong to a session) and released when the run ends or the connection drops.
 * - **MariaDB:** `GET_LOCK` on a dedicated connection; also released if the connection drops.
 * - **SQLite:** a lock file created with `O_EXCL` next to the database, plus an in-process
 *   queue. A lock whose owner process has died, or that is older than ten minutes, counts
 *   as abandoned and is taken over. In-memory databases are private to one connection and
 *   need no lock.
 */
export async function withMigrationLock<T>(
  orm: MikroORM<AbstractSqlDriver>,
  dialect: Dialect,
  timeoutMs: number,
  run: () => Promise<T>,
): Promise<T> {
  const lease = await acquire(orm, dialect, timeoutMs);
  try {
    return await run();
  } finally {
    await lease.release();
  }
}

async function acquire(orm: MikroORM<AbstractSqlDriver>, dialect: Dialect, timeoutMs: number): Promise<Lease> {
  switch (dialect) {
    case "postgresql":
      return acquirePostgres(orm, timeoutMs);
    case "mariadb":
      return acquireMariaDb(orm, timeoutMs);
    case "sqlite":
      return acquireSqlite(orm, timeoutMs);
  }
}

async function acquirePostgres(orm: MikroORM<AbstractSqlDriver>, timeoutMs: number): Promise<Lease> {
  const pool = (await orm.em.getConnection().getNativeClient()) as { connect(): Promise<PgClient> };
  const client = await pool.connect();
  const [classId, objectId] = POSTGRES_LOCK_KEYS;
  try {
    await poll("postgresql", timeoutMs, "a Postgres advisory lock", async () => {
      const { rows } = await client.query("select pg_try_advisory_lock($1, $2) as locked", [classId, objectId]);
      return rows[0]?.["locked"] === true;
    });
  } catch (error: unknown) {
    client.release();
    throw error;
  }
  return {
    release: async (): Promise<void> => {
      try {
        await client.query("select pg_advisory_unlock($1, $2)", [classId, objectId]);
        client.release();
      } catch {
        // If unlocking failed the session may be broken; destroying it releases the lock server-side.
        client.release(true);
      }
    },
  };
}

async function acquireMariaDb(orm: MikroORM<AbstractSqlDriver>, timeoutMs: number): Promise<Lease> {
  const pool = (await orm.em.getConnection().getNativeClient()) as {
    getConnection(callback: (error: Error | null, connection: MySqlConnection) => void): void;
  };
  const connection = await new Promise<MySqlConnection>((resolve, reject) => {
    pool.getConnection((error, conn) => {
      if (error === null) {
        resolve(conn);
      } else {
        reject(error);
      }
    });
  });
  const query = (sql: string, params: readonly unknown[]): Promise<Record<string, unknown>[]> =>
    new Promise((resolve, reject) => {
      connection.query(sql, params, (error, rows) => {
        if (error === null) {
          resolve(rows as Record<string, unknown>[]);
        } else {
          reject(error);
        }
      });
    });

  const name = mariaDbLockName(orm.config.get("dbName"));
  try {
    await poll("mariadb", timeoutMs, `the MariaDB lock "${name}"`, async () => {
      const rows = await query("select get_lock(?, 0) as locked", [name]);
      return Number(rows[0]?.["locked"]) === 1;
    });
  } catch (error: unknown) {
    connection.release();
    throw error;
  }
  return {
    release: async (): Promise<void> => {
      try {
        await query("select release_lock(?)", [name]);
        connection.release();
      } catch {
        connection.destroy();
      }
    },
  };
}

async function acquireSqlite(orm: MikroORM<AbstractSqlDriver>, timeoutMs: number): Promise<Lease> {
  const dbName: string | undefined = orm.config.get("dbName");
  if (dbName === undefined || dbName === ":memory:" || dbName === "") {
    return { release: (): Promise<void> => Promise.resolve() };
  }

  // In-process: wait for earlier runs on the same file.
  const previous = sqliteQueues.get(dbName) ?? Promise.resolve();
  let releaseQueue: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = previous.then(() => current);
  sqliteQueues.set(dbName, tail);
  const finishQueue = (): void => {
    releaseQueue();
    if (sqliteQueues.get(dbName) === tail) {
      sqliteQueues.delete(dbName);
    }
  };

  const deadline = Date.now() + timeoutMs;
  const timer = new AbortController();
  const waited = await Promise.race([
    previous.then(() => true),
    // Cancelled below so a finished wait doesn't keep the process alive until the timeout.
    sleep(timeoutMs, false, { signal: timer.signal }).catch(() => false),
  ]);
  timer.abort();
  if (!waited) {
    finishQueue();
    throw timeoutError("sqlite", timeoutMs, "another migration in this process");
  }

  // Across processes: an exclusive lock file.
  const path = sqliteLockPath(dbName);
  const token = JSON.stringify({ pid: process.pid, host: hostname(), acquiredAt: Date.now(), nonce: Math.random() });
  try {
    await poll("sqlite", Math.max(0, deadline - Date.now()), `the lock file ${path}`, () =>
      Promise.resolve(tryCreateLockFile(path, token)),
    );
  } catch (error: unknown) {
    finishQueue();
    throw error;
  }
  return {
    release: (): Promise<void> => {
      try {
        if (readFileSync(path, "utf8") === token) {
          unlinkSync(path);
        }
      } catch {
        // Already gone: nothing to release.
      } finally {
        finishQueue();
      }
      return Promise.resolve();
    },
  };
}

function tryCreateLockFile(path: string, token: string): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error: unknown) {
    if ((error as { code?: unknown }).code !== "EEXIST") {
      throw error;
    }
  }
  if (isAbandoned(path)) {
    try {
      unlinkSync(path);
    } catch {
      // Another process removed or replaced it first; try again on the next poll.
    }
  }
  return false;
}

/** True when the lock file's owner is a dead process on this host, or the lock is too old. */
function isAbandoned(path: string): boolean {
  let owner: { pid?: unknown; host?: unknown; acquiredAt?: unknown };
  try {
    owner = JSON.parse(readFileSync(path, "utf8")) as typeof owner;
  } catch {
    // Unreadable or half-written: abandoned only if it stays that way (checked by age next time).
    return false;
  }
  if (typeof owner.acquiredAt === "number" && Date.now() - owner.acquiredAt > SQLITE_STALE_LOCK_MS) {
    return true;
  }
  if (owner.host === hostname() && typeof owner.pid === "number") {
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error: unknown) {
      return (error as { code?: unknown }).code === "ESRCH";
    }
  }
  return false;
}

async function poll(dialect: Dialect, timeoutMs: number, what: string, attempt: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await attempt()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw timeoutError(dialect, timeoutMs, what);
    }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
  }
}

function timeoutError(dialect: Dialect, timeoutMs: number, what: string): DatabaseMigrationError {
  return new DatabaseMigrationError(
    dialect,
    undefined,
    `Timed out after ${String(timeoutMs)} ms waiting for ${what}: another process is running migrations on this ${dialect} database.`,
  );
}
