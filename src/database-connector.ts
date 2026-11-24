import { setTimeout as sleep } from "node:timers/promises";
import { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import {
  ConnectionFailureClassifier,
  type ConnectionFailureClassification,
} from "./connection/connection-failure.js";
import { buildOrmOptions } from "./connection/mikro-orm-settings.js";
import type { ConnectOptions, HealthCheckOptions, HealthStatus, RetryPolicy } from "./connector-types.js";
import type { Dialect } from "./dialect.js";
import { DriverLoader, type SqlDriverConstructor } from "./drivers/driver-loader.js";
import { DatabaseConnectionError, type SanitizedError } from "./errors.js";
import { SecretRedactor } from "./security/secret-redactor.js";
import { ConnectionUrlParser } from "./url/connection-url-parser.js";
import type { ConnectionTarget } from "./url/parsed-connection.js";

export interface DatabaseConnectorOptions {
  /** Directory that relative `sqlite:` paths resolve against. Default: the working directory. */
  readonly baseDirectory?: string;
}

type AttemptResult =
  | { readonly ok: true; readonly orm: MikroORM<AbstractSqlDriver> }
  | { readonly ok: false; readonly failure: ConnectionFailureClassification; readonly error: SanitizedError };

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
 * Connects @diadem apps to PostgreSQL, MariaDB or SQLite and hands back a normal MikroORM
 * instance. After `connect()` returns, use MikroORM directly. This class doesn't wrap it.
 */
export class DatabaseConnector {
  private readonly urlParser: ConnectionUrlParser;
  private readonly driverLoader = new DriverLoader();
  private readonly classifier = new ConnectionFailureClassifier();
  /** Dialect and secrets of every ORM returned by `connect()`, for health checks. */
  private readonly connected = new WeakMap<MikroORM, { dialect: Dialect; redactor: SecretRedactor }>();

  public constructor(options: DatabaseConnectorOptions = {}) {
    this.urlParser = new ConnectionUrlParser(options.baseDirectory);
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
      const result = await this.attempt(target, driver, options, connectTimeoutMs, redactor);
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

  private async attempt(
    target: ConnectionTarget,
    driver: SqlDriverConstructor,
    options: ConnectOptions,
    connectTimeoutMs: number,
    redactor: SecretRedactor,
  ): Promise<AttemptResult> {
    let orm: MikroORM<AbstractSqlDriver>;
    try {
      orm = await MikroORM.init<AbstractSqlDriver>(
        buildOrmOptions(target, driver, options.entities, connectTimeoutMs, options.orm),
      );
    } catch (error: unknown) {
      // Init does not connect in v7, so this is a configuration or entity discovery problem.
      return { ok: false, failure: { kind: "configuration", retryable: false }, error: redactor.sanitize(error) };
    }

    let failure: unknown;
    try {
      await orm.connect();
      const check = await orm.checkConnection();
      if (check.ok) {
        return { ok: true, orm };
      }
      failure = check.error ?? new Error(check.reason);
    } catch (error: unknown) {
      failure = error;
    }

    await orm.close(true).catch(() => undefined);
    return { ok: false, failure: this.classifier.classify(failure), error: redactor.sanitize(failure) };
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
