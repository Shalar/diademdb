import { describe, expect, it } from "vitest";
import { DatabaseConnector, UnsupportedConnectionUrlError } from "../../src/index.js";

const connector = new DatabaseConnector();

describe("DatabaseConnector option validation", () => {
  it.each([
    [{ attempts: 0, delayMs: 0 }, /retry.attempts/],
    [{ attempts: 1.5, delayMs: 0 }, /retry.attempts/],
    [{ attempts: 2, delayMs: -1 }, /retry.delayMs/],
    [{ attempts: 2, delayMs: Number.POSITIVE_INFINITY }, /retry.delayMs/],
  ])("rejects retry policy %j before connecting", async (retry, message) => {
    await expect(connector.connect({ url: "sqlite::memory:", entities: [], retry })).rejects.toThrow(message);
  });

  it.each([0, -5, Number.NaN])("rejects connectTimeoutMs %s", async (connectTimeoutMs) => {
    await expect(connector.connect({ url: "sqlite::memory:", entities: [], connectTimeoutMs })).rejects.toThrow(RangeError);
  });

  it("rejects unsupported URLs with a typed error", async () => {
    await expect(connector.connect({ url: "mongodb://h/app", entities: [] })).rejects.toBeInstanceOf(
      UnsupportedConnectionUrlError,
    );
  });
});
