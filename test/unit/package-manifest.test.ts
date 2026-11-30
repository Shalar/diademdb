import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Guards packaging decisions recorded in docs/DECISIONS.md. MikroORM v7 drivers peer-depend
 * on @mikro-orm/core at an *exact* version, so every @mikro-orm package we develop against
 * must be pinned to the same version, and our peer ranges must start at it.
 */
interface PackageManifest {
  readonly type?: string;
  readonly engines?: Readonly<Record<string, string>>;
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly publishConfig?: { readonly registry?: string; readonly access?: string };
}

const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as PackageManifest;

const DRIVER_PACKAGES = ["@mikro-orm/postgresql", "@mikro-orm/mariadb", "@mikro-orm/sqlite"] as const;

function mikroOrmEntries(deps: Readonly<Record<string, string>> | undefined): [string, string][] {
  return Object.entries(deps ?? {}).filter(([name]) => name.startsWith("@mikro-orm/"));
}

describe("package manifest", () => {
  it("is ESM-only and requires Node >= 22.17 (MikroORM v7 baseline)", () => {
    expect(manifest.type).toBe("module");
    expect(manifest.engines?.["node"]).toBe(">=22.17.0");
    expect(JSON.stringify(manifest.exports)).not.toContain("require");
  });

  it("pins every @mikro-orm dev dependency to one exact version", () => {
    const versions = new Set(mikroOrmEntries(manifest.devDependencies).map(([, version]) => version));
    expect(versions.size).toBe(1);
    const [version] = [...versions];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("declares each @mikro-orm peer with a caret range starting at the pinned version", () => {
    const pinned = mikroOrmEntries(manifest.devDependencies)[0]?.[1];
    const peers = mikroOrmEntries(manifest.peerDependencies);
    expect(peers.length).toBeGreaterThan(0);
    for (const [name, range] of peers) {
      expect({ name, range }).toEqual({ name, range: `^${String(pinned)}` });
    }
  });

  it("publishes publicly to the default (npmjs) registry", () => {
    expect(manifest.publishConfig?.access).toBe("public");
    expect(manifest.publishConfig?.registry).toBeUndefined();
  });

  it("makes the three drivers optional peers and has no runtime dependencies", () => {
    for (const driver of DRIVER_PACKAGES) {
      expect(manifest.peerDependencies?.[driver]).toBeDefined();
      expect(manifest.peerDependenciesMeta?.[driver]?.optional).toBe(true);
    }
    expect(manifest.dependencies ?? {}).toEqual({});
  });
});
