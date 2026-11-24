/**
 * @diadem/db public entry point.
 *
 * `DatabaseConnector` (connect, verify, migrate, checkHealth) is added in Phases 3–5.
 * See docs/DECISIONS.md.
 */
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
