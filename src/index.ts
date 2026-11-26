/**
 * @diademwom/db public entry point.
 *
 * The development-only migration generator is in `@diademwom/db/generator`.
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
export type { PassThroughOrmOptions, SqlOrmOptions } from "./connection/mikro-orm-settings.js";
export type { ConnectionFailureKind } from "./connection/connection-failure.js";

export type {
  MigrateOptions,
  MigrationResult,
  MigrationsByDialect,
  MigrationSource,
  RollbackOptions,
  RollbackResult,
} from "./migrations/migration-runner.js";

export { DEFAULT_MINIMUM_VERSIONS } from "./verification/verification-types.js";
export type {
  VerifyOptions,
  VerificationReport,
  VerificationChecks,
  CheckName,
  CheckStatus,
  CheckResult,
  ConnectionCheckDetails,
  ServerVersionDetails,
  PermissionsCheckDetails,
  DatabaseProduct,
} from "./verification/verification-types.js";

export type { Dialect } from "./dialect.js";
export { DIALECTS } from "./dialect.js";

export {
  DatabaseError,
  UnsupportedConnectionUrlError,
  DatabaseDriverMissingError,
  DatabaseDriverLoadError,
  DatabaseConnectionError,
  DatabaseMigrationError,
  MigrationGenerationError,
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
