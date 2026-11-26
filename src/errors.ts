import type { ConnectionFailureKind } from "./connection/connection-failure.js";
import type { Dialect } from "./dialect.js";

/**
 * Typed errors thrown by @diademwom/db. Narrow with `instanceof`:
 *
 * ```ts
 * try { await connector.connect(options); }
 * catch (error: unknown) {
 *   if (error instanceof DatabaseConnectionError) { ... }
 * }
 * ```
 *
 * Messages never contain passwords. Any `cause` attached by this package is a
 * {@link SanitizedError} copy with secrets removed, never the raw driver error, because raw
 * driver errors can carry connection settings in their properties.
 */
export interface DatabaseErrorOptions {
  readonly cause?: Error;
}

/** Base class for every error thrown by @diademwom/db. */
export class DatabaseError extends Error {
  public override name = "DatabaseError";

  public constructor(message: string, options?: DatabaseErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
  }
}

/** The connection URL is malformed or uses a scheme or option this package does not support. */
export class UnsupportedConnectionUrlError extends DatabaseError {
  public override name = "UnsupportedConnectionUrlError";
}

/** The MikroORM driver package for the URL's dialect is not installed. */
export class DatabaseDriverMissingError extends DatabaseError {
  public override name = "DatabaseDriverMissingError";

  public constructor(
    public readonly dialect: Dialect,
    public readonly packageName: string,
    installHint: string,
  ) {
    super(`The ${dialect} driver is not installed. ${installHint}`);
  }
}

/** The driver package is installed but could not be loaded (broken install, native binding, version skew). */
export class DatabaseDriverLoadError extends DatabaseError {
  public override name = "DatabaseDriverLoadError";

  public constructor(
    public readonly dialect: Dialect,
    public readonly packageName: string,
    message: string,
    options?: DatabaseErrorOptions,
  ) {
    super(message, options);
  }
}

/** The database could not be reached, or rejected the connection. */
export class DatabaseConnectionError extends DatabaseError {
  public override name = "DatabaseConnectionError";

  public constructor(
    public readonly dialect: Dialect,
    /** Why the last attempt failed. */
    public readonly kind: ConnectionFailureKind,
    /** How many connection attempts were made before giving up. */
    public readonly attempts: number,
    message: string,
    options?: DatabaseErrorOptions,
  ) {
    super(message, options);
  }
}

/** A migration failed to apply, or the migrations folder is missing or unreadable. */
export class DatabaseMigrationError extends DatabaseError {
  public override name = "DatabaseMigrationError";

  public constructor(
    public readonly dialect: Dialect,
    /** The migration that failed, or `undefined` when no single migration is to blame. */
    public readonly migrationName: string | undefined,
    message: string,
    options?: DatabaseErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * The development migration generator could not produce migrations. When this is thrown,
 * no files were written for any dialect.
 */
export class MigrationGenerationError extends DatabaseError {
  public override name = "MigrationGenerationError";

  public constructor(
    /** The dialect that failed, or `undefined` for problems not specific to one dialect. */
    public readonly dialect: Dialect | undefined,
    message: string,
    options?: DatabaseErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * A secret-free copy of an error from a driver or MikroORM, used as the `cause` of
 * {@link DatabaseError}s. Keeps the original name, message, `code` and stack (all redacted),
 * but none of the original's other properties.
 */
export class SanitizedError extends Error {
  public override name = "SanitizedError";

  public constructor(
    /** `name` of the original error, e.g. `"ConnectionException"`. */
    public readonly originalName: string,
    message: string,
    /** Driver error code such as `"ECONNREFUSED"` or `"28P01"`, when the original had one. */
    public readonly code: string | undefined,
    stack: string | undefined,
    cause: Error | undefined,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    if (stack !== undefined) {
      this.stack = stack;
    }
  }
}
