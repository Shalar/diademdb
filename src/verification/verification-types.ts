import type { ConnectionFailureKind } from "../connection/connection-failure.js";
import type { Dialect } from "../dialect.js";

/**
 * Outcome of one verification check.
 *
 * - `passed` / `failed`: the check ran.
 * - `skipped`: an earlier failure made the check impossible (no connection, no table).
 * - `notApplicable`: the database has no such concept (SQLite has no credentials).
 */
export type CheckStatus = "passed" | "failed" | "skipped" | "notApplicable";

/** The checks `verify()` runs, in order. */
export type CheckName = "connection" | "credentials" | "serverVersion" | "permissions" | "json";

export interface CheckResult<TName extends CheckName, TDetails = undefined> {
  readonly name: TName;
  readonly status: CheckStatus;
  /** One sentence for a setup screen. Never contains secrets. */
  readonly message: string;
  readonly details: TDetails;
}

export interface ConnectionCheckDetails {
  /** Why the connection failed; `undefined` when it succeeded or was not attempted. */
  readonly failureKind: ConnectionFailureKind | undefined;
}

/** The database product that answered, from its version string. */
export type DatabaseProduct = "PostgreSQL" | "MariaDB" | "MySQL" | "SQLite";

export interface ServerVersionDetails {
  /** The product detected from the version string, when it could be read. */
  readonly product: DatabaseProduct | undefined;
  /** The version as reported by the server, e.g. `"15.20 (Debian 15.20-1.pgdg13+1)"`. */
  readonly reported: string | undefined;
  /** The parsed numeric version, e.g. `"15.20"`. */
  readonly detected: string | undefined;
  /** The minimum that applied (the caller's or the dialect default); `undefined` if the URL was invalid. */
  readonly minimum: string | undefined;
}

export interface PermissionsCheckDetails {
  /** Name of the scratch table used, so an administrator can find it if dropping it failed. Empty when none was attempted. */
  readonly scratchTable: string;
  /** Whether the scratch table was dropped. `true` when it was never created. */
  readonly scratchTableRemoved: boolean;
}

export interface VerificationChecks {
  readonly connection: CheckResult<"connection", ConnectionCheckDetails>;
  readonly credentials: CheckResult<"credentials", ConnectionCheckDetails>;
  readonly serverVersion: CheckResult<"serverVersion", ServerVersionDetails>;
  readonly permissions: CheckResult<"permissions", PermissionsCheckDetails>;
  readonly json: CheckResult<"json">;
}

export interface VerificationReport {
  /** `true` when no check failed. Checks are only skipped after a failure, so `true` means every check ran. */
  readonly ok: boolean;
  /** `undefined` when the URL could not be parsed. */
  readonly dialect: Dialect | undefined;
  /** The URL with its password masked, safe to display. `undefined` when it could not be parsed. */
  readonly target: string | undefined;
  readonly checks: VerificationChecks;
  /** Checks in the order they ran, for rendering as a list. */
  readonly orderedChecks: readonly VerificationChecks[CheckName][];
  readonly durationMs: number;
}

export interface VerifyOptions {
  /** The connection URL to verify, as accepted by `connect()`. */
  readonly url: string;
  /**
   * Minimum server version for this URL's dialect, e.g. `"16"` or `"10.11.6"`. Can be higher
   * or lower than the default ({@link DEFAULT_MINIMUM_VERSIONS}).
   */
  readonly minimumVersion?: string;
  /** Connect timeout for the temporary connection, in milliseconds. Default 10 000. */
  readonly connectTimeoutMs?: number;
}

/**
 * Default minimum versions.
 *
 * - Postgres 15: 14 reaches end of life on 2026-11-12.
 * - MariaDB 10.11: 10.6 ended on 2026-07-06.
 * - SQLite 3.35: the first release with `RETURNING`.
 */
export const DEFAULT_MINIMUM_VERSIONS: Readonly<Record<Dialect, string>> = {
  postgresql: "15",
  mariadb: "10.11",
  sqlite: "3.35",
};
