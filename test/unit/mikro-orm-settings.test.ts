import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { describe, expect, it } from "vitest";
import { buildOrmOptions } from "../../src/connection/mikro-orm-settings.js";
import { ConnectionUrlParser } from "../../src/index.js";

const parser = new ConnectionUrlParser("/srv/app");
const build = (url: string, passThrough?: Parameters<typeof buildOrmOptions>[4]): ReturnType<typeof buildOrmOptions> =>
  buildOrmOptions(parser.parse(url), PostgreSqlDriver, [], 4_000, passThrough);

describe("buildOrmOptions", () => {
  it("sets every connection field explicitly, so MIKRO_ORM_* env vars cannot override them", () => {
    expect(build("postgres://app:p%40ss@db.local:6543/main?schema=tenant")).toMatchObject({
      driver: PostgreSqlDriver,
      clientUrl: "postgres://app:p%40ss@db.local:6543/main",
      host: "db.local",
      port: 6543,
      user: "app",
      password: "p@ss",
      dbName: "main",
      schema: "tenant",
    });
  });

  it("fills in the default port when the URL omits it", () => {
    expect(build("postgres://u:p@h/app").port).toBe(5432);
    expect(build("mariadb://u:p@h/app").port).toBe(3306);
  });

  it("removes IPv6 brackets, which the drivers would otherwise resolve as a host name", () => {
    expect(build("postgres://u:p@[::1]:5432/app").host).toBe("::1");
  });

  it("disables ensureDatabase by default so connect() never creates a database", () => {
    expect(build("postgres://u:p@h/app").ensureDatabase).toBe(false);
  });

  it("lets callers opt back into ensureDatabase and pass other options through", () => {
    const settings = build("postgres://u:p@h/app", { ensureDatabase: true, debug: true });
    expect(settings.ensureDatabase).toBe(true);
    expect(settings.debug).toBe(true);
  });

  it.each([
    ["postgres://u:p@h/app", { connectionTimeoutMillis: 4_000 }],
    ["postgres://u:p@h/app?sslmode=disable", { connectionTimeoutMillis: 4_000, ssl: false }],
    ["postgres://u:p@h/app?sslmode=require", { connectionTimeoutMillis: 4_000, ssl: { rejectUnauthorized: false } }],
    ["postgres://u:p@h/app?sslmode=verify-full", { connectionTimeoutMillis: 4_000, ssl: { rejectUnauthorized: true } }],
    ["mariadb://u:p@h/app", { connectTimeout: 4_000 }],
    ["mariadb://u:p@h/app?sslmode=disable", { connectTimeout: 4_000 }],
    ["mariadb://u:p@h/app?sslmode=require", { connectTimeout: 4_000, ssl: { rejectUnauthorized: false } }],
    ["mariadb://u:p@h/app?sslmode=verify-full", { connectTimeout: 4_000, ssl: { rejectUnauthorized: true } }],
  ])("%s → driverOptions %j", (url, driverOptions) => {
    expect(build(url).driverOptions).toEqual(driverOptions);
  });

  it("merges caller driverOptions, with the URL's TLS setting taking precedence", () => {
    const settings = build("postgres://u:p@h/app?sslmode=verify-full", {
      driverOptions: { ssl: false, statement_timeout: 1_000 },
    });
    expect(settings.driverOptions).toEqual({
      ssl: { rejectUnauthorized: true },
      statement_timeout: 1_000,
      connectionTimeoutMillis: 4_000,
    });
  });

  it("uses only dbName for SQLite", () => {
    const settings = build("sqlite:data/app.db");
    expect(settings.dbName).toBe("/srv/app/data/app.db");
    expect(settings).not.toHaveProperty("host");
    expect(settings).not.toHaveProperty("clientUrl");
    expect(settings).not.toHaveProperty("driverOptions");
  });
});
