import type { Dialect } from "../dialect.js";
import type { DatabaseProduct } from "./verification-types.js";

/** A dotted numeric version such as 10.11.19, compared component by component. */
export class Version {
  private constructor(private readonly parts: readonly number[]) {}

  /** Parses the leading `major[.minor[.patch]]` of `text`, e.g. `"15.20 (Debian …)"` gives 15.20. */
  public static parse(text: string): Version | undefined {
    const match = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
    if (match === null) {
      return undefined;
    }
    const parts = [match[1], match[2], match[3]].filter((p): p is string => p !== undefined).map(Number);
    return new Version(parts);
  }

  /** Like {@link parse}, but the whole string must be a version (for caller-supplied minimums). */
  public static parseStrict(text: string): Version | undefined {
    return /^\d+(\.\d+){0,2}$/.test(text.trim()) ? Version.parse(text) : undefined;
  }

  /** Negative, zero or positive as this is lower, equal or higher. Missing parts count as 0. */
  public compareTo(other: Version): number {
    const length = Math.max(this.parts.length, other.parts.length);
    for (let i = 0; i < length; i++) {
      const difference = (this.parts[i] ?? 0) - (other.parts[i] ?? 0);
      if (difference !== 0) {
        return difference;
      }
    }
    return 0;
  }

  public toString(): string {
    return this.parts.join(".");
  }
}

export type ServerVersionEvaluation =
  | { readonly passed: true; readonly product: DatabaseProduct; readonly detected: string; readonly message: string }
  | { readonly passed: false; readonly product: DatabaseProduct | undefined; readonly detected: string | undefined; readonly message: string };

const PRODUCT_BY_DIALECT: Readonly<Record<Dialect, DatabaseProduct>> = {
  postgresql: "PostgreSQL",
  mariadb: "MariaDB",
  sqlite: "SQLite",
};

/**
 * Decides whether a reported version string satisfies the minimum for a dialect.
 *
 * MariaDB reports e.g. `10.11.19-MariaDB-ubu2204`. A `mysql://` URL may point at real MySQL,
 * which reports e.g. `8.4.3` with no `MariaDB` marker. That fails, because only MariaDB is
 * supported and MySQL's version numbers aren't comparable with MariaDB's.
 */
export function evaluateServerVersion(dialect: Dialect, reported: string, minimum: Version): ServerVersionEvaluation {
  const expected = PRODUCT_BY_DIALECT[dialect];
  const product: DatabaseProduct = dialect === "mariadb" && !/mariadb/i.test(reported) ? "MySQL" : expected;
  const version = Version.parse(reported);
  const detected = version?.toString();

  if (product === "MySQL") {
    return {
      passed: false,
      product,
      detected,
      message: `The server is MySQL ${detected ?? ""}`.trimEnd() + ". Only MariaDB is supported; use a MariaDB server.",
    };
  }
  if (version === undefined || detected === undefined) {
    return { passed: false, product, detected: undefined, message: `Could not read the ${expected} version from the server.` };
  }
  if (version.compareTo(minimum) < 0) {
    return {
      passed: false,
      product,
      detected,
      message: `${expected} ${detected} is older than the required minimum ${minimum.toString()}.`,
    };
  }
  return {
    passed: true,
    product,
    detected,
    message: `${expected} ${detected} meets the required minimum ${minimum.toString()}.`,
  };
}
