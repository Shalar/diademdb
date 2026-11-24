import { describe, expect, it } from "vitest";
import { DEFAULT_MINIMUM_VERSIONS, type Dialect } from "../../src/index.js";
import { evaluateServerVersion, Version } from "../../src/verification/server-version.js";

function version(text: string): Version {
  const parsed = Version.parseStrict(text);
  if (parsed === undefined) {
    throw new Error(`bad version ${text}`);
  }
  return parsed;
}

describe("Version", () => {
  it.each([
    ["15.20 (Debian 15.20-1.pgdg13+1)", "15.20"],
    ["10.11.19-MariaDB-ubu2204", "10.11.19"],
    ["3.53.4", "3.53.4"],
    ["17", "17"],
    ["v8.4.3", "8.4.3"],
  ])("parses the leading version of %s as %s", (text, expected) => {
    expect(Version.parse(text)?.toString()).toBe(expected);
  });

  it("returns undefined for text without a leading version", () => {
    expect(Version.parse("PostgreSQL")).toBeUndefined();
    expect(Version.parse("")).toBeUndefined();
  });

  it("only accepts whole dotted versions in strict mode (for caller-supplied minimums)", () => {
    expect(Version.parseStrict("10.11")?.toString()).toBe("10.11");
    expect(Version.parseStrict(" 15 ")?.toString()).toBe("15");
    for (const bad of ["15.x", "latest", "15.1.2.3", "", ">=15"]) {
      expect(Version.parseStrict(bad), bad).toBeUndefined();
    }
  });

  it.each([
    ["15", "15.0", 0],
    ["15.20", "15", 1],
    ["10.11", "10.6", 1],
    ["10.6.21", "10.11", -1],
    ["3.35", "3.35.0", 0],
    ["3.34.1", "3.35", -1],
  ])("compares %s with %s as %d", (a, b, sign) => {
    expect(Math.sign(version(a).compareTo(version(b)))).toBe(sign);
  });
});

describe("evaluateServerVersion", () => {
  const defaultFor = (dialect: Dialect): Version => version(DEFAULT_MINIMUM_VERSIONS[dialect]);

  it("uses Postgres 15, MariaDB 10.11 and SQLite 3.35 as default minimums", () => {
    expect(DEFAULT_MINIMUM_VERSIONS).toEqual({ postgresql: "15", mariadb: "10.11", sqlite: "3.35" });
  });

  it.each([
    ["postgresql", "15.20 (Debian 15.20-1.pgdg13+1)", true, "PostgreSQL", "15.20"],
    ["postgresql", "14.13 (Debian 14.13-1.pgdg120+1)", false, "PostgreSQL", "14.13"],
    ["mariadb", "10.11.19-MariaDB-ubu2204", true, "MariaDB", "10.11.19"],
    ["mariadb", "11.4.3-MariaDB", true, "MariaDB", "11.4.3"],
    ["mariadb", "10.6.21-MariaDB-ubu2004", false, "MariaDB", "10.6.21"],
    ["sqlite", "3.53.4", true, "SQLite", "3.53.4"],
    ["sqlite", "3.34.1", false, "SQLite", "3.34.1"],
  ] as const)("%s %s against the default minimum: passed=%s", (dialect, reported, passed, product, detected) => {
    const evaluation = evaluateServerVersion(dialect, reported, defaultFor(dialect));
    expect(evaluation).toMatchObject({ passed, product, detected });
    if (!passed) {
      expect(evaluation.message).toMatch(/older than the required minimum/);
    }
  });

  it("applies a caller's higher minimum", () => {
    const evaluation = evaluateServerVersion("postgresql", "15.20", version("16"));
    expect(evaluation.passed).toBe(false);
    expect(evaluation.message).toBe("PostgreSQL 15.20 is older than the required minimum 16.");
  });

  it("applies a caller's lower minimum", () => {
    expect(evaluateServerVersion("postgresql", "14.13", version("14")).passed).toBe(true);
  });

  it("rejects real MySQL behind a mysql:// or mariadb:// URL, whatever its version", () => {
    const evaluation = evaluateServerVersion("mariadb", "8.4.3", defaultFor("mariadb"));
    expect(evaluation).toMatchObject({ passed: false, product: "MySQL", detected: "8.4.3" });
    expect(evaluation.message).toMatch(/Only MariaDB is supported/);
  });

  it("fails when the version cannot be read", () => {
    expect(evaluateServerVersion("postgresql", "unknown build", defaultFor("postgresql"))).toMatchObject({
      passed: false,
      detected: undefined,
    });
  });
});
