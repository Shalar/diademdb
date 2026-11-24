import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { EntitySchema } from "@mikro-orm/core";
import { afterEach, describe, expect, it } from "vitest";
import { DIALECTS, DatabaseConnector, MigrationGenerationError, type Dialect } from "../../src/index.js";
import { MigrationGenerator, runGenerateCli, SNAPSHOT_FILE, type GenerateMigrationsResult } from "../../src/generator.js";
import { DriverLoader } from "../../src/drivers/driver-loader.js";
import { createFreshDatabase } from "../support/fresh-databases.js";

/** Temporary migration folders live in the repo so generated files can import @mikro-orm/migrations. */
const TEMP_ROOT = fileURLToPath(new URL("../.tmp", import.meta.url));
const ENTITY_FIXTURES = fileURLToPath(new URL("../fixtures/entities", import.meta.url));
mkdirSync(TEMP_ROOT, { recursive: true });

const NO_ENTITIES = { discovery: { warnWhenNoEntities: false } } as const;
const connector = new DatabaseConnector();

interface Author {
  id: number;
  name: string;
  meta: Record<string, unknown>;
  active: boolean;
  createdAt: Date;
}

interface AuthorWithEmail extends Author {
  email: string | null;
}

const AUTHOR_PROPERTIES = {
  id: { type: "integer", primary: true, autoincrement: true },
  name: { type: "string", length: 255 },
  meta: { type: "json" },
  active: { type: "boolean" },
  createdAt: { type: "datetime", length: 3 },
} as const;

/**
 * - v1: the initial schema.
 * - v2: v1 plus a nullable `email` column.
 * - v3: v2 with a longer `name` varchar. Postgres and MariaDB alter the column; SQLite stores
 *   text either way, so it needs no SQL.
 */
function authorEntity(version: 1 | 2 | 3): EntitySchema<Author> | EntitySchema<AuthorWithEmail> {
  if (version === 1) {
    return new EntitySchema<Author>({ name: "Author", tableName: "diadem_gen_author", properties: AUTHOR_PROPERTIES });
  }
  return new EntitySchema<AuthorWithEmail>({
    name: "Author",
    tableName: "diadem_gen_author",
    properties: {
      ...AUTHOR_PROPERTIES,
      name: { type: "string", length: version === 3 ? 500 : 255 },
      email: { type: "string", nullable: true },
    },
  });
}

const at = (seconds: number): Date => new Date(Date.UTC(2026, 10, 23, 12, 0, seconds));

function expectCreated(result: GenerateMigrationsResult): Extract<GenerateMigrationsResult, { status: "created" }> {
  if (result.status !== "created") {
    throw new Error(`expected migrations to be created, got ${result.status}`);
  }
  return result;
}

/** Every file under `root` with its contents, for before/after comparisons. */
function tree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else {
        files[relative(root, path)] = readFileSync(path, "utf8");
      }
    }
  };
  if (existsSync(root)) {
    walk(root);
  }
  return files;
}

