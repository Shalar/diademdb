import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ConnectionUrlParser, DatabaseConnector, type CheckStatus, type Dialect, type VerificationReport } from "../../src/index.js";
import { DriverLoader } from "../../src/drivers/driver-loader.js";
import { DatabaseVerifier } from "../../src/verification/database-verifier.js";
import { settledNetworkHandleCount } from "../support/open-handles.js";
import { TcpProxy } from "../support/tcp-proxy.js";
import * as TestDatabases from "../support/test-databases.js";
import { uniqueSuffix, withUrlParts } from "../support/urls.js";

const connector = new DatabaseConnector();

const SCRATCH_TABLE_QUERIES: Readonly<Record<Dialect, string>> = {
  postgresql: "select table_name as t from information_schema.tables where substr(table_name, 1, 14) = 'diadem_verify_'",
  mariadb:
    "select table_name as t from information_schema.tables where table_schema = database() and substr(table_name, 1, 14) = 'diadem_verify_'",
  sqlite: "select name as t from sqlite_master where type = 'table' and substr(name, 1, 14) = 'diadem_verify_'",
};

/** Scratch tables left in the database at `url`; must always be empty after verify(). */
async function leftoverScratchTables(url: string, dialect: Dialect): Promise<string[]> {
  const orm = await connector.connect({ url, entities: [], orm: { discovery: { warnWhenNoEntities: false } } });
  try {
    const rows = await orm.em.getConnection().execute<{ t: string }[]>(SCRATCH_TABLE_QUERIES[dialect]);
    return rows.map((row) => row.t);
  } finally {
    await orm.close(true);
  }
}

function statuses(report: VerificationReport): CheckStatus[] {
  return report.orderedChecks.map((check) => check.status);
}

/** A verifier whose JSON step fails after the scratch table exists, to prove cleanup still happens. */
function verifierFailingAfterCreate(): DatabaseVerifier {
  return new DatabaseVerifier(new ConnectionUrlParser(), new DriverLoader(), {
    afterScratchTableCreated: () => Promise.reject(new Error("injected failure while the scratch table exists")),
  });
}

const SERVERS = [
  { dialect: "postgresql", url: TestDatabases.postgresUrl, readonlyUrl: TestDatabases.postgresReadonlyUrl, product: "PostgreSQL" },
  { dialect: "mariadb", url: TestDatabases.mariadbUrl, readonlyUrl: TestDatabases.mariadbReadonlyUrl, product: "MariaDB" },
] as const;

