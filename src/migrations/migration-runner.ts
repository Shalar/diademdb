import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { MigrationObject, MikroORM } from "@mikro-orm/core";
import { Migrator } from "@mikro-orm/migrations";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { Dialect } from "../dialect.js";
import { DatabaseMigrationError } from "../errors.js";
import type { SecretRedactor } from "../security/secret-redactor.js";

/** Migrations for each dialect, for bundled apps that can't discover files at runtime. */
export type MigrationsByDialect = Readonly<Partial<Record<Dialect, readonly MigrationObject[]>>>;

/**
 * Where `migrate()` finds migrations. Either:
 *
 * - `basePath`: a folder owned by the app, containing `postgresql/`, `mariadb/` and
 *   `sqlite/` subfolders. Only the connected dialect's subfolder is used. Relative paths
 *   resolve against the connector's base directory.
 * - `migrationsList`: migration classes per dialect, for apps bundled into a single file.
 */
export type MigrateOptions =
  | { readonly basePath: string; readonly migrationsList?: never }
  | { readonly migrationsList: MigrationsByDialect; readonly basePath?: never };

export interface MigrationResult {
  readonly dialect: Dialect;
  /** Names of the migrations applied by this call, in order. Empty when the database was up to date. */
  readonly applied: readonly string[];
  /** The folder migrations were read from, or `"migrationsList"`. */
  readonly source: string;
}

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
    const migrator = MigrationRunner.createMigrator(orm, source);

    let current: string | undefined;
    migrator.on("migrating", (event) => {
      current = event.name;
    });
    migrator.on("migrated", () => {
      current = undefined;
    });

    try {
      const applied = await migrator.up();
      return {
        dialect,
        applied: applied.map((migration) => MigrationRunner.nameOf(migration.name)),
        source: source.kind === "folder" ? source.folder : "migrationsList",
      };
    } catch (error: unknown) {
      const cause = redactor.sanitize(error);
      const failed = current === undefined ? undefined : MigrationRunner.nameOf(current);
      throw new DatabaseMigrationError(
        dialect,
        failed,
        failed === undefined
          ? `The ${dialect} migrations could not be run: ${cause.message}`
          : `Migration "${failed}" failed on ${dialect}: ${cause.message}`,
        { cause },
      );
    }
  }

  private sourceFor(
    dialect: Dialect,
    options: MigrateOptions,
  ): { readonly kind: "folder"; readonly folder: string } | { readonly kind: "list"; readonly list: readonly MigrationObject[] } {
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

  private static createMigrator(
    orm: MikroORM<AbstractSqlDriver>,
    source: { readonly kind: "folder"; readonly folder: string } | { readonly kind: "list"; readonly list: readonly MigrationObject[] },
  ): Migrator {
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
