import { runGenerateCli } from "./cli/generate-cli.js";

// Entry point for the `diadem-db-generate` bin. tsup adds the shebang.
const exitCode = await runGenerateCli(process.argv.slice(2), {
  cwd: process.cwd(),
  output: {
    stdout: (line: string): void => {
      process.stdout.write(`${line}\n`);
    },
    stderr: (line: string): void => {
      process.stderr.write(`${line}\n`);
    },
  },
});
process.exitCode = exitCode;
