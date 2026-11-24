import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import { ConnectionFailureClassifier, type ConnectionFailureKind } from "../connection/connection-failure.js";
import { openConnection } from "../connection/open-connection.js";
import type { Dialect } from "../dialect.js";
import type { DriverLoader } from "../drivers/driver-loader.js";
import { DatabaseDriverLoadError, DatabaseDriverMissingError, UnsupportedConnectionUrlError } from "../errors.js";
import { SecretRedactor } from "../security/secret-redactor.js";
import type { ConnectionUrlParser } from "../url/connection-url-parser.js";
import type { ConnectionTarget } from "../url/parsed-connection.js";
import { evaluateServerVersion, Version } from "./server-version.js";
import {
  DEFAULT_MINIMUM_VERSIONS,
  type CheckName,
  type CheckResult,
  type CheckStatus,
  type ConnectionCheckDetails,
  type PermissionsCheckDetails,
  type ServerVersionDetails,
  type VerificationChecks,
  type VerificationReport,
  type VerifyOptions,
} from "./verification-types.js";

/** Test seam: lets integration tests force a failure while the scratch table exists. */
export interface VerifierHooks {
  readonly afterScratchTableCreated?: (orm: MikroORM<AbstractSqlDriver>) => Promise<void>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

const INVALID_URL = "Skipped because the connection URL is invalid.";
const NOT_CONNECTED = "Skipped because there is no connection.";
const AUTHENTICATION_FAILED = "Skipped because authentication failed.";

/** Written to the scratch table and compared after reading back. Covers non-ASCII, numbers, nesting, null. */
const JSON_SAMPLE = {
  text: "Grüße ✓ 日本語",
  number: 1.5,
  integer: 42,
  flag: true,
  nothing: null,
  list: [1, "two", { three: 3 }],
} as const;

const VERSION_QUERIES: Readonly<Record<Dialect, string>> = {
  postgresql: "select current_setting('server_version') as v",
  mariadb: "select version() as v",
  sqlite: "select sqlite_version() as v",
};

const JSON_COLUMN_TYPES: Readonly<Record<Dialect, string>> = {
  postgresql: "jsonb",
  mariadb: "json",
  sqlite: "json",
};

// pg: insufficient_privilege. mysql2: table/db access denied. SQLite: read-only file.
const PERMISSION_DENIED_CODES: readonly string[] = [
  "42501",
  "ER_TABLEACCESS_DENIED_ERROR",
  "ER_DBACCESS_DENIED_ERROR",
  "ER_SPECIFIC_ACCESS_DENIED_ERROR",
  "SQLITE_READONLY",
  "SQLITE_PERM",
];

interface ScratchOutcome {
  readonly permissions: CheckResult<"permissions", PermissionsCheckDetails>;
  readonly json: CheckResult<"json">;
}

/**
 * Runs the setup-screen checks against a temporary connection:
 *
 * 1. **connection:** the server or SQLite file can be reached.
 * 2. **credentials:** authentication succeeds (not applicable to SQLite).
 * 3. **serverVersion:** the version can be read and meets the minimum.
 * 4. **permissions:** a uniquely named scratch table can be created and dropped.
 * 5. **json:** a JSON value written to the scratch table reads back equal.
 *
 * Expected failures are reported, never thrown. The scratch table is dropped and the
 * connection closed whatever happens.
 */
export class DatabaseVerifier {
  public constructor(
    private readonly urlParser: ConnectionUrlParser,
    private readonly driverLoader: DriverLoader,
    private readonly hooks: VerifierHooks = {},
  ) {}

  /**
   * @throws {RangeError} only for programmer errors in `options`: an unparseable
   *   `minimumVersion` or an invalid `connectTimeoutMs`.
   */
  public async verify(options: VerifyOptions): Promise<VerificationReport> {
    const started = performance.now();
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs <= 0) {
      throw new RangeError(`connectTimeoutMs must be a positive number of milliseconds, got ${String(connectTimeoutMs)}.`);
    }
    const callerMinimum = DatabaseVerifier.parseMinimum(options.minimumVersion);

    let target: ConnectionTarget;
    try {
      target = this.urlParser.parse(options.url);
    } catch (error: unknown) {
      if (error instanceof UnsupportedConnectionUrlError) {
        return DatabaseVerifier.report(undefined, undefined, started, {
          connection: DatabaseVerifier.connectionFailed(error.message, "configuration"),
          credentials: DatabaseVerifier.skipped("credentials", INVALID_URL, { failureKind: undefined }),
          serverVersion: DatabaseVerifier.skippedVersion(options.minimumVersion, INVALID_URL),
          ...DatabaseVerifier.skippedScratch(INVALID_URL),
        });
      }
      throw error;
    }

    const minimum = callerMinimum ?? DatabaseVerifier.defaultMinimum(target.dialect);
    const redactor = new SecretRedactor(target.secrets);

    let driver;
    try {
      ({ driver } = await this.driverLoader.load(target.dialect));
    } catch (error: unknown) {
      if (error instanceof DatabaseDriverMissingError || error instanceof DatabaseDriverLoadError) {
        return this.failedBeforeConnecting(target, minimum, started, error.message, "driver");
      }
      throw error;
    }

