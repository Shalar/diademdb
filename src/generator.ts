/**
 * `@diademwom/db/generator`: the development-only migration generator. Kept out of the main
 * entry point so apps don't load it at runtime.
 */
export { MigrationGenerator, SNAPSHOT_FILE } from "./generator/migration-generator.js";
export type {
  GenerateMigrationsOptions,
  GenerateMigrationsResult,
  GeneratedMigration,
  MigrationGeneratorOptions,
} from "./generator/migration-generator.js";
export type { MigrationStatements } from "./generator/esm-migration-file.js";
export { runGenerateCli } from "./cli/generate-cli.js";
export type { CliEnvironment, CliOutput } from "./cli/generate-cli.js";
export { MigrationGenerationError } from "./errors.js";
export type { PassThroughOrmOptions, SqlOrmOptions } from "./connection/mikro-orm-settings.js";
