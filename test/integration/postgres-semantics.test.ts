import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EntitySchema } from "@mikro-orm/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DIALECTS, DatabaseConnector, type Dialect } from "../../src/index.js";
import { MigrationGenerator } from "../../src/generator.js";
import { createFreshDatabase } from "../support/fresh-databases.js";

/**
 * The original goal of @diademwom/db: describe a table once with PostgreSQL semantics
 * (UUID keys, JSONB, TIMESTAMPTZ, real booleans, NUMERIC, NULL) and store it on SQLite, or
 * MariaDB, without the app noticing. MikroORM's portable types are written once and give
 * native Postgres types on Postgres and the closest equivalent elsewhere.
 *
 * Runs under a non-UTC time zone: an instant must come back as the same instant everywhere,
 * not shifted by the process's offset.
 */
const TEST_TIME_ZONE = "Pacific/Auckland"; // UTC+13 in November, with daylight saving
const originalTimeZone = process.env["TZ"];
process.env["TZ"] = TEST_TIME_ZONE;

interface AuditLog {
  id: string;
  action: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  isSuccess: boolean;
  amount: string;
  note: string | null;
}

/** The AuditLog from the original README, written once for every dialect. */
const AuditLogEntity = new EntitySchema<AuditLog>({
  name: "AuditLog",
  tableName: "audit_logs",
  properties: {
    id: { type: "uuid", primary: true, onCreate: (): string => randomUUID() },
    action: { type: "string" },
    metadata: { type: "json" },
    createdAt: { type: "datetime", length: 3, onCreate: (): Date => new Date() },
    isSuccess: { type: "boolean" },
    amount: { type: "decimal", precision: 12, scale: 2 },
    note: { type: "text", nullable: true },
  },
});

const METADATA = {
  user: { id: "a7c1…", roles: ["admin", "auditor"] },
  ip: "203.0.113.9",
  message: "Grüße ✓ 日本語 \"quoted\" back\\slash",
  attempts: 3,
  ratio: 0.125,
  flags: { mfa: true, locked: false },
  nothing: null,
  nested: [[1, 2], { deep: { deeper: [true] } }],
};
/** An instant with milliseconds, near a date boundary in the test time zone. */
const CREATED_AT = new Date("2026-11-23T11:59:59.987Z");

const TEMP_ROOT = fileURLToPath(new URL("../.tmp", import.meta.url));
const connector = new DatabaseConnector();
let basePath: string;

beforeAll(async () => {
  mkdirSync(TEMP_ROOT, { recursive: true });
  basePath = mkdtempSync(join(TEMP_ROOT, "pg-semantics-"));
  const result = await new MigrationGenerator().generate({ entities: [AuditLogEntity], basePath, name: "audit_logs" });
  expect(result.status).toBe("created");
});

afterAll(() => {
  rmSync(basePath, { recursive: true, force: true });
  if (originalTimeZone === undefined) {
    delete process.env["TZ"];
  } else {
    process.env["TZ"] = originalTimeZone;
  }
});

/** The single generated migration for a dialect. */
function generatedSql(dialect: Dialect): string {
  const directory = join(basePath, dialect);
  const files = readdirSync(directory).filter((file) => file.endsWith(".js"));
  if (files.length !== 1 || files[0] === undefined) {
    throw new Error(`expected one migration in ${directory}, found ${String(files.length)}`);
  }
  // Statements sit in template literals in the file, so backticks are escaped there.
  return readFileSync(join(directory, files[0]), "utf8").replaceAll("\\`", "`");
}

describe("one Postgres-style table definition", () => {
  it("generates native PostgreSQL types on Postgres", () => {
    const sql = generatedSql("postgresql");
    expect(sql).toContain('"id" uuid not null');
    expect(sql).toContain('"metadata" jsonb not null');
    expect(sql).toContain('"created_at" timestamptz(3) not null');
    expect(sql).toContain('"is_success" boolean not null');
    expect(sql).toContain('"amount" numeric(12,2) not null');
    expect(sql).toContain('"note" text null');
  });

  it("generates the closest SQLite equivalents for the same definition", () => {
    const sql = generatedSql("sqlite");
    expect(sql).toContain("`id` text not null");
    expect(sql).toContain("`metadata` json not null");
    expect(sql).toContain("`is_success` integer not null");
  });
});