    const attempt = await openConnection({
      target,
      driver,
      entities: [],
      connectTimeoutMs,
      passThrough: { discovery: { warnWhenNoEntities: false } },
      redactor,
    });

    if (!attempt.ok) {
      const { kind } = attempt.failure;
      const detail = `${ConnectionFailureClassifier.describe(kind)}: ${attempt.error.message}`;
      if (kind === "authentication") {
        return DatabaseVerifier.report(target.dialect, target.redactedUrl, started, {
          connection: DatabaseVerifier.result("connection", "passed", "Reached the database server.", { failureKind: undefined }),
          credentials: DatabaseVerifier.result("credentials", "failed", `Authentication failed, ${detail}`, { failureKind: kind }),
          serverVersion: DatabaseVerifier.skippedVersion(minimum.toString(), AUTHENTICATION_FAILED),
          ...DatabaseVerifier.skippedScratch(AUTHENTICATION_FAILED),
        });
      }
      return this.failedBeforeConnecting(target, minimum, started, `Could not connect: ${detail}`, kind);
    }

    const orm = attempt.orm;
    try {
      const serverVersion = await this.checkVersion(orm, target.dialect, minimum, redactor);
      const scratch = await this.checkScratchTable(orm, target.dialect, redactor);
      return DatabaseVerifier.report(target.dialect, target.redactedUrl, started, {
        connection: DatabaseVerifier.result("connection", "passed", `Connected to ${target.redactedUrl}.`, { failureKind: undefined }),
        credentials: DatabaseVerifier.credentialsPassed(target),
        serverVersion,
        ...scratch,
      });
    } finally {
      await orm.close(true).catch(() => undefined);
    }
  }

  private failedBeforeConnecting(
    target: ConnectionTarget,
    minimum: Version,
    started: number,
    message: string,
    kind: ConnectionFailureKind,
  ): VerificationReport {
    return DatabaseVerifier.report(target.dialect, target.redactedUrl, started, {
      connection: DatabaseVerifier.connectionFailed(message, kind),
      credentials:
        target.dialect === "sqlite"
          ? DatabaseVerifier.credentialsNotApplicable()
          : DatabaseVerifier.skipped("credentials", "Skipped because the server could not be reached.", { failureKind: undefined }),
      serverVersion: DatabaseVerifier.skippedVersion(minimum.toString(), NOT_CONNECTED),
      ...DatabaseVerifier.skippedScratch(NOT_CONNECTED),
    });
  }

  private async checkVersion(
    orm: MikroORM<AbstractSqlDriver>,
    dialect: Dialect,
    minimum: Version,
    redactor: SecretRedactor,
  ): Promise<CheckResult<"serverVersion", ServerVersionDetails>> {
    let reported: string;
    try {
      const rows = await orm.em.getConnection().execute<Record<string, unknown>[]>(VERSION_QUERIES[dialect]);
      const value = rows[0]?.["v"];
      if (typeof value !== "string") {
        throw new Error("The version query returned no text.");
      }
      reported = value;
    } catch (error: unknown) {
      return DatabaseVerifier.result("serverVersion", "failed", `Could not read the server version: ${redactor.sanitize(error).message}`, {
        product: undefined,
        reported: undefined,
        detected: undefined,
        minimum: minimum.toString(),
      });
    }

    const evaluation = evaluateServerVersion(dialect, reported, minimum);
    return DatabaseVerifier.result("serverVersion", evaluation.passed ? "passed" : "failed", evaluation.message, {
      product: evaluation.product,
      reported,
      detected: evaluation.detected,
      minimum: minimum.toString(),
    });
  }

  private async checkScratchTable(orm: MikroORM<AbstractSqlDriver>, dialect: Dialect, redactor: SecretRedactor): Promise<ScratchOutcome> {
    const table = `diadem_verify_${randomBytes(6).toString("hex")}`;
    const quoted = orm.em.getPlatform().quoteIdentifier(table);
    const connection = orm.em.getConnection();

    try {
      await connection.execute(`create table ${quoted} (id integer primary key, payload ${JSON_COLUMN_TYPES[dialect]} not null)`, [], "run");
    } catch (error: unknown) {
      const denied = DatabaseVerifier.isPermissionDenied(error);
      const message = denied
        ? `The user may not create tables: ${redactor.sanitize(error).message}`
        : `Could not create a scratch table: ${redactor.sanitize(error).message}`;
      return {
        permissions: DatabaseVerifier.result("permissions", "failed", message, { scratchTable: table, scratchTableRemoved: true }),
        json: DatabaseVerifier.skipped("json", "Skipped because no scratch table could be created.", undefined),
      };
    }

    let json: CheckResult<"json">;
    try {
      await this.hooks.afterScratchTableCreated?.(orm);
      json = await DatabaseVerifier.checkJsonRoundTrip(orm, dialect, quoted);
    } catch (error: unknown) {
      json = DatabaseVerifier.result("json", "failed", `The JSON check failed: ${redactor.sanitize(error).message}`, undefined);
    }

    let permissions: CheckResult<"permissions", PermissionsCheckDetails>;
    try {
      await connection.execute(`drop table ${quoted}`, [], "run");
      permissions = DatabaseVerifier.result("permissions", "passed", "Created and dropped a scratch table.", {
        scratchTable: table,
        scratchTableRemoved: true,
      });
    } catch (error: unknown) {
      permissions = DatabaseVerifier.result(
        "permissions",
        "failed",
        `Created a scratch table but could not drop it; remove "${table}" manually: ${redactor.sanitize(error).message}`,
        { scratchTable: table, scratchTableRemoved: false },
      );
    }
    return { permissions, json };
  }

