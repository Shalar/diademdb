import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { MigrationObject, MikroORM } from "@mikro-orm/core";
import { Migrator } from "@mikro-orm/migrations";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { Dialect } from "../dialect.js";
import { DatabaseMigrationError } from "../errors.js";
import type { SecretRedactor } from "../security/secret-redactor.js";
import { withMigrationLock } from "./migration-lock.js";

/** Migrations for each dialect, for bundled apps that can't discover files at runtime. */
export type MigrationsByDialect = Readonly<Partial<Record<Dialect, readonly MigrationObject[]>>>;

/**
 * Where migrations come from. Either:
 *
 * - `basePath`: a folder owned by the app, containing `postgresql/`, `mariadb/` and
 *   `sqlite/` subfolders. Only the connected dialect's subfolder is used. Relative paths
 *   resolve against the connector's base directory.
 * - `migrationsList`: migration classes per dialect, for apps bundled into a single file.
 */
export type MigrationSource =
  | { readonly basePath: string; readonly migrationsList?: never }
  | { readonly migrationsList: MigrationsByDialect; readonly basePath?: never };

interface LockOptions {
  /**
   * How long to wait for another process that is migrating the same database, in
   * milliseconds. Default 60 000. On timeout a `DatabaseMigrationError` is thrown and nothing
   * is applied.
   */
  readonly lockTimeoutMs?: number;
}

export type MigrateOptions = MigrationSource & LockOptions;

/**
 * `rollback()` reverts the most recently applied migration by default. With `to`, it reverts
 * every migration applied after the named one, keeping `to` itself. With `all: true`, it
 * reverts everything.
 */
export type RollbackOptions = MigrationSource &
  LockOptions &
  ({ readonly to?: never; readonly all?: never } | { readonly to: string; readonly all?: never } | { readonly all: true; readonly to?: never });

export interface MigrationResult {
  readonly dialect: Dialect;
  /** Names of the migrations applied by this call, in order. Empty when the database was up to date. */
  readonly applied: readonly string[];
  /** The folder migrations were read from, or `"migrationsList"`. */
  readonly source: string;
}

export interface RollbackResult {
  readonly dialect: Dialect;
  /** Names of the migrations reverted by this call, newest first. */
  readonly reverted: readonly string[];
  readonly source: string;
}

const DEFAULT_LOCK_TIMEOUT_MS = 60_000;

type Source = { readonly kind: "folder"; readonly folder: string } | { readonly kind: "list"; readonly list: readonly MigrationObject[] };

/** The glob MikroORM uses by default. The generator emits `.js` files. */
const MIGRATION_GLOB = "!(*.d).{js,ts}";

/**
 * Runs the connected dialect's pending migrations with MikroORM's Migrator. Its options are
 * overridden for this run only, then the ORM's own configuration is restored:
 *
 * - **No snapshot.** `snapshot` and `snapshotOnMigrate` are off. With them on, `up()` would
 *   rewrite `.snapshot.json` inside the app's migrations folder at runtime. Snapshots
 *   belong to the development generator.
 * - **One transaction per migration** (`allOrNothing: false`). MikroORM's default wraps the
 *   whole batch in one transaction, and then the dialects disagree after a failure: Postgres
 *   and SQLite roll back every migration in the batch, but MariaDB commits DDL implicitly,
 *   so its earlier migrations stay applied and recorded. Per-migration transactions give all
 *   three the same outcome: every migration before the failed one stays applied and recorded.
 * - **A database lock around the run** ({@link withMigrationLock}). Without it, app instances
 *   starting together would apply the same migration twice.
 */
export class MigrationRunner {
  public constructor(private readonly baseDirectory: string) {}

  public async migrate(
    orm: MikroORM<AbstractSqlDriver>,
    dialect: Dialect,
    options: MigrateOptions,
    redactor: SecretRedactor,
  ): Promise<MigrationResult> {
    const source = this.sourceFor(dialect, options);
    const applied = await this.run(orm, dialect, source, options, redactor, "up", async (migrator) => migrator.up());
    return { dialect, applied, source: MigrationRunner.describe(source) };
  }

