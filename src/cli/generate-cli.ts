import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { SqlOrmOptions } from "../connection/mikro-orm-settings.js";
import type { Dialect } from "../dialect.js";
import { DatabaseError } from "../errors.js";
import { MigrationGenerator } from "../generator/migration-generator.js";

export interface CliOutput {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

export interface CliEnvironment {
  readonly cwd: string;
  readonly output: CliOutput;
}

const USAGE = `Usage: diadem-db-generate --entities <module> --path <migrations> [--name <label>]

Writes one migration per dialect (postgresql, mariadb, sqlite) for the difference between the
app's entities and each dialect's snapshot. Never connects to a database. Writes all three
migrations or none.

Options:
  --entities <module>  ES module exporting the entities as \`entities\` or as its default export.
                       Point it at compiled JavaScript, or run this command under a TypeScript loader.
  --path <migrations>  The app's migrations base path; each dialect gets a subfolder.
  --name <label>       Optional label, e.g. add_email (letters, digits, underscores).
  --dialects <list>    Comma-separated subset of postgresql,mariadb,sqlite. Default: all three.
  --help               Show this help.`;

/** Runs the generator command. Returns the process exit code. Never throws. */
export async function runGenerateCli(argv: readonly string[], environment: CliEnvironment): Promise<number> {
  const { output } = environment;

  let values: { entities?: string; path?: string; name?: string; dialects?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        entities: { type: "string" },
        path: { type: "string" },
        name: { type: "string" },
        dialects: { type: "string" },
        help: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error: unknown) {
    output.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }

  if (values.help === true) {
    output.stdout(USAGE);
    return 0;
  }
  if (values.entities === undefined || values.path === undefined) {
    output.stderr(`Both --entities and --path are required.\n\n${USAGE}`);
    return 2;
  }

  let entities: NonNullable<SqlOrmOptions["entities"]>;
  try {
    entities = await loadEntities(resolve(environment.cwd, values.entities));
  } catch (error: unknown) {
    output.stderr(`Could not load entities from ${values.entities}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  try {
    const generator = new MigrationGenerator({ baseDirectory: environment.cwd });
    const result = await generator.generate({
      entities,
      basePath: values.path,
      ...(values.name === undefined ? {} : { name: values.name }),
      ...(values.dialects === undefined ? {} : { dialects: values.dialects.split(",").map((d) => d.trim()) as Dialect[] }),
    });
    if (result.status === "noChanges") {
      output.stdout("No schema changes; no migrations written.");
      return 0;
    }
    output.stdout(`Created ${result.className}:`);
    for (const migration of result.migrations) {
      const note = migration.schemaChanged ? `${String(migration.statements.up.filter((s) => s !== "").length)} statement(s)` : "no SQL needed on this dialect";
      output.stdout(`  ${migration.dialect.padEnd(10)} ${migration.file} (${note})`);
    }
    return 0;
  } catch (error: unknown) {
    if (error instanceof DatabaseError) {
      output.stderr(error.message);
      return 1;
    }
    output.stderr(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function loadEntities(file: string): Promise<NonNullable<SqlOrmOptions["entities"]>> {
  const module = (await import(pathToFileURL(file).href)) as { entities?: unknown; default?: unknown };
  const candidate = module.entities ?? module.default;
  if (!Array.isArray(candidate) || candidate.length === 0) {
    throw new Error("expected a non-empty array exported as `entities` or as the default export");
  }
  // MikroORM validates each entry during discovery, with more specific errors than we could give here.
  return candidate as NonNullable<SqlOrmOptions["entities"]>;
}
