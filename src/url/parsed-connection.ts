/**
 * TLS requirement taken from a URL's `sslmode` parameter.
 *
 * - `disable`: plain connection.
 * - `require`: encrypted, server certificate not verified (libpq's `require`).
 * - `verify-full`: encrypted, certificate chain and host name verified.
 *
 * `undefined` (no `sslmode` given) leaves the driver's own default in place.
 */
export type TlsMode = "disable" | "require" | "verify-full";

interface ServerConnectionBase {
  readonly host: string;
  readonly port: number | undefined;
  readonly user: string | undefined;
  /** The decoded password. A secret: never log it, and never show it on a setup screen. */
  readonly password: string | undefined;
  readonly database: string;
  readonly tls: TlsMode | undefined;
  /**
   * The URL to hand MikroORM as `clientUrl`: credentials, host, port and database only.
   * Query parameters are removed after being parsed here, because MikroORM ignores
   * everything else in the query string.
   */
  readonly clientUrl: string;
  /** The URL with its password masked, safe for logs, errors and setup screens. */
  readonly redactedUrl: string;
  /** Secrets that must never appear in output (the password, raw and decoded). */
  readonly secrets: readonly string[];
}

export interface PostgreSqlConnectionTarget extends ServerConnectionBase {
  readonly dialect: "postgresql";
  /** From `?schema=`; `undefined` means the server's default search path. */
  readonly schema: string | undefined;
}

export interface MariaDbConnectionTarget extends ServerConnectionBase {
  readonly dialect: "mariadb";
  /** `mysql` when the URL used the `mysql://` alias; verification then checks the server really is MariaDB. */
  readonly requestedScheme: "mariadb" | "mysql";
}

export interface SqliteConnectionTarget {
  readonly dialect: "sqlite";
  /** Absolute path to the database file, or `:memory:`. Passed to MikroORM as `dbName`. */
  readonly dbName: string;
  readonly inMemory: boolean;
  readonly redactedUrl: string;
  readonly secrets: readonly string[];
}

/** A connection URL parsed into the settings needed to choose and configure a MikroORM driver. */
export type ConnectionTarget = PostgreSqlConnectionTarget | MariaDbConnectionTarget | SqliteConnectionTarget;
