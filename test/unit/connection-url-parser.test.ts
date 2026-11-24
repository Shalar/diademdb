import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ConnectionUrlParser,
  UnsupportedConnectionUrlError,
  type ConnectionTarget,
  type MariaDbConnectionTarget,
  type PostgreSqlConnectionTarget,
  type SqliteConnectionTarget,
} from "../../src/index.js";

const parser = new ConnectionUrlParser("/srv/app");
const PASSWORD = "S3cr3t!pw";

function parseError(url: string): UnsupportedConnectionUrlError {
  try {
    parser.parse(url);
  } catch (error: unknown) {
    if (error instanceof UnsupportedConnectionUrlError) {
      return error;
    }
    throw error;
  }
  throw new Error(`Expected parse(${JSON.stringify(url)}) to throw`);
}

function asPostgres(target: ConnectionTarget): PostgreSqlConnectionTarget {
  if (target.dialect !== "postgresql") {
    throw new Error(`expected postgresql, got ${target.dialect}`);
  }
  return target;
}

function asMariaDb(target: ConnectionTarget): MariaDbConnectionTarget {
  if (target.dialect !== "mariadb") {
    throw new Error(`expected mariadb, got ${target.dialect}`);
  }
  return target;
}

function asSqlite(target: ConnectionTarget): SqliteConnectionTarget {
  if (target.dialect !== "sqlite") {
    throw new Error(`expected sqlite, got ${target.dialect}`);
  }
  return target;
}

describe("ConnectionUrlParser: scheme to dialect", () => {
  it.each([
    ["postgres://u:p@db.local/app", "postgresql"],
    ["postgresql://u:p@db.local/app", "postgresql"],
    ["POSTGRES://u:p@db.local/app", "postgresql"],
    ["mariadb://u:p@db.local/app", "mariadb"],
    ["mysql://u:p@db.local/app", "mariadb"],
    ["sqlite:data/app.db", "sqlite"],
    ["SQLite::memory:", "sqlite"],
    ["  postgres://u:p@db.local/app  ", "postgresql"],
  ] as const)("%s selects %s", (url, dialect) => {
    expect(parser.parse(url).dialect).toBe(dialect);
  });

  it("records whether MariaDB was requested via the mysql:// alias", () => {
    expect(asMariaDb(parser.parse("mysql://u:p@h/app")).requestedScheme).toBe("mysql");
    expect(asMariaDb(parser.parse("mariadb://u:p@h/app")).requestedScheme).toBe("mariadb");
  });

  it.each(["mongodb://u:p@h/app", "file:/tmp/app.db", "http://h/app", "sqlserver://h/app", "redis://h"])(
    "rejects unsupported scheme %s and names it",
    (url) => {
      const error = parseError(url);
      expect(error.message).toMatch(/Unsupported connection URL scheme/);
      expect(error.message).toContain(`"${url.split(":")[0] ?? ""}:"`);
      expect(error.message).toContain("postgres://");
    },
  );

  it.each(["", "   ", "localhost:5432", "//h/app", "not a url"])("rejects %j without a scheme", (url) => {
    // "localhost:5432" parses as scheme "localhost:", so it's reported as unsupported.
    expect(parseError(url).message).toMatch(/scheme/);
  });
});

