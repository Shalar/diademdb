import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MikroORM } from "@mikro-orm/sqlite";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { DatabaseConnector, type Dialect, type HealthStatus } from "../../src/index.js";
import { TcpProxy } from "../support/tcp-proxy.js";
import { createNoteEntity } from "../support/test-entities.js";
import * as TestDatabases from "../support/test-databases.js";
import { withUrlParts } from "../support/urls.js";

const connector = new DatabaseConnector();
const Note = createNoteEntity("diadem_health_note");

const SERVERS: readonly { dialect: Dialect; url: string }[] = [
  { dialect: "postgresql", url: TestDatabases.postgresUrl },
  { dialect: "mariadb", url: TestDatabases.mariadbUrl },
];

describe.each(SERVERS)("checkHealth() on $dialect", ({ dialect, url }) => {
  let proxy: TcpProxy | undefined;
  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
  });

  async function connectThroughProxy(): Promise<{ orm: Awaited<ReturnType<DatabaseConnector["connect"]>>; proxy: TcpProxy }> {
    const created = new TcpProxy("127.0.0.1", Number(new URL(url).port));
    proxy = created;
    const port = await created.listen();
    const orm = await connector.connect({ url: withUrlParts(url, { host: "127.0.0.1", port }), entities: [Note] });
    return { orm, proxy: created };
  }

  it("reports healthy on a live connection", async () => {
    const orm = await connector.connect({ url, entities: [Note] });
    try {
      const status = await connector.checkHealth(orm);
      expect(status).toMatchObject({ healthy: true, dialect });
      expect(status.latencyMs).toBeGreaterThanOrEqual(0);
      expect(status.checkedAt).toBeInstanceOf(Date);
    } finally {
      await orm.close(true);
    }
  });

  it("reports unhealthy without throwing once the database is unavailable", async () => {
    const { orm, proxy: running } = await connectThroughProxy();
    try {
      expect((await connector.checkHealth(orm)).healthy).toBe(true);
      await running.close();

      const status = await connector.checkHealth(orm, { timeoutMs: 3_000 });
      expect(status.healthy).toBe(false);
      if (!status.healthy) {
        expect(status.reason).toBe("unreachable");
        expect(status.dialect).toBe(dialect);
        for (const password of TestDatabases.knownPasswords) {
          expect(status.message).not.toContain(password);
        }
      }
    } finally {
      await orm.close(true);
    }
  });

  it("reports a timeout when the database stops answering", async () => {
    const { orm, proxy: running } = await connectThroughProxy();
    try {
      running.setMode("stall");
      const started = Date.now();
      const status = await connector.checkHealth(orm, { timeoutMs: 300 });
      expect(status).toMatchObject({ healthy: false, reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await running.close();
      // The stalled probe is still in flight. Destroying the proxy fails it, and mysql2/Kysely
      // re-throw that from close(). checkHealth() itself has already returned.
      await orm.close(true).catch((error: unknown) => {
        expect(String(error)).toMatch(/Connection lost|terminated/i);
      });
    }
  });
});

describe("checkHealth() on sqlite", () => {
  it("reports healthy on a live connection", async () => {
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [Note] });
    try {
      expect(await connector.checkHealth(orm)).toMatchObject({ healthy: true, dialect: "sqlite" });
    } finally {
      await orm.close(true);
    }
  });

  it("reports unhealthy without throwing once the database file's directory is gone", async () => {
    const directory = mkdtempSync(join(tmpdir(), "diadem-health-"));
    const orm = await connector.connect({ url: `sqlite:${join(directory, "app.db")}`, entities: [Note] });
    try {
      await orm.close(true);
      rmSync(directory, { recursive: true, force: true });

      const status = await connector.checkHealth(orm);
      expect(status).toMatchObject({ healthy: false, reason: "sqliteFile", dialect: "sqlite" });
    } finally {
      await orm.close(true);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recognises the dialect of an ORM that connect() did not create", async () => {
    const orm = await MikroORM.init({ dbName: ":memory:", entities: [Note] });
    try {
      expect(await connector.checkHealth(orm)).toMatchObject({ healthy: true, dialect: "sqlite" });
    } finally {
      await orm.close(true);
    }
  });

  it("reports invalid options as unhealthy rather than throwing", async () => {
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [Note] });
    try {
      expect(await connector.checkHealth(orm, { timeoutMs: -1 })).toMatchObject({ healthy: false, reason: "configuration" });
    } finally {
      await orm.close(true);
    }
  });
});

describe("checkHealth() types", () => {
  it("narrows on healthy", () => {
    expectTypeOf<Extract<HealthStatus, { healthy: false }>>().toHaveProperty("reason");
    expectTypeOf<Extract<HealthStatus, { healthy: true }>>().not.toHaveProperty("reason");
  });
});
