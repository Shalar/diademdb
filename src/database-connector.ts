import { setTimeout as sleep } from "node:timers/promises";
import type { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import { ConnectionFailureClassifier } from "./connection/connection-failure.js";
import { openConnection } from "./connection/open-connection.js";
import type { ConnectOptions, HealthCheckOptions, HealthStatus, RetryPolicy } from "./connector-types.js";
import type { Dialect } from "./dialect.js";
import { DriverLoader } from "./drivers/driver-loader.js";
import { DatabaseConnectionError, DatabaseError } from "./errors.js";
import {
  MigrationRunner,
  type MigrateOptions,
  type MigrationResult,
  type RollbackOptions,
  type RollbackResult,
} from "./migrations/migration-runner.js";
import { SecretRedactor } from "./security/secret-redactor.js";
import { ConnectionUrlParser } from "./url/connection-url-parser.js";
import { DatabaseVerifier } from "./verification/database-verifier.js";
import type { VerificationReport, VerifyOptions } from "./verification/verification-types.js";

export interface DatabaseConnectorOptions {
  /** Directory that relative `sqlite:` paths resolve against. Default: the working directory. */
  readonly baseDirectory?: string;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const NO_RETRY: RetryPolicy = { attempts: 1, delayMs: 0 };

/** Known MikroORM driver class names, for ORMs this connector did not create. */
const DRIVER_DIALECTS: Readonly<Record<string, Dialect>> = {
  PostgreSqlDriver: "postgresql",
  MariaDbDriver: "mariadb",
  SqliteDriver: "sqlite",
};

/**
 * Connects @diademwom apps to PostgreSQL, MariaDB or SQLite and hands back a normal MikroORM
 * instance. After `connect()` returns, use MikroORM directly. This class doesn't wrap it.
 */
export class DatabaseConnector {
  private readonly urlParser: ConnectionUrlParser;
  private readonly driverLoader = new DriverLoader();
  private readonly classifier = new ConnectionFailureClassifier();
  /** Dialect and secrets of every ORM returned by `connect()`, for health checks. */
  private readonly connected = new WeakMap<MikroORM, { dialect: Dialect; redactor: SecretRedactor }>();

  private readonly verifier: DatabaseVerifier;
  private readonly migrationRunner: MigrationRunner;

  public constructor(options: DatabaseConnectorOptions = {}) {
    const baseDirectory = options.baseDirectory ?? process.cwd();
    this.urlParser = new ConnectionUrlParser(baseDirectory);
    this.verifier = new DatabaseVerifier(this.urlParser, this.driverLoader);
    this.migrationRunner = new MigrationRunner(baseDirectory);
  }

  /**
   * Applies the connected dialect's pending migrations, from `<basePath>/<dialect>/` or from
   * `migrationsList`. Each migration runs in its own transaction, so every migration that
   * succeeded stays applied and recorded even if a later one fails.
   *
   * @throws {DatabaseMigrationError} naming the migration that failed, or with
   *   `migrationName: undefined` when the folder is missing or migrations can't be loaded.
   * @throws {DatabaseError} if `orm` uses a driver this package doesn't support.
   */
  public async migrate(orm: MikroORM<AbstractSqlDriver>, options: MigrateOptions): Promise<MigrationResult> {
    const known = this.connected.get(orm);
    const dialect = known?.dialect ?? DatabaseConnector.dialectOf(orm);
    if (dialect === undefined) {
      throw new DatabaseError("migrate() needs an ORM using the PostgreSQL, MariaDB or SQLite driver.");
    }
    return this.migrationRunner.migrate(orm, dialect, options, known?.redactor ?? DatabaseConnector.redactorFor(orm));
  }

  /**
   * Reverts applied migrations with each migration's `down()`. By default only the most recent
   * one; `to` keeps the named migration and reverts everything after it; `all: true`
   * reverts everything. Uses the same per-migration transactions and database lock as
   * `migrate()`.
   *
   * @throws {DatabaseMigrationError} naming the migration that could not be reverted, or if
   *   `to` names a migration that has not been applied.
   */
  public async rollback(orm: MikroORM<AbstractSqlDriver>, options: RollbackOptions): Promise<RollbackResult> {
    const known = this.connected.get(orm);
    const dialect = known?.dialect ?? DatabaseConnector.dialectOf(orm);
    if (dialect === undefined) {
      throw new DatabaseError("rollback() needs an ORM using the PostgreSQL, MariaDB or SQLite driver.");
    }
    return this.migrationRunner.rollback(orm, dialect, options, known?.redactor ?? DatabaseConnector.redactorFor(orm));
  }

  /**
   * Checks a connection URL for a setup screen on a temporary connection that's always
   * closed. Runs connection, credentials, server version, permissions (a scratch table that's
   * always dropped) and JSON round-trip checks. Expected failures are returned in the report,
   * never thrown.
   *
   * @throws {RangeError} only for invalid `options` (a malformed `minimumVersion` or timeout).
   */
  public async verify(options: VerifyOptions): Promise<VerificationReport> {
    return this.verifier.verify(options);
  }

  /**
   * Parses the URL, loads the driver, connects and confirms the database answers a query.
   *
   * @throws {UnsupportedConnectionUrlError} if the URL is malformed or unsupported.
   * @throws {DatabaseDriverMissingError} or {DatabaseDriverLoadError} for driver install problems.
   * @throws {DatabaseConnectionError} if no attempt succeeded. Every connection opened along
   *   the way has been closed.
   */
  public async connect(options: ConnectOptions): Promise<MikroORM<AbstractSqlDriver>> {
    const retry = DatabaseConnector.validateRetry(options.retry ?? NO_RETRY);
    const connectTimeoutMs = DatabaseConnector.validateTimeout(
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      "connectTimeoutMs",
    );
    const target = this.urlParser.parse(options.url);
    const redactor = new SecretRedactor(target.secrets);
    const { driver } = await this.driverLoader.load(target.dialect);

    let attempt = 0;
    for (;;) {
      attempt += 1;
      const result = await openConnection({
        target,
        driver,
        entities: options.entities,
        connectTimeoutMs,
        passThrough: options.orm,
        redactor,
      });
      if (result.ok) {
        this.connected.set(result.orm, { dialect: target.dialect, redactor });
        return result.orm;
      }
      if (!result.failure.retryable || attempt >= retry.attempts) {
        throw new DatabaseConnectionError(
          target.dialect,
          result.failure.kind,
          attempt,
          `Could not connect to ${target.redactedUrl}: ${ConnectionFailureClassifier.describe(result.failure.kind)} ` +
            `(${DatabaseConnector.plural(attempt, "attempt")}). ${result.error.message}`,
          { cause: result.error },
        );
      }
      await sleep(retry.delayMs);
    }
  }

  /**
   * Runs `select 1` with a timeout. Never throws: an unavailable database is reported as
   * `{ healthy: false }`, so apps can expose the result however they like.
   */
  public async checkHealth(orm: MikroORM, options: HealthCheckOptions = {}): Promise<HealthStatus> {
    const started = performance.now();
    const checkedAt = new Date();
    const known = this.connected.get(orm);
    const dialect = known?.dialect ?? DatabaseConnector.dialectOf(orm);
    const redactor = known?.redactor ?? DatabaseConnector.redactorFor(orm);
    const elapsed = (): number => Math.round(performance.now() - started);

    let timeoutMs: number;
    try {
      timeoutMs = DatabaseConnector.validateTimeout(options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS, "timeoutMs");
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Invalid health check options.";
      return { healthy: false, dialect, reason: "configuration", message, latencyMs: 0, checkedAt };
    }

    const timeout = new AbortController();
    try {
      const probe = Promise.resolve().then(async (): Promise<unknown> => orm.em.getConnection().execute("select 1"));
      // If the timeout wins, the probe may still reject later; that must not become an unhandled rejection.
      probe.catch(() => undefined);
      const outcome = await Promise.race([
        probe.then(() => "ok" as const),
        sleep(timeoutMs, "timeout" as const, { signal: timeout.signal }),
      ]);
      if (outcome === "timeout") {
        return {
          healthy: false,
          dialect,
          reason: "timeout",
          message: `The database did not answer within ${String(timeoutMs)} ms.`,
          latencyMs: elapsed(),
          checkedAt,
        };
      }
      return { healthy: true, dialect, latencyMs: elapsed(), checkedAt };
    } catch (error: unknown) {
      const { kind } = this.classifier.classify(error);
      return {
        healthy: false,
        dialect,
        reason: kind,
        message: `${ConnectionFailureClassifier.describe(kind)}: ${redactor.sanitize(error).message}`,
        latencyMs: elapsed(),
        checkedAt,
      };
    } finally {
      timeout.abort();
    }
  }

  private static validateRetry(retry: RetryPolicy): RetryPolicy {
    if (!Number.isInteger(retry.attempts) || retry.attempts < 1) {
      throw new RangeError(`retry.attempts must be an integer of at least 1, got ${String(retry.attempts)}.`);
    }
    if (!Number.isFinite(retry.delayMs) || retry.delayMs < 0) {
      throw new RangeError(`retry.delayMs must be a finite number of at least 0, got ${String(retry.delayMs)}.`);
    }
    return retry;
  }

  private static validateTimeout(value: number, name: string): number {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive number of milliseconds, got ${String(value)}.`);
    }
    return value;
  }

  private static dialectOf(orm: MikroORM): Dialect | undefined {
    let prototype: unknown = Object.getPrototypeOf(orm.driver);
    while (prototype !== null && typeof prototype === "object") {
      const name = (prototype as { constructor?: { name?: unknown } }).constructor?.name;
      if (typeof name === "string" && name in DRIVER_DIALECTS) {
        return DRIVER_DIALECTS[name];
      }
      prototype = Object.getPrototypeOf(prototype);
    }
    return undefined;
  }

  private static redactorFor(orm: MikroORM): SecretRedactor {
    const password: unknown = orm.config.get("password");
    return new SecretRedactor(typeof password === "string" ? [password] : []);
  }

  private static plural(count: number, noun: string): string {
    return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
  }
}
