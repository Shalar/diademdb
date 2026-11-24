import { describe, expect, expectTypeOf, it } from "vitest";
import { ConnectionUrlParser, DatabaseConnector, type CheckStatus, type VerificationReport } from "../../src/index.js";
import { DriverLoader } from "../../src/drivers/driver-loader.js";
import { DatabaseVerifier } from "../../src/verification/database-verifier.js";

function statuses(report: VerificationReport): CheckStatus[] {
  return report.orderedChecks.map((check) => check.status);
}

describe("verify() without reaching a database", () => {
  const connector = new DatabaseConnector();

  it("reports an invalid URL in the connection check instead of throwing", async () => {
    const report = await connector.verify({ url: "postgres://admin:hunter2@/app" });

    expect(report.ok).toBe(false);
    expect(report.dialect).toBeUndefined();
    expect(report.target).toBeUndefined();
    expect(report.checks.connection).toMatchObject({ status: "failed", details: { failureKind: "configuration" } });
    expect(statuses(report)).toEqual(["failed", "skipped", "skipped", "skipped", "skipped"]);
    expect(JSON.stringify(report)).not.toContain("hunter2");
  });

  it("reports an unsupported scheme in the connection check", async () => {
    const report = await connector.verify({ url: "mongodb://h/app" });
    expect(report.checks.connection.message).toMatch(/Unsupported connection URL scheme/);
  });

  it("reports a missing driver in the connection check", async () => {
    const missing = new DriverLoader(() =>
      Promise.reject(
        Object.assign(new Error("Cannot find package '@mikro-orm/postgresql' imported from /app/x.js"), {
          code: "ERR_MODULE_NOT_FOUND",
        }),
      ),
    );
    const verifier = new DatabaseVerifier(new ConnectionUrlParser(), missing);
    const report = await verifier.verify({ url: "postgres://admin:hunter2@db.local/app" });

    expect(report.dialect).toBe("postgresql");
    expect(report.target).toBe("postgres://admin:***@db.local/app");
    expect(report.checks.connection).toMatchObject({ status: "failed", details: { failureKind: "driver" } });
    expect(report.checks.connection.message).toContain("npm install @mikro-orm/postgresql@");
    expect(statuses(report)).toEqual(["failed", "skipped", "skipped", "skipped", "skipped"]);
  });

  it.each(["latest", "15.x", ">=15", ""])("throws RangeError for minimumVersion %j (a programmer error)", async (minimumVersion) => {
    await expect(connector.verify({ url: "sqlite::memory:", minimumVersion })).rejects.toThrow(RangeError);
  });

  it("throws RangeError for an invalid connectTimeoutMs", async () => {
    await expect(connector.verify({ url: "sqlite::memory:", connectTimeoutMs: 0 })).rejects.toThrow(RangeError);
  });

  it("types each check's details", () => {
    expectTypeOf<VerificationReport["checks"]["serverVersion"]["details"]["detected"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<VerificationReport["checks"]["permissions"]["details"]["scratchTableRemoved"]>().toEqualTypeOf<boolean>();
    expectTypeOf<VerificationReport["checks"]["json"]["details"]>().toEqualTypeOf<undefined>();
    expectTypeOf<VerificationReport["checks"]["connection"]["name"]>().toEqualTypeOf<"connection">();
    expectTypeOf<VerificationReport["checks"]["json"]["status"]>().toEqualTypeOf<CheckStatus>();
  });
});