describe.each(DIALECTS)("Postgres semantics stored on %s", (dialect) => {
  it("round-trips UUID, JSONB, TIMESTAMPTZ, boolean, numeric and NULL exactly", async () => {
    const database = await createFreshDatabase(dialect);
    try {
      const orm = await connector.connect({ url: database.url, entities: [AuditLogEntity] });
      try {
        expect((await connector.migrate(orm, { basePath })).applied).toHaveLength(1);

        const writer = orm.em.fork();
        const failed = writer.create(AuditLogEntity, {
          action: "login",
          metadata: METADATA,
          createdAt: CREATED_AT,
          isSuccess: false,
          amount: "1234.50",
          note: null,
        });
        const succeeded = writer.create(AuditLogEntity, {
          action: "logout",
          metadata: {},
          createdAt: new Date(CREATED_AT.getTime() + 1),
          isSuccess: true,
          amount: "0.00",
          note: "ok",
        });
        await writer.flush();
        expect(failed.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

        // A fresh EntityManager, so values come from the database rather than the identity map.
        const reader = orm.em.fork();
        const found = await reader.findOneOrFail(AuditLogEntity, { id: failed.id });
        expect(found.id).toBe(failed.id);
        expect(found.metadata).toEqual(METADATA);
        expect(found.createdAt).toBeInstanceOf(Date);
        expect(found.createdAt.toISOString()).toBe(CREATED_AT.toISOString());
        expect(found.isSuccess).toBe(false);
        expect(typeof found.isSuccess).toBe("boolean");
        if (dialect === "sqlite") {
          // SQLite has no exact decimal type: see the known-limitation test below.
          expect(Number(found.amount)).toBe(1234.5);
        } else {
          expect(found.amount).toBe("1234.50");
        }
        expect(found.note).toBeNull();

        // Postgres-style queries work the same: boolean filters, NULL checks, time ordering and ranges.
        expect((await reader.find(AuditLogEntity, { isSuccess: true })).map((log) => log.id)).toEqual([succeeded.id]);
        expect((await reader.find(AuditLogEntity, { note: null })).map((log) => log.id)).toEqual([failed.id]);
        expect((await reader.find(AuditLogEntity, {}, { orderBy: { createdAt: "desc" } })).map((log) => log.action)).toEqual([
          "logout",
          "login",
        ]);
        expect(await reader.count(AuditLogEntity, { createdAt: { $gt: CREATED_AT } })).toBe(1);
      } finally {
        await orm.close(true);
      }
    } finally {
      await database.dispose();
    }
  });
});

describe("what SQLite actually stores", () => {
  it("keeps the values in portable SQLite columns that any SQLite tool can read", async () => {
    const database = await createFreshDatabase("sqlite");
    try {
      const orm = await connector.connect({ url: database.url, entities: [AuditLogEntity] });
      try {
        await connector.migrate(orm, { basePath });
        const em = orm.em.fork();
        const log = em.create(AuditLogEntity, {
          action: "login",
          metadata: METADATA,
          createdAt: CREATED_AT,
          isSuccess: true,
          amount: "9.99",
          note: null,
        });
        await em.flush();

        const columns = await orm.em
          .getConnection()
          .execute<{ name: string; type: string }[]>("select name, type from pragma_table_info('audit_logs')");
        expect(Object.fromEntries(columns.map((c) => [c.name, c.type.toLowerCase()]))).toMatchObject({
          id: "text",
          metadata: "json",
          is_success: "integer",
          note: "text",
        });

        const [raw] = await orm.em.getConnection().execute<Record<string, unknown>[]>("select * from audit_logs");
        expect(raw?.["id"]).toBe(log.id);
        expect(JSON.parse(String(raw?.["metadata"]))).toEqual(METADATA);
        expect(raw?.["is_success"]).toBe(1);
        expect(raw?.["note"]).toBeNull();
        // SQLite has no timestamp type: the instant is kept without loss.
        const storedTime = raw?.["created_at"];
        const asDate = typeof storedTime === "number" ? new Date(storedTime) : new Date(String(storedTime));
        expect(asDate.getTime()).toBe(CREATED_AT.getTime());
        // SQLite's own JSON functions can query the stored document.
        const [viaJson] = await orm.em
          .getConnection()
          .execute<{ v: string }[]>("select json_extract(metadata, '$.user.roles[1]') as v from audit_logs");
        expect(viaJson?.v).toBe("auditor");
      } finally {
        await orm.close(true);
      }
    } finally {
      await database.dispose();
    }
  });

  it("KNOWN LIMITATION: stores numeric/decimal as floating point, losing precision", async () => {
    // Postgres numeric and MariaDB decimal are exact. SQLite gives numeric(p,s) NUMERIC
    // affinity, which converts the value to a float (REAL, or INTEGER when it fits). Exact amounts (e.g. money) need a different
    // representation on SQLite, such as integer minor units. See docs/DECISIONS.md.
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [AuditLogEntity] });
    try {
      await connector.migrate(orm, { basePath });
      const em = orm.em.fork();
      const exact = "123456789012345678.91";
      const log = em.create(AuditLogEntity, { action: "x", metadata: {}, createdAt: CREATED_AT, isSuccess: true, amount: exact, note: null });
      await em.flush();

      const found = await orm.em.fork().findOneOrFail(AuditLogEntity, { id: log.id });
      expect(found.amount).not.toBe(exact);
      expect(found.amount).toBe("123456789012345680");
      const [raw] = await orm.em.getConnection().execute<{ t: string }[]>("select typeof(amount) as t from audit_logs");
      // NUMERIC affinity keeps it as a number (here the rounded value even fits an integer), never as exact text.
      expect(["real", "integer"]).toContain(raw?.t);
    } finally {
      await orm.close(true);
    }
  });

  it("stores timestamps as integer epoch milliseconds and booleans as 0/1", async () => {
    const orm = await connector.connect({ url: "sqlite::memory:", entities: [AuditLogEntity] });
    try {
      await connector.migrate(orm, { basePath });
      const em = orm.em.fork();
      em.create(AuditLogEntity, { action: "x", metadata: {}, createdAt: CREATED_AT, isSuccess: false, amount: "1", note: null });
      await em.flush();
      const [raw] = await orm.em
        .getConnection()
        .execute<Record<string, unknown>[]>("select created_at, typeof(created_at) as ct, is_success, typeof(is_success) as bt from audit_logs");
      expect(raw).toEqual({ created_at: CREATED_AT.getTime(), ct: "integer", is_success: 0, bt: "integer" });
    } finally {
      await orm.close(true);
    }
  });

  it("ran with a non-UTC process time zone", () => {
    expect(process.env["TZ"]).toBe(TEST_TIME_ZONE);
    expect(new Date("2026-11-23T11:00:00Z").getTimezoneOffset()).toBe(-780);
  });
});
