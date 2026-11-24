import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseConnector, DatabaseError, type Dialect } from "../../src/index.js";
import { TcpProxy } from "../support/tcp-proxy.js";
import * as TestDatabases from "../support/test-databases.js";
import { withUrlParts } from "../support/urls.js";

/**
 * Phase 7 sweep: a real login whose password needs percent-encoding goes through every public
 * path. Each output must work and must never contain the password in raw or encoded form.
 * Outputs checked: thrown errors with their causes and stacks, verification reports, health
 * statuses, and MikroORM's debug log.
 */
const SECRET = "p@ss:w/rd%#?&é$x";
const SECRET_FORMS = [SECRET, encodeURIComponent(SECRET), encodeURIComponent(encodeURIComponent(SECRET))];
const USER = "diadem_special";
const NO_ENTITIES = { discovery: { warnWhenNoEntities: false } } as const;
const TEMP_ROOT = fileURLToPath(new URL("../.tmp", import.meta.url));

const connector = new DatabaseConnector();

interface Fixture {
  readonly dialect: Dialect;
  readonly adminUrl: string;
  readonly createUser: string[];
  readonly dropUser: string[];
}

const FIXTURES: readonly Fixture[] = [
  {
    dialect: "postgresql",
    adminUrl: TestDatabases.postgresUrl,
    createUser: [
      `drop role if exists ${USER}`,
      `create role ${USER} login password '${SECRET}'`,
      `grant connect on database diadem to ${USER}`,
      `grant create, usage on schema public to ${USER}`,
    ],
    dropUser: [`drop owned by ${USER}`, `drop role if exists ${USER}`],
  },
  {
    dialect: "mariadb",
    adminUrl: TestDatabases.mariadbRootUrl,
    createUser: [`drop user if exists '${USER}'@'%'`, `create user '${USER}'@'%' identified by '${SECRET}'`, `grant all on diadem.* to '${USER}'@'%'`],
    dropUser: [`drop user if exists '${USER}'@'%'`],
  },
];

async function runAsAdmin(url: string, statements: readonly string[]): Promise<void> {
  const orm = await connector.connect({ url, entities: [], orm: NO_ENTITIES });
  try {
    for (const sql of statements) {
      await orm.em.getConnection().execute(sql, [], "run");
    }
  } finally {
    await orm.close(true);
  }
}

/** Everything a caller could see or log from a value: own properties, message, stack and the cause chain. */
function visible(value: unknown): string {
  const parts: string[] = [];
  let current: unknown = value;
  for (let depth = 0; current !== undefined && depth < 8; depth++) {
    if (current instanceof Error) {
      parts.push(current.message, String(current.stack), JSON.stringify(current));
      current = current.cause;
    } else {
      parts.push(JSON.stringify(current));
      current = undefined;
    }
  }
  return parts.join("\n");
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected the call to fail");
}

describe.each(FIXTURES)("secret sweep on $dialect", (fixture) => {
  const url = withUrlParts(fixture.adminUrl, { password: SECRET }).replace(/\/\/[^:]+:/, `//${USER}:`);
  const outputs: { label: string; value: unknown }[] = [];
  const logs: string[] = [];

  beforeAll(async () => {
    await runAsAdmin(fixture.adminUrl, fixture.createUser);
  });

  afterAll(async () => {
    await runAsAdmin(fixture.adminUrl, fixture.dropUser);
    for (const { label, value } of outputs) {
      for (const form of SECRET_FORMS) {
        expect(visible(value), `${label} leaked the password`).not.toContain(form);
      }
    }
    for (const form of SECRET_FORMS) {
      expect(logs.join("\n"), "debug log leaked the password").not.toContain(form);
    }
  });

  it("connects with a password that needs percent-encoding", async () => {
    expect(new URL(url).password).toBe(encodeURIComponent(SECRET));
    const orm = await connector.connect({
      url,
      entities: [],
      orm: { ...NO_ENTITIES, debug: true, logger: (line: string): void => void logs.push(line) },
    });
    try {
      await orm.em.getConnection().execute("select 1");
    } finally {
      await orm.close(true);
    }
  });

  it("verifies successfully, and the report hides the password", async () => {
    const report = await connector.verify({ url });
    outputs.push({ label: "verify (valid)", value: report });
    expect(report.ok).toBe(true);
    expect(report.target).toContain(`${USER}:***@`);
  });

  it("hides the password in every connect() failure", async () => {
    const port = await TcpProxy.freePort();
    const failures = [
      ["unreachable", withUrlParts(url, { port })],
      ["missing database", withUrlParts(url, { database: "diadem_absent_db" })],
      ["tls required", withUrlParts(url, { search: "?sslmode=require" })],
      ["unsupported parameter", withUrlParts(url, { search: `?${encodeURIComponent(SECRET)}=1` })],
    ] as const;
    for (const [label, failingUrl] of failures) {
      const error = await caught(connector.connect({ url: failingUrl, entities: [], orm: NO_ENTITIES }));
      expect(error, label).toBeInstanceOf(DatabaseError);
      outputs.push({ label: `connect (${label})`, value: error });
    }
  });

  it("hides the password in failing verification reports", async () => {
    const port = await TcpProxy.freePort();
    for (const [label, failingUrl] of [
      ["unreachable", withUrlParts(url, { port })],
      ["missing database", withUrlParts(url, { database: "diadem_absent_db" })],
      ["higher minimum", url],
    ] as const) {
      const report = await connector.verify({ url: failingUrl, ...(label === "higher minimum" ? { minimumVersion: "99" } : {}) });
      expect(report.ok, label).toBe(false);
      outputs.push({ label: `verify (${label})`, value: report });
    }
  });

  it("hides the password in unhealthy statuses", async () => {
    const proxy = new TcpProxy("127.0.0.1", Number(new URL(url).port));
    const port = await proxy.listen();
    const orm = await connector.connect({ url: withUrlParts(url, { host: "127.0.0.1", port }), entities: [], orm: NO_ENTITIES });
    try {
      await proxy.close();
      const status = await connector.checkHealth(orm, { timeoutMs: 3_000 });
      expect(status.healthy).toBe(false);
      outputs.push({ label: "checkHealth (unavailable)", value: status });
    } finally {
      await orm.close(true).catch(() => undefined);
    }
  });

  it("hides the password in migration errors", async () => {
    mkdirSync(TEMP_ROOT, { recursive: true });
    const basePath = mkdtempSync(join(TEMP_ROOT, "sweep-"));
    mkdirSync(join(basePath, fixture.dialect));
    writeFileSync(
      join(basePath, fixture.dialect, "Migration20261123000001_leaky.js"),
      `import { Migration } from '@mikro-orm/migrations';
export class Migration20261123000001_leaky extends Migration {
  name = 'Migration20261123000001_leaky';
  async up() { throw new Error('migration failed while connected with ${url}'); }
}
`,
    );
    const orm = await connector.connect({ url, entities: [], orm: NO_ENTITIES });
    try {
      const error = await caught(connector.migrate(orm, { basePath }));
      expect(error).toBeInstanceOf(DatabaseError);
      expect((error as Error).message).toContain(`${USER}:***@`);
      outputs.push({ label: "migrate (failing migration)", value: error });
    } finally {
      await orm.close(true);
      rmSync(basePath, { recursive: true, force: true });
    }
  });
});
