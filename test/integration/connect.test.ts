import { rmSync } from "node:fs";
import { join } from "node:path";
import type { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import { afterAll, afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { DatabaseConnectionError, DatabaseConnector, type ConnectOptions, type Dialect } from "../../src/index.js";
import { settledNetworkHandleCount } from "../support/open-handles.js";
import { TcpProxy } from "../support/tcp-proxy.js";
import { createNoteEntity } from "../support/test-entities.js";
import * as TestDatabases from "../support/test-databases.js";
import { uniqueSuffix, withUrlParts } from "../support/urls.js";

interface ServerFixture {
  readonly dialect: Dialect;
  readonly url: string;
  readonly port: number;
  readonly databaseExistsSql: (name: string) => string;
}

const SERVERS: readonly ServerFixture[] = [
  {
    dialect: "postgresql",
    url: TestDatabases.postgresUrl,
    port: Number(new URL(TestDatabases.postgresUrl).port),
    databaseExistsSql: (name) => `select datname from pg_database where datname = '${name}'`,
  },
  {
    dialect: "mariadb",
    url: TestDatabases.mariadbUrl,
    port: Number(new URL(TestDatabases.mariadbUrl).port),
    databaseExistsSql: (name) => `select schema_name from information_schema.schemata where schema_name = '${name}'`,
  },
];

const connector = new DatabaseConnector();
const Note = createNoteEntity("diadem_connect_note");

async function connectError(options: ConnectOptions): Promise<DatabaseConnectionError> {
  try {
    const orm = await connector.connect(options);
    await orm.close(true);
  } catch (error: unknown) {
    if (error instanceof DatabaseConnectionError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected connect() to fail");
}

/** Every place a secret could leak from a thrown error. */
function everythingVisibleIn(error: Error): string {
  const cause = error.cause instanceof Error ? `${error.cause.message}\n${String(error.cause.stack)}` : "";
  return [error.message, String(error.stack), JSON.stringify(error), cause].join("\n");
}

async function saveAndReadNote(orm: MikroORM<AbstractSqlDriver>): Promise<void> {
  await orm.schema.drop();
  await orm.schema.create();
  try {
    const writer = orm.em.fork();
    writer.create(Note, { body: "hello", meta: { tags: ["a", "b"], n: 1 }, pinned: true });
    await writer.flush();

    const found = await orm.em.fork().findOneOrFail(Note, { body: "hello" });
    expect(found).toMatchObject({ body: "hello", meta: { tags: ["a", "b"], n: 1 }, pinned: true });
  } finally {
    await orm.schema.drop();
  }
}

describe.each(SERVERS)("connect() on $dialect", (server) => {
  let proxies: TcpProxy[] = [];

  beforeEach(() => {
    proxies = [];
  });
  afterEach(async () => {
    await Promise.all(proxies.map(async (p) => p.close()));
  });

  function proxy(mode: "forward" | "drop" | "stall" = "forward"): TcpProxy {
    const created = new TcpProxy("127.0.0.1", server.port, mode);
    proxies.push(created);
    return created;
  }

  it("returns a working MikroORM instance that saves and reads an entity", async () => {
    const orm = await connector.connect({ url: server.url, entities: [Note] });
    try {
      expect(await orm.isConnected()).toBe(true);
      await saveAndReadNote(orm);
    } finally {
      await orm.close(true);
    }
  });

  it("throws a typed error for an unreachable database and leaves no connection open", async () => {
    // Let sockets from earlier tests finish closing first, so the baseline is the true floor.
    const baseline = await settledNetworkHandleCount(0);
    const port = await TcpProxy.freePort();
    const error = await connectError({ url: withUrlParts(server.url, { port }), entities: [Note] });

    expect(error.dialect).toBe(server.dialect);
    expect(error.kind).toBe("unreachable");
    expect(error.attempts).toBe(1);
    expect(error.message).toContain("could not be reached");
    expect(await settledNetworkHandleCount(baseline)).toBeLessThanOrEqual(baseline);
  });

  it("rejects a wrong password without retrying, and never reveals either password", async () => {
    const wrongPassword = `Wr0ng-Secret-${uniqueSuffix()}`;
    const started = Date.now();
    const error = await connectError({
      url: withUrlParts(server.url, { password: wrongPassword }),
      entities: [Note],
      retry: { attempts: 5, delayMs: 2_000 },
    });

    expect(error.kind).toBe("authentication");
    expect(error.attempts).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_000);
    const visible = everythingVisibleIn(error);
    expect(visible).not.toContain(wrongPassword);
    expect(visible).not.toContain(encodeURIComponent(wrongPassword));
  });

  it("never reveals the real password when the database is unreachable", async () => {
    const port = await TcpProxy.freePort();
    const error = await connectError({ url: withUrlParts(server.url, { port }), entities: [Note] });
    for (const password of TestDatabases.knownPasswords) {
      expect(everythingVisibleIn(error)).not.toContain(password);
    }
    expect(error.message).toContain(":***@");
  });

  it("never lets MikroORM's debug logging reveal the password", async () => {
    const logs: string[] = [];
    const logger = (message: string): void => {
      logs.push(message);
    };
    const orm = await connector.connect({ url: server.url, entities: [Note], orm: { debug: true, logger } });
    await orm.em.getConnection().execute("select 1");
    await orm.close(true);
    const port = await TcpProxy.freePort();
    await connectError({ url: withUrlParts(server.url, { port }), entities: [Note], orm: { debug: true, logger } });

    expect(logs.length).toBeGreaterThan(0);
    for (const password of TestDatabases.knownPasswords) {
      expect(logs.join("\n")).not.toContain(password);
    }
  });

  it("reports a missing database and does not create it", async () => {
    const missing = `diadem_missing_${uniqueSuffix()}`;
    const error = await connectError({ url: withUrlParts(server.url, { database: missing }), entities: [Note] });

    expect(error.kind).toBe("databaseNotFound");
    expect(error.attempts).toBe(1);

    const orm = await connector.connect({ url: server.url, entities: [Note] });
    try {
      const rows = await orm.em.getConnection().execute(server.databaseExistsSql(missing));
      expect(rows).toEqual([]);
    } finally {
      await orm.close(true);
    }
  });

  it("fails fast when sslmode=require but the server does not offer TLS", async () => {
    const error = await connectError({
      url: withUrlParts(server.url, { search: "?sslmode=require" }),
      entities: [Note],
      retry: { attempts: 3, delayMs: 1_000 },
    });
    expect(error.kind).toBe("tls");
    expect(error.attempts).toBe(1);
  });

  it("makes exactly one attempt without a retry policy, and the configured number with one", async () => {
    const single = proxy("drop");
    const singlePort = await single.listen();
    const once = await connectError({ url: withUrlParts(server.url, { host: "127.0.0.1", port: singlePort }), entities: [Note] });
    expect(once.attempts).toBe(1);
    expect(once.kind).toBe("unreachable");
    const perAttempt = single.connectionCount;
    expect(perAttempt).toBeGreaterThan(0);

    const repeated = proxy("drop");
    const repeatedPort = await repeated.listen();
    const thrice = await connectError({
      url: withUrlParts(server.url, { host: "127.0.0.1", port: repeatedPort }),
      entities: [Note],
      retry: { attempts: 3, delayMs: 10 },
    });
    expect(thrice.attempts).toBe(3);
    expect(repeated.connectionCount).toBe(perAttempt * 3);
  });

  it("with retries, succeeds once the database becomes available within the limit", async () => {
    const port = await TcpProxy.freePort();
    const late = proxy("forward");
    const appears = (async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await late.listen(port);
    })();

    const orm = await connector.connect({
      url: withUrlParts(server.url, { host: "127.0.0.1", port }),
      entities: [Note],
      retry: { attempts: 30, delayMs: 100 },
    });
    try {
      await appears;
      expect(late.connectionCount).toBeGreaterThan(0);
      expect(await orm.isConnected()).toBe(true);
    } finally {
      await orm.close(true);
    }
  });

  it("with retries, fails with a typed error when the database never becomes available", async () => {
    const port = await TcpProxy.freePort();
    const started = Date.now();
    const error = await connectError({
      url: withUrlParts(server.url, { port }),
      entities: [Note],
      retry: { attempts: 3, delayMs: 100 },
    });
    expect(error.kind).toBe("unreachable");
    expect(error.attempts).toBe(3);
    expect(error.message).toContain("3 attempts");
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
  });

  it("ignores MIKRO_ORM_* environment variables that would redirect the connection", async () => {
    const overrides: Record<string, string> = {
      MIKRO_ORM_HOST: "env-host.invalid",
      MIKRO_ORM_PORT: "1",
      MIKRO_ORM_USER: "env_user",
      MIKRO_ORM_PASSWORD: "env_password_should_not_be_used",
      MIKRO_ORM_DB_NAME: "env_db",
      MIKRO_ORM_CLIENT_URL: "postgresql://env_user:env@env-host.invalid:1/env_db",
    };
    const saved = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    try {
      const orm = await connector.connect({ url: server.url, entities: [Note] });
      await orm.close(true);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- restoring the environment exactly
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it("does not resolve IPv6 bracket hosts as DNS names", async () => {
    // The test containers listen on 127.0.0.1 only, so this can't connect, but it must fail
    // as a refused or unreachable address, not as a DNS lookup of the literal "[::1]".
    const error = await connectError({ url: withUrlParts(server.url, { host: "[::1]" }), entities: [Note] });
    expect(error.kind).toBe("unreachable");
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error & { code?: string }).code).not.toBe("ENOTFOUND");
  });
});

describe("connect() on sqlite", () => {
  const directory = TestDatabases.createSqliteDirectory();
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("returns a working MikroORM instance that saves and reads an entity", async () => {
    const orm = await connector.connect({ url: `sqlite:${join(directory, "connect.db")}`, entities: [Note] });
    try {
      await saveAndReadNote(orm);
    } finally {
      await orm.close(true);
    }
  });

  it("supports in-memory databases", async () => {
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [Note] });
    try {
      await saveAndReadNote(orm);
    } finally {
      await orm.close(true);
    }
  });

  it("resolves relative paths against the connector's base directory", async () => {
    const relative = new DatabaseConnector({ baseDirectory: directory });
    const orm = await relative.connect({ url: "sqlite:relative.db", entities: [Note] });
    try {
      expect(orm.config.get("dbName")).toBe(join(directory, "relative.db"));
    } finally {
      await orm.close(true);
    }
  });

  it("throws a typed error for a missing directory and does not retry it", async () => {
    const error = await connectError({
      url: `sqlite:${join(directory, "does-not-exist", "app.db")}`,
      entities: [Note],
      retry: { attempts: 3, delayMs: 1_000 },
    });
    expect(error.dialect).toBe("sqlite");
    expect(error.kind).toBe("sqliteFile");
    expect(error.attempts).toBe(1);
  });
});

describe("connect() types", () => {
  it("returns MikroORM typed with the SQL driver", () => {
    expectTypeOf<ReturnType<DatabaseConnector["connect"]>>().toEqualTypeOf<Promise<MikroORM<AbstractSqlDriver>>>();
  });
});