describe.each(SERVERS)("verify() on $dialect", (server) => {
  it("passes every check on a valid database and leaves nothing behind", async () => {
    const baseline = await settledNetworkHandleCount(0);
    const report = await connector.verify({ url: server.url });

    expect(statuses(report)).toEqual(["passed", "passed", "passed", "passed", "passed"]);
    expect(report.ok).toBe(true);
    expect(report.dialect).toBe(server.dialect);
    expect(report.target).toContain(":***@");
    expect(report.checks.credentials.message).toMatch(/Authenticated as "diadem"/);
    expect(report.checks.serverVersion.details).toMatchObject({ product: server.product, minimum: server.dialect === "postgresql" ? "15" : "10.11" });
    expect(report.checks.serverVersion.details.detected).toMatch(/^\d+\.\d+/);
    expect(report.checks.permissions.details.scratchTable).toMatch(/^diadem_verify_[0-9a-f]{12}$/);
    expect(report.checks.permissions.details.scratchTableRemoved).toBe(true);
    expect(report.durationMs).toBeGreaterThanOrEqual(0);

    expect(await leftoverScratchTables(server.url, server.dialect)).toEqual([]);
    expect(await settledNetworkHandleCount(baseline)).toBeLessThanOrEqual(baseline);
  });

  it("fails the credentials check for a wrong password, skips the rest, and hides the password", async () => {
    const wrongPassword = `Wr0ng-${uniqueSuffix()}`;
    const report = await connector.verify({ url: withUrlParts(server.url, { password: wrongPassword }) });

    expect(statuses(report)).toEqual(["passed", "failed", "skipped", "skipped", "skipped"]);
    expect(report.checks.credentials.details.failureKind).toBe("authentication");
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(wrongPassword);
    for (const password of TestDatabases.knownPasswords) {
      expect(serialized).not.toContain(password);
    }
  });

  it("fails the connection check for an unreachable host and skips the rest", async () => {
    const port = await TcpProxy.freePort();
    const report = await connector.verify({ url: withUrlParts(server.url, { port }), connectTimeoutMs: 2_000 });

    expect(statuses(report)).toEqual(["failed", "skipped", "skipped", "skipped", "skipped"]);
    expect(report.checks.connection.details.failureKind).toBe("unreachable");
    expect(JSON.stringify(report)).not.toContain("diadem_test_pw");
  });

  it("fails only the version check when the caller's minimum is higher than the server", async () => {
    const report = await connector.verify({ url: server.url, minimumVersion: "99" });

    expect(statuses(report)).toEqual(["passed", "passed", "failed", "passed", "passed"]);
    expect(report.ok).toBe(false);
    expect(report.checks.serverVersion.message).toMatch(/older than the required minimum 99/);
    expect(report.checks.serverVersion.details.minimum).toBe("99");
  });

  it("accepts a caller's lower minimum", async () => {
    const report = await connector.verify({ url: server.url, minimumVersion: "9" });
    expect(report.checks.serverVersion.status).toBe("passed");
  });

  it("fails the permissions check for a user without create-table permission and skips JSON", async () => {
    const report = await connector.verify({ url: server.readonlyUrl });

    expect(statuses(report)).toEqual(["passed", "passed", "passed", "failed", "skipped"]);
    expect(report.checks.permissions.message).toMatch(/may not create tables/);
    expect(await leftoverScratchTables(server.url, server.dialect)).toEqual([]);
  });

  it("drops the scratch table even when a later check fails", async () => {
    const report = await verifierFailingAfterCreate().verify({ url: server.url });

    expect(report.checks.json).toMatchObject({ status: "failed" });
    expect(report.checks.json.message).toContain("injected failure");
    expect(report.checks.permissions).toMatchObject({ status: "passed", details: { scratchTableRemoved: true } });
    expect(await leftoverScratchTables(server.url, server.dialect)).toEqual([]);
  });
});

describe("verify() on sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "diadem-verify-"));
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("passes every check on a valid database file; credentials are not applicable", async () => {
    const url = `sqlite:${join(directory, "valid.db")}`;
    const report = await connector.verify({ url });

    expect(statuses(report)).toEqual(["passed", "notApplicable", "passed", "passed", "passed"]);
    expect(report.ok).toBe(true);
    expect(report.checks.serverVersion.details).toMatchObject({ product: "SQLite", minimum: "3.35" });
    expect(await leftoverScratchTables(url, "sqlite")).toEqual([]);
  });

  it("passes on an in-memory database", async () => {
    expect((await connector.verify({ url: "sqlite::memory:" })).ok).toBe(true);
  });

  it("fails the connection check for a missing directory", async () => {
    const report = await connector.verify({ url: `sqlite:${join(directory, "missing", "app.db")}` });

    expect(statuses(report)).toEqual(["failed", "notApplicable", "skipped", "skipped", "skipped"]);
    expect(report.checks.connection.details.failureKind).toBe("sqliteFile");
  });

  it("fails only the version check when the caller's minimum is higher", async () => {
    const report = await connector.verify({ url: "sqlite::memory:", minimumVersion: "4" });
    expect(statuses(report)).toEqual(["passed", "notApplicable", "failed", "passed", "passed"]);
  });

  it.skipIf(process.getuid?.() === 0)("fails the permissions check for a read-only database file", async () => {
    const file = join(directory, "readonly.db");
    const orm = await connector.connect({ url: `sqlite:${file}`, entities: [], orm: { discovery: { warnWhenNoEntities: false } } });
    await orm.em.getConnection().execute("create table existing (id integer primary key)", [], "run");
    await orm.close(true);
    chmodSync(file, 0o444);
    try {
      const report = await connector.verify({ url: `sqlite:${file}` });
      expect(statuses(report)).toEqual(["passed", "notApplicable", "passed", "failed", "skipped"]);
      expect(report.checks.permissions.message).toMatch(/may not create tables/);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it("drops the scratch table even when a later check fails", async () => {
    const url = `sqlite:${join(directory, "cleanup.db")}`;
    const report = await verifierFailingAfterCreate().verify({ url });

    expect(report.checks.json.status).toBe("failed");
    expect(report.checks.permissions.details.scratchTableRemoved).toBe(true);
    expect(await leftoverScratchTables(url, "sqlite")).toEqual([]);
  });
});
