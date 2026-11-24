import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Constructor, IMigrationGenerator, MigrationDiff } from "@mikro-orm/core";
import { MigrationGenerator as MikroOrmMigrationGenerator } from "@mikro-orm/migrations";

/** Statements for one migration. */
export interface MigrationStatements {
  readonly up: readonly string[];
  readonly down: readonly string[];
}

/** Escapes SQL for a JavaScript template literal, like MikroORM's own generators. */
function templateLiteral(sql: string): string {
  return `\`${sql.replace(/[`$\\]/g, "\\$&")}\``;
}

function statementsBlock(statements: readonly string[]): string {
  // MikroORM uses "" entries as blank-line separators between statement groups.
  return statements.map((sql) => (sql === "" ? "\n" : `    this.addSql(${templateLiteral(sql)});\n`)).join("");
}

/**
 * Renders a migration as plain ESM JavaScript. MikroORM's own `emit: 'js'` produces
 * CommonJS, which doesn't load in `"type": "module"` apps, and `emit: 'ts'` needs a
 * TypeScript loader at runtime.
 */
export function renderEsmMigration(className: string, statements: MigrationStatements): string {
  let code = `import { Migration } from '@mikro-orm/migrations';\n\n`;
  code += `export class ${className} extends Migration {\n\n`;
  code += `  name = '${className}';\n\n`;
  code += `  async up() {\n${statementsBlock(statements.up)}  }\n`;
  if (statements.down.length > 0) {
    code += `\n  async down() {\n${statementsBlock(statements.down)}  }\n`;
  }
  code += `\n}\n`;
  return code;
}

/**
 * A MikroORM migration generator class that writes ESM files under a fixed class name.
 * MikroORM derives the name from `new Date()` inside each `generate()` call, which would give
 * each dialect a different name and let the file name and class name drift apart.
 */
export function esmMigrationGeneratorFor(className: string): Constructor<IMigrationGenerator> {
  return class EsmMigrationGenerator extends MikroOrmMigrationGenerator {
    public override generate(diff: MigrationDiff, path?: string): Promise<[string, string]> {
      const directory = path ?? this.options.path;
      if (directory === undefined) {
        return Promise.reject(new Error("No migrations path configured."));
      }
      const fileName = `${className}.js`;
      const code = renderEsmMigration(className, diff);
      writeFileSync(join(directory, fileName), code, { flush: true });
      return Promise.resolve([code, fileName]);
    }

    public generateMigrationFile(name: string, diff: MigrationDiff): string {
      return renderEsmMigration(name, diff);
    }
  };
}
