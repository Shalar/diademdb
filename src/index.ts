/**
 * @diadem/db public entry point.
 *
 * `DatabaseConnector.verify()` and `.migrate()` are added in Phases 4–5. See docs/DECISIONS.md.
 */
export { DatabaseConnector } from "./database-connector.js";
export type { DatabaseConnectorOptions } from "./database-connector.js";
export type {
  ConnectOptions,
  RetryPolicy,
  HealthCheckOptions,
  HealthStatus,
  HealthyStatus,
  UnhealthyStatus,
} from "./connector-types.js";
export type { PassThroughOrmOptions } from "./connection/mikro-orm-settings.js";
export type { ConnectionFailureKind } from "./connection/connection-failure.js";

export type { Dialect } from "./dialect.js";
export { DIALECTS } from "./dialect.js";

export {
  DatabaseError,
  UnsupportedConnectionUrlError,
  DatabaseDriverMissingError,
  DatabaseDriverLoadError,
  DatabaseConnectionError,
  DatabaseMigrationError,
  SanitizedError,
} from "./errors.js";
export type { DatabaseErrorOptions } from "./errors.js";

export { ConnectionUrlParser } from "./url/connection-url-parser.js";
export type {
  ConnectionTarget,
  PostgreSqlConnectionTarget,
  MariaDbConnectionTarget,
  SqliteConnectionTarget,
  TlsMode,
} from "./url/parsed-connection.js";
