import { describe, expect, expectTypeOf, it } from "vitest";
import {
  DatabaseConnectionError,
  DatabaseDriverLoadError,
  DatabaseDriverMissingError,
  DatabaseError,
  DatabaseMigrationError,
  SanitizedError,
  UnsupportedConnectionUrlError,
  type Dialect,
} from "../../src/index.js";

const cause = new SanitizedError("ConnectionException", "connect ECONNREFUSED", "ECONNREFUSED", undefined, undefined);

const cases = [
  ["UnsupportedConnectionUrlError", new UnsupportedConnectionUrlError("bad url")],
  ["DatabaseDriverMissingError", new DatabaseDriverMissingError("sqlite", "@mikro-orm/sqlite", "Install it.")],
  ["DatabaseDriverLoadError", new DatabaseDriverLoadError("mariadb", "@mikro-orm/mariadb", "broken", { cause })],
  ["DatabaseConnectionError", new DatabaseConnectionError("postgresql", "unreachable", 3, "unreachable", { cause })],
  ["DatabaseMigrationError", new DatabaseMigrationError("sqlite", "Migration20261123000001_init", "failed")],
] as const;

describe("error hierarchy", () => {
  it.each(cases)("%s is a DatabaseError and an Error with its own name", (name, error) => {
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error.name).toBe(name);
    expect(String(error)).toMatch(new RegExp(`^${name}: `));
  });

  it("subclasses can be told apart with instanceof", () => {
    const error: unknown = new DatabaseConnectionError("postgresql", "unreachable", 1, "unreachable");
    expect(error instanceof DatabaseConnectionError).toBe(true);
    expect(error instanceof DatabaseMigrationError).toBe(false);
  });

  it("attaches the sanitized cause only when one is given", () => {
    expect(new DatabaseConnectionError("postgresql", "unknown", 1, "x", { cause }).cause).toBe(cause);
    expect(new DatabaseConnectionError("postgresql", "unknown", 1, "x")).not.toHaveProperty("cause");
  });

  it("exposes typed context fields", () => {
    const missing = new DatabaseDriverMissingError("sqlite", "@mikro-orm/sqlite", "Install it.");
    expect(missing.message).toBe("The sqlite driver is not installed. Install it.");
    expectTypeOf(missing.dialect).toEqualTypeOf<Dialect>();
    expectTypeOf(missing.packageName).toBeString();

    const migration = new DatabaseMigrationError("sqlite", undefined, "folder missing");
    expectTypeOf(migration.migrationName).toEqualTypeOf<string | undefined>();
    expect(migration.migrationName).toBeUndefined();
  });

  it("preserves the original name and code on SanitizedError", () => {
    expect(cause.name).toBe("SanitizedError");
    expect(cause.originalName).toBe("ConnectionException");
    expect(cause.code).toBe("ECONNREFUSED");
  });
});
