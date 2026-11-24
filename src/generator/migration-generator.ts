import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MikroORM } from "@mikro-orm/core";
import { Migrator } from "@mikro-orm/migrations";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { PassThroughOrmOptions, SqlOrmOptions } from "../connection/mikro-orm-settings.js";
import { DIALECTS, type Dialect } from "../dialect.js";
import { DriverLoader } from "../drivers/driver-loader.js";
import { DatabaseDriverMissingError, MigrationGenerationError } from "../errors.js";
import { SecretRedactor } from "../security/secret-redactor.js";
import { esmMigrationGeneratorFor, renderEsmMigration, type MigrationStatements } from "./esm-migration-file.js";

export interface GenerateMigrationsOptions {
  /** The app's entities, as passed to `connect()`. Must be classes or schemas, not folder globs. */
  readonly entities: NonNullable<SqlOrmOptions["entities"]>;
  /** The app's migrations base path, with one subfolder per dialect (created if missing). */
  readonly basePath: string;
  /** Optional label appended to the class name, e.g. `add_email` gives `Migration20261123120000_add_email`. */
  readonly name?: string;
  /** Other MikroORM options that affect generated SQL (e.g. `namingStrategy`), passed through unchanged. */
  readonly orm?: PassThroughOrmOptions;
  /**
   * The dialects to generate for. Default: all three. Every listed dialect's driver must be
   * installed (as a devDependency is enough). Pass a subset only if the app deliberately
   * supports fewer databases.
   */
  readonly dialects?: readonly Dialect[];
  /** Timestamp for the class name. Default: now. */
  readonly now?: Date;
}

export interface GeneratedMigration {
  readonly dialect: Dialect;
  /** Absolute path of the written file. */
  readonly file: string;
  readonly statements: MigrationStatements;
  /**
   * `false` when the change needs no SQL on this dialect. For example, a longer `varchar`
   * is still `text` on SQLite. A no-op migration is still written, so every dialect folder
   * holds the same list of migrations.
   */
  readonly schemaChanged: boolean;
}

export type GenerateMigrationsResult =
  | { readonly status: "created"; readonly className: string; readonly migrations: readonly GeneratedMigration[] }
  | { readonly status: "noChanges" };

export interface MigrationGeneratorOptions {
  /** Directory that a relative `basePath` resolves against. Default: the working directory. */
  readonly baseDirectory?: string;
}

/** The snapshot file the generator diffs against, one per dialect folder. Same name everywhere. */
export const SNAPSHOT_FILE = ".snapshot.json";
const SNAPSHOT_NAME = ".snapshot";
const EMPTY_SNAPSHOT = { namespaces: [], tables: [], views: [], nativeEnums: {} };
const NAME_PATTERN = /^[A-Za-z0-9_]{1,64}$/;
/** Placeholder: generation never connects, but MikroORM requires a database name. */
const OFFLINE_DB_NAME = "diadem_generate";

interface StagedDialect {
  readonly dialect: Dialect;
  readonly stageDirectory: string;
  readonly statements: MigrationStatements;
  readonly schemaChanged: boolean;
}

/**
 * Development-only: writes one migration per dialect for the difference between the app's
 * entities and each dialect's snapshot. It never connects to a database. Each dialect folder
 * keeps a `.snapshot.json`, and an empty snapshot is assumed when there is none, so even the
 * first migration is generated offline.
 *
 * All or nothing: every dialect is generated in a staging folder first. Files are moved into
 * place only if all of them succeeded, and if moving fails part-way, the files already moved
 * are taken back out. When this throws, the migration folders are unchanged.
 */
export class MigrationGenerator {
  private readonly baseDirectory: string;

  public constructor(
    options: MigrationGeneratorOptions = {},
    /** @internal Replaceable for tests. */
    private readonly driverLoader: DriverLoader = new DriverLoader(),
  ) {
    this.baseDirectory = options.baseDirectory ?? process.cwd();
  }