describe("ConnectionUrlParser: PostgreSQL and MariaDB fields", () => {
  it("extracts host, port, user and database", () => {
    const target = asPostgres(parser.parse("postgresql://app_user:pw@db.example.com:6543/diadem"));
    expect(target).toMatchObject({
      host: "db.example.com",
      port: 6543,
      user: "app_user",
      database: "diadem",
      tls: undefined,
      schema: undefined,
    });
  });

  it("leaves port and user undefined when absent", () => {
    const target = asMariaDb(parser.parse("mariadb://db.example.com/diadem"));
    expect(target.port).toBeUndefined();
    expect(target.user).toBeUndefined();
    expect(target.secrets).toEqual([]);
  });

  it("decodes percent-encoded user, password and database names", () => {
    const target = asPostgres(parser.parse("postgres://us%40er:p%40ss%2Fw%3Ard@h/my%20db"));
    expect(target.user).toBe("us@er");
    expect(target.password).toBe("p@ss/w:rd");
    expect(target.database).toBe("my db");
    expect(target.secrets).toEqual(expect.arrayContaining(["p%40ss%2Fw%3Ard", "p@ss/w:rd"]));
  });

  it("removes query parameters from clientUrl (MikroORM would ignore them) and keeps credentials", () => {
    const target = asPostgres(parser.parse(`postgres://u:${PASSWORD}@h:5432/app?sslmode=require&schema=tenant`));
    expect(target.clientUrl).toBe(`postgres://u:${PASSWORD}@h:5432/app`);
    expect(target.tls).toBe("require");
    expect(target.schema).toBe("tenant");
  });

  it("masks the password in redactedUrl", () => {
    const target = asMariaDb(parser.parse(`mariadb://u:${PASSWORD}@h:3306/app?sslmode=verify-full`));
    expect(target.redactedUrl).toBe("mariadb://u:***@h:3306/app");
    expect(target.redactedUrl).not.toContain(PASSWORD);
  });

  it("keeps IPv6 hosts in bracket form", () => {
    expect(asPostgres(parser.parse("postgres://u:p@[::1]:5432/app")).host).toBe("[::1]");
  });

  it.each(["disable", "require", "verify-full"] as const)("accepts sslmode=%s", (mode) => {
    expect(asPostgres(parser.parse(`postgres://u:p@h/app?sslmode=${mode}`)).tls).toBe(mode);
    expect(asMariaDb(parser.parse(`mariadb://u:p@h/app?sslmode=${mode}`)).tls).toBe(mode);
  });

  it.each([
    ["postgres://u:p@h/app?sslmode=prefer", /unsupported sslmode/],
    ["postgres://u:p@h/app?sslmode=verify-ca", /unsupported sslmode/],
    ["postgres://u:p@h/app?ssl=true", /unsupported parameter "ssl"/],
    ["postgres://u:p@h/app?application_name=x", /unsupported parameter "application_name"/],
    ["mariadb://u:p@h/app?schema=x", /unsupported parameter "schema"/],
    ["postgres://u:p@h/app?sslmode=require&sslmode=disable", /repeats the parameter "sslmode"/],
    ["postgres://u:p@h/app?schema=", /empty `schema`/],
  ])("rejects %s", (url, message) => {
    expect(parseError(url).message).toMatch(message);
  });

  it.each([
    // WHATWG URL itself rejects an empty authority host, so this surfaces as a parse failure.
    ["postgres://u:p@/app", /could not be parsed/],
    ["postgres://u:p@:5432/app", /could not be parsed|no host/],
    ["postgres://u:p@h", /no database name/],
    ["postgres://u:p@h/", /no database name/],
    ["mariadb://u:p@h/app/extra", /single database name/],
    ["postgres://u:p@h/app#frag", /fragment/],
    ["postgres://:p@h/app", /password but no user/],
    ["postgres://u:p@h:99999/app", /could not be parsed/],
  ])("rejects malformed %s", (url, message) => {
    expect(parseError(url).message).toMatch(message);
  });

  it("never includes the password or the URL in any parse error", () => {
    const badUrls = [
      `postgres://u:${PASSWORD}@h:99999/app`,
      `postgres://u:${PASSWORD}@h`,
      `postgres://u:${PASSWORD}@h/app?sslmode=${PASSWORD}`,
      `postgres://u:${PASSWORD}@h/app?${PASSWORD}=1`,
      `postgres://u:${PASSWORD}@h/a/b`,
      `mongodb://u:${PASSWORD}@h/app`,
    ];
    for (const url of badUrls) {
      const error = parseError(url);
      expect(error.message, url).not.toContain(PASSWORD);
      expect(error.message, url).not.toContain(encodeURIComponent(PASSWORD));
    }
  });
});

describe("ConnectionUrlParser: SQLite", () => {
  it("recognises sqlite::memory:", () => {
    expect(asSqlite(parser.parse("sqlite::memory:"))).toEqual({
      dialect: "sqlite",
      dbName: ":memory:",
      inMemory: true,
      redactedUrl: "sqlite::memory:",
      secrets: [],
    });
  });

  it.each([
    ["sqlite:data/app.db", "/srv/app/data/app.db"],
    ["sqlite:./app.db", "/srv/app/app.db"],
    ["sqlite:../shared/app.db", "/srv/shared/app.db"],
    ["sqlite:/var/lib/diadem/app.db", "/var/lib/diadem/app.db"],
    ["sqlite:///var/lib/diadem/app.db", "/var/lib/diadem/app.db"],
  ])("%s resolves to %s", (url, dbName) => {
    const target = asSqlite(parser.parse(url));
    expect(target.dbName).toBe(dbName);
    expect(target.inMemory).toBe(false);
    expect(target.redactedUrl).toBe(`sqlite:${dbName}`);
  });

  it("resolves relative paths against the working directory by default", () => {
    expect(asSqlite(new ConnectionUrlParser().parse("sqlite:app.db")).dbName).toBe(`${process.cwd()}/app.db`);
  });

  it.each([
    ["sqlite:", /no file path/],
    ["sqlite://app.db", /ambiguous/],
    ["sqlite://", /ambiguous/],
    ["sqlite:app.db?mode=ro", /query parameters/],
    ["sqlite:app.db#x", /query parameters/],
  ])("rejects %s", (url, message) => {
    expect(parseError(url).message).toMatch(message);
  });
});

describe("ConnectionUrlParser: types", () => {
  it("returns a union discriminated by dialect", () => {
    expectTypeOf<ReturnType<ConnectionUrlParser["parse"]>>().toEqualTypeOf<ConnectionTarget>();
    const target = parser.parse("sqlite::memory:");
    if (target.dialect === "sqlite") {
      expectTypeOf(target).toEqualTypeOf<SqliteConnectionTarget>();
      expectTypeOf(target.dbName).toBeString();
    } else if (target.dialect === "mariadb") {
      expectTypeOf(target.requestedScheme).toEqualTypeOf<"mariadb" | "mysql">();
    } else {
      expectTypeOf(target.schema).toEqualTypeOf<string | undefined>();
    }
  });
});