describe("MigrationGenerator", () => {
  const bases: string[] = [];
  afterEach(() => {
    for (const base of bases.splice(0)) {
      chmodSync(base, 0o755);
      for (const dialect of DIALECTS) {
        if (existsSync(join(base, dialect))) {
          chmodSync(join(base, dialect), 0o755);
        }
      }
      rmSync(base, { recursive: true, force: true });
    }
  });

  function newBase(): string {
    const base = mkdtempSync(join(TEMP_ROOT, "generator-"));
    bases.push(base);
    return base;
  }

  const generator = new MigrationGenerator();

  it("writes an identically named ESM migration and a snapshot for each dialect, without a database", async () => {
    const basePath = newBase();
    const result = expectCreated(await generator.generate({ entities: [authorEntity(1)], basePath, name: "init", now: at(1) }));

    expect(result.className).toBe("Migration20261123120001_init");
    expect(result.migrations.map((m) => m.dialect)).toEqual([...DIALECTS]);
    for (const migration of result.migrations) {
      expect(migration.file).toBe(join(basePath, migration.dialect, "Migration20261123120001_init.js"));
      expect(migration.schemaChanged).toBe(true);
      const code = readFileSync(migration.file, "utf8");
      expect(code).toMatch(/^import \{ Migration \} from '@mikro-orm\/migrations';/);
      expect(code).toContain("export class Migration20261123120001_init extends Migration");
      expect(code).toContain("name = 'Migration20261123120001_init';");
      expect(code).not.toMatch(/require\(|exports\./);
      expect(existsSync(join(basePath, migration.dialect, SNAPSHOT_FILE))).toBe(true);
    }
    expect(readdirSync(basePath).sort()).toEqual([...DIALECTS].sort());
  });

  it("emits dialect-specific SQL", async () => {
    const basePath = newBase();
    const result = expectCreated(await generator.generate({ entities: [authorEntity(1)], basePath, now: at(2) }));
    const up = Object.fromEntries(result.migrations.map((m) => [m.dialect, m.statements.up.join("\n")]));
    expect(up["postgresql"]).toMatch(/"meta" jsonb not null/);
    expect(up["mariadb"]).toMatch(/`meta` json not null/);
    expect(up["mariadb"]).toMatch(/`created_at` datetime\(3\) not null/);
    expect(up["sqlite"]).toMatch(/`active` integer not null/);
  });

  it("reports no changes and writes nothing when the entities match the snapshots", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(1)], basePath, now: at(3) });
    const before = tree(basePath);

    expect(await generator.generate({ entities: [authorEntity(1)], basePath, now: at(4) })).toEqual({ status: "noChanges" });
    expect(tree(basePath)).toEqual(before);
  });

  it("generates an incremental migration with up and down statements", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(1)], basePath, name: "init", now: at(5) });
    const result = expectCreated(await generator.generate({ entities: [authorEntity(2)], basePath, name: "add_email", now: at(6) }));

    const postgres = result.migrations.find((m) => m.dialect === "postgresql");
    expect(postgres?.statements.up).toEqual(['alter table "diadem_gen_author" add "email" varchar(255) null;']);
    expect(postgres?.statements.down).toEqual(['alter table "diadem_gen_author" drop column "email";']);
  });

  it("writes a no-op migration for a dialect the change does not affect, keeping folders in step", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(2)], basePath, now: at(7) });
    const sqliteSnapshot = readFileSync(join(basePath, "sqlite", SNAPSHOT_FILE), "utf8");

    const result = expectCreated(await generator.generate({ entities: [authorEntity(3)], basePath, name: "longer_name", now: at(8) }));
    const byDialect = Object.fromEntries(result.migrations.map((m) => [m.dialect, m]));

    expect(byDialect["postgresql"]?.schemaChanged).toBe(true);
    expect(byDialect["mariadb"]?.schemaChanged).toBe(true);
    expect(byDialect["sqlite"]?.schemaChanged).toBe(false);
    expect(readFileSync(join(basePath, "sqlite", `${result.className}.js`), "utf8")).toContain("async up() {\n  }");
    expect(readFileSync(join(basePath, "sqlite", SNAPSHOT_FILE), "utf8")).toBe(sqliteSnapshot);
    for (const dialect of DIALECTS) {
      expect(readdirSync(join(basePath, dialect)).filter((f) => f.endsWith(".js"))).toHaveLength(2);
    }
  });

  it("writes no files for any dialect when one dialect fails", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(1)], basePath, now: at(9) });
    const before = tree(basePath);

    const mariadbMissing = new MigrationGenerator(
      {},
      new DriverLoader((specifier) =>
        specifier === "@mikro-orm/mariadb"
          ? Promise.reject(Object.assign(new Error("Cannot find package '@mikro-orm/mariadb' imported from x"), { code: "ERR_MODULE_NOT_FOUND" }))
          : import(specifier),
      ),
    );

    const error = await mariadbMissing.generate({ entities: [authorEntity(2)], basePath, now: at(10) }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MigrationGenerationError);
    expect((error as MigrationGenerationError).dialect).toBe("mariadb");
    expect((error as MigrationGenerationError).message).toContain("npm install @mikro-orm/mariadb@");
    expect((error as MigrationGenerationError).message).toContain("--dialects");
    expect(tree(basePath)).toEqual(before);
    expect(readdirSync(basePath).some((entry) => entry.startsWith(".diadem-staging-"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("undoes every move when writing a later dialect's files fails", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(1)], basePath, now: at(11) });
    const before = tree(basePath);

    chmodSync(join(basePath, "sqlite"), 0o555); // SQLite is committed last
    try {
      await expect(generator.generate({ entities: [authorEntity(2)], basePath, now: at(12) })).rejects.toThrow(
        /Could not write the migrations; nothing was changed/,
      );
    } finally {
      chmodSync(join(basePath, "sqlite"), 0o755);
    }
    expect(tree(basePath)).toEqual(before);
  });

  it("refuses to reuse a timestamp that already exists", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(1)], basePath, now: at(13) });
    await expect(generator.generate({ entities: [authorEntity(2)], basePath, now: at(13) })).rejects.toThrow(/same timestamp already exists/);
  });

  it("does not reject a run with no changes in the same second as the previous migration", async () => {
    const basePath = newBase();
    await generator.generate({ entities: [authorEntity(1)], basePath, now: at(14) });
    expect(await generator.generate({ entities: [authorEntity(1)], basePath, now: at(14) })).toEqual({ status: "noChanges" });
  });

  it("generates only the requested dialects", async () => {
    const basePath = newBase();
    const result = expectCreated(
      await generator.generate({ entities: [authorEntity(1)], basePath, dialects: ["sqlite", "postgresql"], now: at(15) }),
    );
    expect(result.migrations.map((m) => m.dialect)).toEqual(["postgresql", "sqlite"]);
    expect(readdirSync(basePath).sort()).toEqual(["postgresql", "sqlite"]);
  });

  it.each([[[]], [["oracle"]]])("rejects dialects %j", async (dialects) => {
    await expect(
      generator.generate({ entities: [authorEntity(1)], basePath: newBase(), dialects: dialects as unknown as Dialect[] }),
    ).rejects.toThrow(/non-empty subset/);
  });

  it.each(["has space", "dash-ed", "", "x".repeat(65)])("rejects the migration name %j", async (name) => {
    await expect(generator.generate({ entities: [authorEntity(1)], basePath: newBase(), name })).rejects.toBeInstanceOf(
      MigrationGenerationError,
    );
  });
});