  public async rollback(
    orm: MikroORM<AbstractSqlDriver>,
    dialect: Dialect,
    options: RollbackOptions,
    redactor: SecretRedactor,
  ): Promise<RollbackResult> {
    const source = this.sourceFor(dialect, options);
    const reverted = await this.run(orm, dialect, source, options, redactor, "down", async (migrator) => {
      if (options.all === true) {
        return migrator.down({ to: 0 });
      }
      if (options.to !== undefined) {
        const executed = (await migrator.getExecuted()).map((m) => MigrationRunner.nameOf(m.name));
        const target = MigrationRunner.nameOf(options.to);
        if (!executed.includes(target)) {
          throw new DatabaseMigrationError(dialect, target, `Cannot roll back to "${target}": it has not been applied on ${dialect}.`);
        }
        return migrator.down({ to: target });
      }
      return migrator.down();
    });
    return { dialect, reverted, source: MigrationRunner.describe(source) };
  }

  private async run(
    orm: MikroORM<AbstractSqlDriver>,
    dialect: Dialect,
    source: Source,
    options: LockOptions,
    redactor: SecretRedactor,
    direction: "up" | "down",
    execute: (migrator: Migrator) => Promise<readonly { readonly name: string }[]>,
  ): Promise<string[]> {
    const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 0) {
      throw new RangeError(`lockTimeoutMs must be a finite number of at least 0, got ${String(lockTimeoutMs)}.`);
    }
    const migrator = MigrationRunner.createMigrator(orm, source);

    let current: string | undefined;
    migrator.on(direction === "up" ? "migrating" : "reverting", (event) => {
      current = event.name;
    });
    migrator.on(direction === "up" ? "migrated" : "reverted", () => {
      current = undefined;
    });

    return withMigrationLock(orm, dialect, lockTimeoutMs, async () => {
      try {
        const done = await execute(migrator);
        return done.map((migration) => MigrationRunner.nameOf(migration.name));
      } catch (error: unknown) {
        if (error instanceof DatabaseMigrationError) {
          throw error;
        }
        const cause = redactor.sanitize(error);
        const failed = current === undefined ? undefined : MigrationRunner.nameOf(current);
        const verb = direction === "up" ? "failed" : "could not be reverted";
        throw new DatabaseMigrationError(
          dialect,
          failed,
          failed === undefined
            ? `The ${dialect} migrations could not be ${direction === "up" ? "run" : "rolled back"}: ${cause.message}`
            : `Migration "${failed}" ${verb} on ${dialect}: ${cause.message}`,
          { cause },
        );
      }
    });
  }

  private static describe(source: Source): string {
    return source.kind === "folder" ? source.folder : "migrationsList";
  }

  private sourceFor(dialect: Dialect, options: MigrationSource): Source {
    if (options.migrationsList !== undefined) {
      const list = options.migrationsList[dialect];
      if (list === undefined) {
        throw new DatabaseMigrationError(dialect, undefined, `migrationsList has no entry for ${dialect}.`);
      }
      return { kind: "list", list };
    }

    const folder = resolve(this.baseDirectory, options.basePath, dialect);
    if (!MigrationRunner.isDirectory(folder)) {
      throw new DatabaseMigrationError(
        dialect,
        undefined,
        `No ${dialect} migrations folder at ${folder}. migrate() expects <basePath>/${dialect}/ to contain the app's ${dialect} migrations.`,
      );
    }
    return { kind: "folder", folder };
  }

  private static createMigrator(orm: MikroORM<AbstractSqlDriver>, source: Source): Migrator {
    const previous = orm.config.get("migrations");
    // A migrationsList in the app's own config would take precedence over the folder.
    const rest = { ...previous };
    delete rest.migrationsList;
    orm.config.set("migrations", {
      ...rest,
      ...(source.kind === "folder"
        ? { path: source.folder, pathTs: source.folder, glob: MIGRATION_GLOB }
        : { migrationsList: [...source.list] }),
      snapshot: false,
      snapshotOnMigrate: false,
      transactional: true,
      allOrNothing: false,
    });
    try {
      // The Migrator copies its options in the constructor, so the ORM's configuration can be
      // restored straight away.
      return new Migrator(orm.em.fork());
    } finally {
      orm.config.set("migrations", previous);
    }
  }

  private static isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  /** `Migration20261123000001_init.js` gives `Migration20261123000001_init`. */
  private static nameOf(name: string): string {
    return name.replace(/\.(?:c|m)?[jt]s$/, "");
  }
}
