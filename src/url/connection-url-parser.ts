import { isAbsolute, resolve } from "node:path";
import { UnsupportedConnectionUrlError } from "../errors.js";
import { SecretRedactor } from "../security/secret-redactor.js";
import type {
  ConnectionTarget,
  MariaDbConnectionTarget,
  PostgreSqlConnectionTarget,
  SqliteConnectionTarget,
  TlsMode,
} from "./parsed-connection.js";

const SUPPORTED_SCHEMES = "postgres://, postgresql://, mariadb://, mysql:// or sqlite:";
const TLS_MODES: readonly TlsMode[] = ["disable", "require", "verify-full"];
const POSTGRES_PARAMETERS: readonly string[] = ["sslmode", "schema"];
const MARIADB_PARAMETERS: readonly string[] = ["sslmode"];

/**
 * Parses a connection string and picks the dialect from its scheme.
 *
 * | Scheme | Dialect |
 * |---|---|
 * | `postgres://`, `postgresql://` | PostgreSQL |
 * | `mariadb://`, `mysql://` | MariaDB |
 * | `sqlite:` | SQLite |
 *
 * SQLite forms:
 * - `sqlite::memory:` is an in-memory database.
 * - `sqlite:data/app.db` is relative to `baseDirectory`, which defaults to the working directory.
 * - `sqlite:/abs/app.db` and `sqlite:///abs/app.db` are absolute.
 *
 * Server URLs accept these query parameters: `sslmode` (`disable`, `require` or
 * `verify-full`) and, for Postgres, `schema`. Anything else is rejected rather than ignored,
 * because MikroORM silently drops unknown parameters. A dropped `sslmode`, for example,
 * would mean an unencrypted connection.
 *
 * Error messages never include the URL, since it may contain a password.
 */
export class ConnectionUrlParser {
  public constructor(private readonly baseDirectory: string = process.cwd()) {}

  public parse(connectionUrl: string): ConnectionTarget {
    const url = connectionUrl.trim();
    const scheme = ConnectionUrlParser.schemeOf(url);
    switch (scheme) {
      case "postgres:":
      case "postgresql:":
        return this.parsePostgres(url);
      case "mariadb:":
      case "mysql:":
        return this.parseMariaDb(url, scheme === "mysql:" ? "mysql" : "mariadb");
      case "sqlite:":
        return this.parseSqlite(url);
      case undefined:
        throw new UnsupportedConnectionUrlError(
          `The connection URL has no recognisable scheme. Expected ${SUPPORTED_SCHEMES}.`,
        );
      default:
        throw new UnsupportedConnectionUrlError(
          `Unsupported connection URL scheme "${scheme}". Expected ${SUPPORTED_SCHEMES}.`,
        );
    }
  }

  private parsePostgres(url: string): PostgreSqlConnectionTarget {
    const parsed = ConnectionUrlParser.parseServerUrl(url, "PostgreSQL");
    const params = ConnectionUrlParser.readParameters(parsed, "PostgreSQL", POSTGRES_PARAMETERS);
    const schema = params.get("schema");
    if (schema === "") {
      throw new UnsupportedConnectionUrlError("The PostgreSQL connection URL has an empty `schema` parameter.");
    }
    return {
      dialect: "postgresql",
      ...ConnectionUrlParser.serverFields(parsed, "PostgreSQL", params),
      schema,
    };
  }

  private parseMariaDb(url: string, requestedScheme: "mariadb" | "mysql"): MariaDbConnectionTarget {
    const parsed = ConnectionUrlParser.parseServerUrl(url, "MariaDB");
    const params = ConnectionUrlParser.readParameters(parsed, "MariaDB", MARIADB_PARAMETERS);
    return {
      dialect: "mariadb",
      ...ConnectionUrlParser.serverFields(parsed, "MariaDB", params),
      requestedScheme,
    };
  }

  private parseSqlite(url: string): SqliteConnectionTarget {
    const rest = url.slice("sqlite:".length);
    if (rest === ":memory:") {
      return { dialect: "sqlite", dbName: ":memory:", inMemory: true, redactedUrl: "sqlite::memory:", secrets: [] };
    }

    let path = rest;
    if (rest.startsWith("//")) {
      if (!rest.startsWith("///")) {
        throw new UnsupportedConnectionUrlError(
          "SQLite URLs of the form sqlite://name are ambiguous. Use sqlite:relative/path.db or sqlite:///absolute/path.db.",
        );
      }
      path = rest.slice(2);
    }
    if (path === "") {
      throw new UnsupportedConnectionUrlError("The SQLite connection URL has no file path, e.g. sqlite:data/app.db.");
    }
    if (path.includes("?") || path.includes("#")) {
      throw new UnsupportedConnectionUrlError("SQLite connection URLs do not support query parameters or fragments.");
    }

    const dbName = isAbsolute(path) ? path : resolve(this.baseDirectory, path);
    return { dialect: "sqlite", dbName, inMemory: false, redactedUrl: `sqlite:${dbName}`, secrets: [] };
  }