describe.each(DIALECTS)("generated migrations applied through migrate() on %s", (dialect: Dialect) => {
  it("apply cleanly to an empty database and then upgrade it, keeping data", async () => {
    const basePath = mkdtempSync(join(TEMP_ROOT, "generated-apply-"));
    const database = await createFreshDatabase(dialect);
    const generator = new MigrationGenerator();
    try {
      const init = expectCreated(await generator.generate({ entities: [authorEntity(1)], basePath, name: "init", now: at(20) }));

      const orm = await connector.connect({ url: database.url, entities: [], orm: NO_ENTITIES });
      try {
        expect((await connector.migrate(orm, { basePath })).applied).toEqual([init.className]);
        await orm.em
          .getConnection()
          .execute(
            "insert into diadem_gen_author (name, meta, active, created_at) values ('Ada', '{\"a\":1}', true, '2026-11-23 12:00:00.123')",
            [],
            "run",
          );

        const change = expectCreated(await generator.generate({ entities: [authorEntity(2)], basePath, name: "add_email", now: at(21) }));
        const longer = expectCreated(await generator.generate({ entities: [authorEntity(3)], basePath, name: "longer", now: at(22) }));
        expect((await connector.migrate(orm, { basePath })).applied).toEqual([change.className, longer.className]);

        await orm.em.getConnection().execute("update diadem_gen_author set email = 'ada@example.com'", [], "run");
        const rows = await orm.em.getConnection().execute<Record<string, unknown>[]>("select name, email from diadem_gen_author");
        expect(rows).toEqual([{ name: "Ada", email: "ada@example.com" }]);
      } finally {
        await orm.close(true);
      }

      // With entities v3 the database now matches the generated schema exactly.
      const typed = await connector.connect({ url: database.url, entities: [authorEntity(3)] });
      try {
        const diff = await typed.schema.getUpdateSchemaSQL({ wrap: false });
        expect(diff.trim()).toBe("");
      } finally {
        await typed.close(true);
      }
    } finally {
      await database.dispose();
      rmSync(basePath, { recursive: true, force: true });
    }
  });
});

describe("diadem-db-generate CLI", () => {
  function capture(): { lines: string[]; errors: string[]; output: { stdout: (l: string) => void; stderr: (l: string) => void } } {
    const lines: string[] = [];
    const errors: string[] = [];
    return { lines, errors, output: { stdout: (l) => lines.push(l), stderr: (l) => errors.push(l) } };
  }

  it("generates migrations from an entities module", async () => {
    const cwd = mkdtempSync(join(TEMP_ROOT, "cli-"));
    try {
      const io = capture();
      const code = await runGenerateCli(["--entities", join(ENTITY_FIXTURES, "cli-notes.mjs"), "--path", "migrations", "--name", "init"], {
        cwd,
        output: io.output,
      });
      expect(io.errors).toEqual([]);
      expect(code).toBe(0);
      expect(io.lines[0]).toMatch(/^Created Migration\d{14}_init:$/);
      for (const dialect of DIALECTS) {
        expect(readdirSync(join(cwd, "migrations", dialect)).filter((f) => f.endsWith("_init.js"))).toHaveLength(1);
      }

      const again = capture();
      expect(await runGenerateCli(["--entities", join(ENTITY_FIXTURES, "cli-notes.mjs"), "--path", "migrations"], { cwd, output: again.output })).toBe(0);
      expect(again.lines).toEqual(["No schema changes; no migrations written."]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    [[], 2, /--entities and --path are required/],
    [["--entities", "x.mjs"], 2, /--entities and --path are required/],
    [["--bogus"], 2, /Unknown option/],
    [["--entities", "does-not-exist.mjs", "--path", "m"], 1, /Could not load entities/],
    [["--entities", join(ENTITY_FIXTURES, "empty.mjs"), "--path", "m"], 1, /non-empty array/],
  ])("exits with an error for %j", async (args, exitCode, message) => {
    const io = capture();
    expect(await runGenerateCli(args, { cwd: TEMP_ROOT, output: io.output })).toBe(exitCode);
    expect(io.errors.join("\n")).toMatch(message);
  });

  it("accepts --dialects", async () => {
    const cwd = mkdtempSync(join(TEMP_ROOT, "cli-dialects-"));
    try {
      const io = capture();
      const args = ["--entities", join(ENTITY_FIXTURES, "cli-notes.mjs"), "--path", "m", "--dialects", "sqlite"];
      expect(await runGenerateCli(args, { cwd, output: io.output })).toBe(0);
      expect(readdirSync(join(cwd, "m"))).toEqual(["sqlite"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("prints usage for --help", async () => {
    const io = capture();
    expect(await runGenerateCli(["--help"], { cwd: TEMP_ROOT, output: io.output })).toBe(0);
    expect(io.lines.join("\n")).toMatch(/^Usage: diadem-db-generate/);
  });
});
