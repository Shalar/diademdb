import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  tsconfig: "tsconfig.build.json",
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  // Every @mikro-orm/* package is a peer dependency, and drivers are loaded with
  // dynamic import() so an app only needs the drivers it installs.
  external: [/^@mikro-orm\//],
});