  private static parseServerUrl(url: string, label: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      // Deliberately not echoing the input or the URL error: both can contain the password.
      throw new UnsupportedConnectionUrlError(`The ${label} connection URL could not be parsed.`);
    }
    if (parsed.hostname === "") {
      throw new UnsupportedConnectionUrlError(`The ${label} connection URL has no host.`);
    }
    if (parsed.hash !== "") {
      throw new UnsupportedConnectionUrlError(`The ${label} connection URL must not contain a fragment (#...).`);
    }
    if (parsed.password !== "" && parsed.username === "") {
      throw new UnsupportedConnectionUrlError(`The ${label} connection URL has a password but no user name.`);
    }
    const database = ConnectionUrlParser.databaseOf(parsed);
    if (database === "") {
      throw new UnsupportedConnectionUrlError(
        `The ${label} connection URL has no database name, e.g. ${parsed.protocol}//user:password@host/database.`,
      );
    }
    if (database.includes("/")) {
      throw new UnsupportedConnectionUrlError(`The ${label} connection URL path must be a single database name.`);
    }
    return parsed;
  }

  private static readParameters(parsed: URL, label: string, allowed: readonly string[]): Map<string, string> {
    const params = new Map<string, string>();
    for (const [key, value] of parsed.searchParams) {
      if (!allowed.includes(key)) {
        throw new UnsupportedConnectionUrlError(
          `The ${label} connection URL has an unsupported parameter${ConnectionUrlParser.describeKey(parsed, key)}. ` +
            `Supported: ${allowed.join(", ")}.`,
        );
      }
      if (params.has(key)) {
        throw new UnsupportedConnectionUrlError(`The ${label} connection URL repeats the parameter "${key}".`);
      }
      params.set(key, value);
    }
    return params;
  }

  private static serverFields(
    parsed: URL,
    label: string,
    params: ReadonlyMap<string, string>,
  ): Omit<PostgreSqlConnectionTarget, "dialect" | "schema"> {
    const rawPassword = parsed.password;
    const secrets = rawPassword === "" ? [] : [rawPassword, ConnectionUrlParser.decode(rawPassword)];

    const clientUrl = new URL(parsed.href);
    clientUrl.search = "";

    const redacted = new URL(clientUrl.href);
    if (redacted.password !== "") {
      redacted.password = SecretRedactor.mask;
    }

    return {
      host: parsed.hostname,
      port: parsed.port === "" ? undefined : Number(parsed.port),
      user: parsed.username === "" ? undefined : ConnectionUrlParser.decode(parsed.username),
      password: rawPassword === "" ? undefined : ConnectionUrlParser.decode(rawPassword),
      database: ConnectionUrlParser.databaseOf(parsed),
      tls: ConnectionUrlParser.tlsModeOf(params, label),
      clientUrl: clientUrl.href,
      redactedUrl: redacted.href,
      secrets,
    };
  }

  /**
   * ` "name"` for an unsupported parameter, so the user can see which one to remove, or ""
   * when the name might be a secret: it doesn't look like an identifier, or it contains the
   * URL's password (e.g. a credential pasted into the wrong place).
   */
  private static describeKey(parsed: URL, key: string): string {
    const password = ConnectionUrlParser.decode(parsed.password);
    const looksLikeName = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key);
    // Substring matching on a very short password would hide almost every name; exact match still applies.
    const containsPassword =
      password !== "" &&
      (password.length >= 4 ? key.includes(password) || key.includes(parsed.password) : key === password);
    return looksLikeName && !containsPassword ? ` "${key}"` : "";
  }

  private static tlsModeOf(params: ReadonlyMap<string, string>, label: string): TlsMode | undefined {
    const value = params.get("sslmode");
    if (value === undefined) {
      return undefined;
    }
    const mode = TLS_MODES.find((m) => m === value);
    if (mode === undefined) {
      throw new UnsupportedConnectionUrlError(
        `The ${label} connection URL has an unsupported sslmode. Supported: ${TLS_MODES.join(", ")}.`,
      );
    }
    return mode;
  }

  private static databaseOf(parsed: URL): string {
    return ConnectionUrlParser.decode(parsed.pathname.replace(/^\//, ""));
  }

  private static decode(value: string): string {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  /** The lower-cased scheme including the colon (e.g. `"postgres:"`), or `undefined`. */
  private static schemeOf(url: string): string | undefined {
    const match = /^([a-z][a-z0-9+.-]*):/i.exec(url);
    return match?.[1] === undefined ? undefined : `${match[1].toLowerCase()}:`;
  }
}