  public async generate(options: GenerateMigrationsOptions): Promise<GenerateMigrationsResult> {
    if (options.name !== undefined && !NAME_PATTERN.test(options.name)) {
      throw new MigrationGenerationError(undefined, `The migration name must match ${String(NAME_PATTERN)}, got ${JSON.stringify(options.name)}.`);
    }
    const dialects = MigrationGenerator.validateDialects(options.dialects ?? DIALECTS);
    const basePath = resolve(this.baseDirectory, options.basePath);
    const className = MigrationGenerator.classNameFor(options.now ?? new Date(), options.name);

    mkdirSync(basePath, { recursive: true });
    // Staging lives inside basePath, so the final renames stay on one filesystem.
    const staging = mkdtempSync(join(basePath, ".diadem-staging-"));
    try {
      const staged: StagedDialect[] = [];
      for (const dialect of dialects) {
        staged.push(await this.stageDialect(dialect, basePath, staging, className, options));
      }

      if (staged.every((s) => !s.schemaChanged)) {
        return { status: "noChanges" };
      }
      // Checked only when there's something to write, so a no-op run is never rejected.
      MigrationGenerator.assertUnusedName(basePath, className);
      for (const s of staged.filter((entry) => !entry.schemaChanged)) {
        writeFileSync(join(s.stageDirectory, `${className}.js`), renderEsmMigration(className, s.statements));
      }

      return { status: "created", className, migrations: MigrationGenerator.commit(basePath, staging, className, staged) };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  private async stageDialect(
    dialect: Dialect,
    basePath: string,
    staging: string,
    className: string,
    options: GenerateMigrationsOptions,
  ): Promise<StagedDialect> {
    const stageDirectory = join(staging, dialect);
    mkdirSync(stageDirectory);
    const existingSnapshot = join(basePath, dialect, SNAPSHOT_FILE);
    if (existsSync(existingSnapshot)) {
      copyFileSync(existingSnapshot, join(stageDirectory, SNAPSHOT_FILE));
    } else {
      writeFileSync(join(stageDirectory, SNAPSHOT_FILE), JSON.stringify(EMPTY_SNAPSHOT));
    }

    let orm: MikroORM<AbstractSqlDriver> | undefined;
    try {
      const { driver } = await this.driverLoader.load(dialect);
      // The synchronous constructor never connects. With a snapshot present, Migrator.create()
      // diffs entity metadata against it offline (see docs/DECISIONS.md).
      orm = new MikroORM<AbstractSqlDriver>({
        ...options.orm,
        driver,
        entities: options.entities,
        dbName: dialect === "sqlite" ? ":memory:" : OFFLINE_DB_NAME,
        ensureDatabase: false,
        extensions: [Migrator],
        migrations: {
          path: stageDirectory,
          snapshot: true,
          snapshotName: SNAPSHOT_NAME,
          emit: "js",
          generator: esmMigrationGeneratorFor(className),
          silent: true,
        },
      });
      const result = await orm.migrator.create(undefined, false, false, options.name);
      return {
        dialect,
        stageDirectory,
        statements: { up: result.diff.up, down: result.diff.down },
        schemaChanged: result.fileName !== "",
      };
    } catch (error: unknown) {
      const cause = new SecretRedactor().sanitize(error);
      const hint =
        error instanceof DatabaseDriverMissingError
          ? " The generator needs every target dialect's driver, as a devDependency is enough; to target fewer databases, pass dialects (--dialects)."
          : "";
      throw new MigrationGenerationError(dialect, `Could not generate the ${dialect} migration: ${cause.message}${hint}`, { cause });
    } finally {
      await orm?.close(true).catch(() => undefined);
    }
  }

  /** Moves staged files into place, undoing every move if one fails. */
  private static commit(basePath: string, staging: string, className: string, staged: readonly StagedDialect[]): GeneratedMigration[] {
    const movedFiles: string[] = [];
    const replacedSnapshots: { readonly target: string; readonly backup: string | undefined }[] = [];
    const createdDirectories: string[] = [];

    try {
      const written: GeneratedMigration[] = [];
      for (const s of staged) {
        const targetDirectory = join(basePath, s.dialect);
        if (!existsSync(targetDirectory)) {
          mkdirSync(targetDirectory);
          createdDirectories.push(targetDirectory);
        }

        if (s.schemaChanged) {
          const target = join(targetDirectory, SNAPSHOT_FILE);
          let backup: string | undefined;
          if (existsSync(target)) {
            backup = join(staging, `${s.dialect}${SNAPSHOT_FILE}.backup`);
            copyFileSync(target, backup);
          }
          renameSync(join(s.stageDirectory, SNAPSHOT_FILE), target);
          replacedSnapshots.push({ target, backup });
        }

        const file = join(targetDirectory, `${className}.js`);
        renameSync(join(s.stageDirectory, `${className}.js`), file);
        movedFiles.push(file);
        written.push({ dialect: s.dialect, file, statements: s.statements, schemaChanged: s.schemaChanged });
      }
      return written;
    } catch (error: unknown) {
      for (const file of movedFiles) {
        rmSync(file, { force: true });
      }
      for (const { target, backup } of replacedSnapshots) {
        if (backup === undefined) {
          rmSync(target, { force: true });
        } else {
          copyFileSync(backup, target);
        }
      }
      for (const directory of createdDirectories.reverse()) {
        try {
          rmdirSync(directory);
        } catch {
          // Not empty: leave it.
        }
      }
      const cause = new SecretRedactor().sanitize(error);
      throw new MigrationGenerationError(undefined, `Could not write the migrations; nothing was changed: ${cause.message}`, { cause });
    }
  }

  private static validateDialects(dialects: readonly Dialect[]): readonly Dialect[] {
    const unique = DIALECTS.filter((d) => dialects.includes(d));
    const unknown = dialects.filter((d) => !DIALECTS.includes(d));
    if (unknown.length > 0 || unique.length === 0) {
      throw new MigrationGenerationError(
        undefined,
        `dialects must be a non-empty subset of ${DIALECTS.join(", ")}, got ${JSON.stringify(dialects)}.`,
      );
    }
    return unique;
  }

  private static classNameFor(now: Date, name: string | undefined): string {
    const timestamp = now.toISOString().replace(/[-T:]|\.\d{3}Z$/g, "");
    return `Migration${timestamp}${name === undefined ? "" : `_${name}`}`;
  }

  /** Refuses to reuse a timestamp, since migrations run in file-name order. */
  private static assertUnusedName(basePath: string, className: string): void {
    const prefix = className.slice(0, "Migration".length + 14);
    for (const dialect of DIALECTS) {
      const directory = join(basePath, dialect);
      if (!existsSync(directory)) {
        continue;
      }
      const clash = readdirSync(directory).find((file) => file.startsWith(prefix));
      if (clash !== undefined) {
        throw new MigrationGenerationError(
          dialect,
          `A migration with the same timestamp already exists (${dialect}/${clash}). Wait a second and try again.`,
        );
      }
    }
  }
}