  private static async checkJsonRoundTrip(orm: MikroORM<AbstractSqlDriver>, dialect: Dialect, quoted: string): Promise<CheckResult<"json">> {
    const connection = orm.em.getConnection();
    const cast = dialect === "postgresql" ? "::jsonb" : "";
    await connection.execute(`insert into ${quoted} (id, payload) values (1, ?${cast})`, [JSON.stringify(JSON_SAMPLE)], "run");
    const rows = await connection.execute<Record<string, unknown>[]>(`select payload from ${quoted} where id = 1`);
    const raw = rows[0]?.["payload"];
    // Postgres returns parsed jsonb; MariaDB (JSON is LONGTEXT) and SQLite return text.
    const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    return isDeepStrictEqual(value, JSON_SAMPLE)
      ? DatabaseVerifier.result("json", "passed", "A JSON value was stored and read back unchanged.", undefined)
      : DatabaseVerifier.result("json", "failed", "A JSON value did not read back unchanged.", undefined);
  }

  private static isPermissionDenied(error: unknown): boolean {
    for (let current: unknown = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth++) {
      const code: unknown = (current as { code?: unknown }).code;
      if (typeof code === "string" && PERMISSION_DENIED_CODES.includes(code)) {
        return true;
      }
      if (/permission denied|command denied|attempt to write a readonly database/i.test(current.message)) {
        return true;
      }
    }
    return false;
  }

  private static parseMinimum(minimum: string | undefined): Version | undefined {
    if (minimum === undefined) {
      return undefined;
    }
    const parsed = Version.parseStrict(minimum);
    if (parsed === undefined) {
      throw new RangeError(`minimumVersion must look like "15", "10.11" or "3.35.0", got ${JSON.stringify(minimum)}.`);
    }
    return parsed;
  }

  private static defaultMinimum(dialect: Dialect): Version {
    const parsed = Version.parseStrict(DEFAULT_MINIMUM_VERSIONS[dialect]);
    if (parsed === undefined) {
      throw new Error(`Invalid built-in minimum version for ${dialect}.`);
    }
    return parsed;
  }

  private static credentialsPassed(target: ConnectionTarget): CheckResult<"credentials", ConnectionCheckDetails> {
    if (target.dialect === "sqlite") {
      return DatabaseVerifier.credentialsNotApplicable();
    }
    const who = target.user === undefined ? "" : ` as "${target.user}"`;
    return DatabaseVerifier.result("credentials", "passed", `Authenticated${who}.`, { failureKind: undefined });
  }

  private static credentialsNotApplicable(): CheckResult<"credentials", ConnectionCheckDetails> {
    return DatabaseVerifier.result("credentials", "notApplicable", "SQLite does not use credentials.", { failureKind: undefined });
  }

  private static connectionFailed(message: string, kind: ConnectionFailureKind): CheckResult<"connection", ConnectionCheckDetails> {
    return DatabaseVerifier.result("connection", "failed", message, { failureKind: kind });
  }

  private static skippedVersion(minimum: string | undefined, reason: string): CheckResult<"serverVersion", ServerVersionDetails> {
    return DatabaseVerifier.skipped("serverVersion", reason, {
      product: undefined,
      reported: undefined,
      detected: undefined,
      minimum,
    });
  }

  private static skippedScratch(reason: string): ScratchOutcome {
    return {
      permissions: DatabaseVerifier.skipped("permissions", reason, { scratchTable: "", scratchTableRemoved: true }),
      json: DatabaseVerifier.skipped("json", reason, undefined),
    };
  }

  private static skipped<TName extends CheckName, TDetails>(name: TName, message: string, details: TDetails): CheckResult<TName, TDetails> {
    return DatabaseVerifier.result(name, "skipped", message, details);
  }

  private static result<TName extends CheckName, TDetails>(
    name: TName,
    status: CheckStatus,
    message: string,
    details: TDetails,
  ): CheckResult<TName, TDetails> {
    return { name, status, message, details };
  }

  private static report(
    dialect: Dialect | undefined,
    target: string | undefined,
    started: number,
    checks: VerificationChecks,
  ): VerificationReport {
    const orderedChecks = [checks.connection, checks.credentials, checks.serverVersion, checks.permissions, checks.json];
    return {
      ok: orderedChecks.every((check) => check.status !== "failed"),
      dialect,
      target,
      checks,
      orderedChecks,
      durationMs: Math.round(performance.now() - started),
    };
  }
}
