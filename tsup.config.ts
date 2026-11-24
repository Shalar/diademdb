import { defineConfig, type Options } from "tsup";

const shared: Options = {
  format: ["esm"],
  platform: "node",
  target: "node22",
  tsconfig: "tsconfig.build.json",
  sourcemap: true,
  splitting: false,
  treeshake: true,
  // Every @mikro-orm/* package is a peer dependency, and drivers are loaded with
  // dynamic import() so an app only needs the drivers it installs.
  external: [/^@mikro-orm\//],
};

export default defineConfig([
  // Library entry points: the runtime connector and the development-only generator.
  // Code splitting puts shared modules (notably the error classes) in one chunk, so
  // `instanceof DatabaseError` works no matter which entry point threw.
  { ...shared, entry: { index: "src/index.ts", generator: "src/generator.ts" }, dts: true, clean: true, splitting: true },
  // The diadem-db-generate bin.
  { ...shared, entry: { cli: "src/cli.ts" }, dts: false, clean: false, banner: { js: "#!/usr/bin/env node" } },
]);
