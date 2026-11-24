import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MariaDbDriver } from "@mikro-orm/mariadb";
import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { SqliteDriver } from "@mikro-orm/sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { DIALECTS, DatabaseDriverLoadError, DatabaseDriverMissingError, type Dialect } from "../../src/index.js";
import { DriverLoader, type ModuleImporter } from "../../src/drivers/driver-loader.js";

const MIKRO_ORM_VERSION = "7.2.8";

/**
 * A directory outside this repo's node_modules, so modules placed in it resolve packages the
 * way an app that has not installed them would. Imports there fail with Node's real
 * ERR_MODULE_NOT_FOUND error.
 */
const isolatedDirectory = mkdtempSync(join(tmpdir(), "diadem-driver-loader-"));
afterAll(() => {
  rmSync(isolatedDirectory, { recursive: true, force: true });
});

/**
 * An importer that imports `specifier` the way an app without it installed would: in a real
 * `node` child process whose module lives in {@link isolatedDirectory}. The child's genuine
 * error (code and message) is re-thrown here.
 *
 * Importing in-process doesn't work: Vitest rewrites dynamic imports and resolves bare
 * specifiers with a fallback to this project's node_modules, so every "missing" package
 * would resolve.
 */
function importerResolvingFromEmptyApp(reexport: (specifier: string) => string = (s) => s): ModuleImporter {
  return (specifier: string): Promise<unknown> => {
    const file = join(isolatedDirectory, `probe-${String(Math.random()).slice(2)}.mjs`);
    writeFileSync(file, `export * from ${JSON.stringify(reexport(specifier))};\n`);
    const script =
      `import(${JSON.stringify(pathToFileURL(file).href)}).then(` +
      `() => console.log(JSON.stringify({ ok: true })),` +
      `(e) => console.log(JSON.stringify({ ok: false, code: e.code, message: e.message })))`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: isolatedDirectory,
      encoding: "utf8",
    });
    const result = JSON.parse(child.stdout) as { ok: boolean; code?: string; message?: string };
    if (result.ok) {
      return Promise.reject(new Error(`expected ${specifier} to be unresolvable from ${isolatedDirectory}`));
    }
    return Promise.reject(Object.assign(new Error(result.message), { code: result.code }));
  };
}

async function loadError(loader: DriverLoader, dialect: Dialect): Promise<Error> {
  try {
    await loader.load(dialect);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected load() to throw");
}

describe("DriverLoader: installed drivers", () => {
  const loader = new DriverLoader();

  it.each([
    ["postgresql", "@mikro-orm/postgresql", PostgreSqlDriver],
    ["mariadb", "@mikro-orm/mariadb", MariaDbDriver],
    ["sqlite", "@mikro-orm/sqlite", SqliteDriver],
  ] as const)("loads the %s driver class from %s", async (dialect, packageName, driverClass) => {
    const loaded = await loader.load(dialect);
    expect(loaded.dialect).toBe(dialect);
    expect(loaded.packageName).toBe(packageName);
    expect(loaded.driver).toBe(driverClass);
  });

  it("maps every dialect to its package", () => {
    expect(DIALECTS.map((d) => DriverLoader.packageNameFor(d))).toEqual([
      "@mikro-orm/postgresql",
      "@mikro-orm/mariadb",
      "@mikro-orm/sqlite",
    ]);
  });
});

describe("DriverLoader: missing or broken installs", () => {
  it.each(DIALECTS)("reports a missing %s driver with the package and exact version to install", async (dialect) => {
    const error = await loadError(new DriverLoader(importerResolvingFromEmptyApp()), dialect);

    expect(error).toBeInstanceOf(DatabaseDriverMissingError);
    const missing = error as DatabaseDriverMissingError;
    expect(missing.dialect).toBe(dialect);
    expect(missing.packageName).toBe(DriverLoader.packageNameFor(dialect));
    expect(missing.message).toContain(`npm install ${missing.packageName}@${MIKRO_ORM_VERSION}`);
    expect(missing.message).toContain(`@mikro-orm/core ${MIKRO_ORM_VERSION}`);
  });

  it("distinguishes a missing dependency of an installed driver from a missing driver", async () => {
    const loader = new DriverLoader(importerResolvingFromEmptyApp(() => "kysely-not-installed"));
    const error = await loadError(loader, "postgresql");

    expect(error).toBeInstanceOf(DatabaseDriverLoadError);
    expect(error).not.toBeInstanceOf(DatabaseDriverMissingError);
    expect(error.message).toContain('dependency "kysely-not-installed"');
  });

  it("explains native binding failures with a rebuild command", async () => {
    const loader = new DriverLoader(() =>
      Promise.reject(new Error("Could not locate the bindings file. Tried: build/Release/better_sqlite3.node")),
    );
    const error = await loadError(loader, "sqlite");

    expect(error).toBeInstanceOf(DatabaseDriverLoadError);
    expect(error.message).toContain("npm rebuild better-sqlite3");
  });

  it("reports a driver package that lacks the expected export (version skew)", async () => {
    const loader = new DriverLoader(() => Promise.resolve({ SomethingElse: (): void => undefined }));
    const error = await loadError(loader, "mariadb");

    expect(error).toBeInstanceOf(DatabaseDriverLoadError);
    expect(error.message).toContain("does not export MariaDbDriver");
  });

  it("wraps other load failures with a sanitized cause", async () => {
    const loader = new DriverLoader(() =>
      Promise.reject(Object.assign(new Error("init failed for postgres://admin:hunter2@db/app"), { secret: "hunter2" })),
    );
    const error = await loadError(loader, "postgresql");

    expect(error).toBeInstanceOf(DatabaseDriverLoadError);
    expect(error.message).not.toContain("hunter2");
    expect(error.message).toContain("postgres://admin:***@db/app");
    expect(JSON.stringify(error.cause)).not.toContain("hunter2");
    expect(String((error.cause as Error).stack)).not.toContain("hunter2");
  });
});
