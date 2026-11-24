import { Utils, type Configuration } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { Dialect } from "../dialect.js";
import { DatabaseDriverLoadError, DatabaseDriverMissingError } from "../errors.js";
import { SecretRedactor } from "../security/secret-redactor.js";

/** A MikroORM SQL driver class, as accepted by the `driver` option of `MikroORM.init`. */
export type SqlDriverConstructor = new (config: Configuration) => AbstractSqlDriver;

/** Loads a module by specifier. Replaceable so tests can simulate missing or broken installs. */
export type ModuleImporter = (specifier: string) => Promise<unknown>;

export interface LoadedDriver {
  readonly dialect: Dialect;
  readonly packageName: string;
  readonly driver: SqlDriverConstructor;
}

interface DriverPackage {
  readonly packageName: string;
  readonly exportName: string;
  /** Native module the driver needs, named in rebuild hints. */
  readonly nativeDependency: string | undefined;
}

const DRIVER_PACKAGES: Readonly<Record<Dialect, DriverPackage>> = {
  postgresql: { packageName: "@mikro-orm/postgresql", exportName: "PostgreSqlDriver", nativeDependency: undefined },
  mariadb: { packageName: "@mikro-orm/mariadb", exportName: "MariaDbDriver", nativeDependency: undefined },
  sqlite: { packageName: "@mikro-orm/sqlite", exportName: "SqliteDriver", nativeDependency: "better-sqlite3" },
};

const MODULE_NOT_FOUND_CODES: readonly string[] = ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"];

// Node's wording for a missing package: "Cannot find package 'x' imported from ..." (ESM)
// or "Cannot find module 'x'" (CJS / file specifiers).
const MISSING_SPECIFIER_PATTERN = /Cannot find (?:package|module) '([^']+)'/;

const NATIVE_BINDING_PATTERN = /could not locate the bindings file|NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|invalid ELF header|\.node\b/i;

const defaultImporter: ModuleImporter = async (specifier: string): Promise<unknown> => import(specifier);

/**
 * Imports the MikroORM driver for a dialect on demand, so an app only needs the drivers it
 * installs. Install problems become typed errors that tell the user what to do:
 *
 * - The driver package is absent: {@link DatabaseDriverMissingError}, naming the package and
 *   the exact version to install (it must match `@mikro-orm/core`).
 * - It's present but broken, for example a missing dependency, a native binding built for
 *   another Node version, or an export missing because of version skew:
 *   {@link DatabaseDriverLoadError}.
 */
export class DriverLoader {
  private readonly redactor = new SecretRedactor();

  public constructor(private readonly importModule: ModuleImporter = defaultImporter) {}

  public static packageNameFor(dialect: Dialect): string {
    return DRIVER_PACKAGES[dialect].packageName;
  }

  /** A command that installs the driver at the same version as the installed `@mikro-orm/core`. */
  public static installHintFor(dialect: Dialect): string {
    const packageName = DriverLoader.packageNameFor(dialect);
    const version = Utils.getORMVersion();
    return `Install it with: npm install ${packageName}@${version} (it must match @mikro-orm/core ${version}).`;
  }

  public async load(dialect: Dialect): Promise<LoadedDriver> {
    const { packageName, exportName } = DRIVER_PACKAGES[dialect];

    let module: unknown;
    try {
      module = await this.importModule(packageName);
    } catch (error: unknown) {
      throw this.classifyImportFailure(dialect, error);
    }

    const driver = DriverLoader.exportOf(module, exportName);
    if (driver === undefined) {
      throw new DatabaseDriverLoadError(
        dialect,
        packageName,
        `${packageName} was loaded but does not export ${exportName}. ` +
          `Check that every @mikro-orm/* package is installed at the same version (${Utils.getORMVersion()}).`,
      );
    }
    return { dialect, packageName, driver };
  }

  private classifyImportFailure(dialect: Dialect, error: unknown): Error {
    const { packageName, nativeDependency } = DRIVER_PACKAGES[dialect];
    const cause = this.redactor.sanitize(error);

    if (DriverLoader.isModuleNotFound(error)) {
      const missing = DriverLoader.missingSpecifierOf(error);
      if (missing === undefined || missing === packageName || missing.endsWith(`/node_modules/${packageName}`)) {
        return new DatabaseDriverMissingError(dialect, packageName, DriverLoader.installHintFor(dialect));
      }
      return new DatabaseDriverLoadError(
        dialect,
        packageName,
        `${packageName} is installed but its dependency "${missing}" could not be found. Reinstall your dependencies.`,
        { cause },
      );
    }

    if (DriverLoader.isNativeBindingFailure(error)) {
      const target = nativeDependency ?? packageName;
      return new DatabaseDriverLoadError(
        dialect,
        packageName,
        `${packageName} is installed but its native module failed to load, usually because it was built for a ` +
          `different Node.js version or platform. Run: npm rebuild ${target}`,
        { cause },
      );
    }

    return new DatabaseDriverLoadError(dialect, packageName, `${packageName} is installed but failed to load: ${cause.message}`, {
      cause,
    });
  }

  /** True for errors raised when a native `.node` addon cannot be loaded. Also used at connect time. */
  public static isNativeBindingFailure(error: unknown): boolean {
    return error instanceof Error && (NATIVE_BINDING_PATTERN.test(error.message) || DriverLoader.codeOf(error) === "ERR_DLOPEN_FAILED");
  }

  private static isModuleNotFound(error: unknown): error is Error {
    if (!(error instanceof Error)) {
      return false;
    }
    const code = DriverLoader.codeOf(error);
    return code !== undefined && MODULE_NOT_FOUND_CODES.includes(code);
  }

  private static missingSpecifierOf(error: Error): string | undefined {
    return MISSING_SPECIFIER_PATTERN.exec(error.message)?.[1];
  }

  private static codeOf(error: Error): string | undefined {
    const code: unknown = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }

  private static exportOf(module: unknown, exportName: string): SqlDriverConstructor | undefined {
    if (typeof module !== "object" || module === null) {
      return undefined;
    }
    const candidate: unknown = (module as Record<string, unknown>)[exportName];
    // A class is a function at runtime; its constructor signature cannot be checked further
    // without instantiating it, so this is the narrowest safe check.
    return typeof candidate === "function" ? (candidate as SqlDriverConstructor) : undefined;
  }
}
