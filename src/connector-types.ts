import type { ConnectionFailureKind } from "./connection/connection-failure.js";
import type { PassThroughOrmOptions, SqlOrmOptions } from "./connection/mikro-orm-settings.js";
import type { Dialect } from "./dialect.js";

/** How `connect()` retries while a database is still starting up. */
export interface RetryPolicy {
  /** Total attempts including the first, at least 1. */
  readonly attempts: number;
  /** Wait between attempts in milliseconds, at least 0. */
  readonly delayMs: number;
}

export interface ConnectOptions {
  /** Connection URL: `postgres://`, `postgresql://`, `mariadb://`, `mysql://` (MariaDB) or `sqlite:`. */
  readonly url: string;
  /** Entities to register with MikroORM, exactly as for `MikroORM.init({ entities })`. */
  readonly entities: NonNullable<SqlOrmOptions["entities"]>;
  /**
   * Retry policy. By default `connect()` makes one attempt. Retries only follow failures that
   * can clear by themselves, such as a refused connection, DNS, a timeout or a server still
   * starting up. Rejected credentials, a missing database, TLS failures and SQLite file
   * errors fail immediately.
   */
  readonly retry?: RetryPolicy;
  /** Per-attempt connect timeout for Postgres and MariaDB, in milliseconds. Default 10 000. */
  readonly connectTimeoutMs?: number;
  /**
   * Other MikroORM options, passed through unchanged. Connection settings come from `url`
   * and can't be set here. `ensureDatabase` defaults to `false`.
   */
  readonly orm?: PassThroughOrmOptions;
}

export interface HealthCheckOptions {
  /** How long to wait for the probe query, in milliseconds. Default 5 000. */
  readonly timeoutMs?: number;
}

interface HealthStatusBase {
  /** The dialect of the checked ORM, or `undefined` if its driver isn't one this package supports. */
  readonly dialect: Dialect | undefined;
  /** How long the check took, in milliseconds. */
  readonly latencyMs: number;
  readonly checkedAt: Date;
}

export interface HealthyStatus extends HealthStatusBase {
  readonly healthy: true;
}

export interface UnhealthyStatus extends HealthStatusBase {
  readonly healthy: false;
  /** `timeout` when the probe didn't answer within `timeoutMs`, otherwise the classified failure. */
  readonly reason: ConnectionFailureKind;
  /** A description of the failure, with secrets removed. */
  readonly message: string;
}

/** Result of `checkHealth()`. Narrow on `healthy`. */
export type HealthStatus = HealthyStatus | UnhealthyStatus;
