import type { Options } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { SqlDriverConstructor } from "../drivers/driver-loader.js";
import type { ConnectionTarget, MariaDbConnectionTarget, PostgreSqlConnectionTarget, TlsMode } from "../url/parsed-connection.js";

/** MikroORM options for a SQL driver, as accepted by `MikroORM.init`. */
export type SqlOrmOptions = Partial<Options<AbstractSqlDriver>>;

/**
 * Options set by @diademwom/db from the connection URL. Callers can't override them through
 * `ConnectOptions.orm`, because the URL is the single source of truth for where to connect.
 */
export type ConnectionOwnedOption =
  | "driver"
  | "clientUrl"
  | "dbName"
  | "host"
  | "port"
  | "user"
  | "password"
  | "schema"
  | "entities"
  | "driverOptions";

/**
 * Extra MikroORM options passed through unchanged. `driverOptions` is limited to a plain
 * object so it can be merged with the TLS and timeout settings derived here.
 */
export type PassThroughOrmOptions = Omit<SqlOrmOptions, ConnectionOwnedOption> & {
  readonly driverOptions?: Readonly<Record<string, unknown>>;
};

const DEFAULT_PORTS = { postgresql: 5432, mariadb: 3306 } as const;

/**
 * Builds MikroORM options from a parsed connection URL.
 *
 * Every connection field is set explicitly rather than relying on MikroORM parsing `clientUrl`:
 *
 * - **Env vars.** MikroORM merges `MIKRO_ORM_*` environment variables into its options and
 *   prefers them over values it derives from `clientUrl`. Without explicit fields, a stray
 *   `MIKRO_ORM_HOST` would silently redirect the connection.
 * - **IPv6.** MikroORM passes `[::1]` to the drivers with the brackets on, which fails DNS lookup.
 * - **`ensureDatabase`.** It defaults to `true`, which makes `connect()` create a missing
 *   database, so a typo in a URL becomes a new empty database. We default it to `false`;
 *   callers may opt back in.
 */
export function buildOrmOptions(
  target: ConnectionTarget,
  driver: SqlDriverConstructor,
  entities: SqlOrmOptions["entities"],
  connectTimeoutMs: number,
  passThrough: PassThroughOrmOptions | undefined,
): SqlOrmOptions {
  const { driverOptions: callerDriverOptions, ...rest } = passThrough ?? {};
  const base: SqlOrmOptions = {
    ensureDatabase: false,
    ...rest,
    driver,
    ...(entities === undefined ? {} : { entities }),
  };

  if (target.dialect === "sqlite") {
    return {
      ...base,
      dbName: target.dbName,
      ...(callerDriverOptions === undefined ? {} : { driverOptions: { ...callerDriverOptions } }),
    };
  }

  const driverOptions = {
    ...callerDriverOptions,
    ...(target.dialect === "postgresql"
      ? postgresDriverOptions(target.tls, connectTimeoutMs)
      : mariaDbDriverOptions(target.tls, connectTimeoutMs)),
  };

  return {
    ...base,
    ...serverFields(target),
    driverOptions,
  };
}

function serverFields(target: PostgreSqlConnectionTarget | MariaDbConnectionTarget): SqlOrmOptions {
  const password = target.password;
  return {
    clientUrl: target.clientUrl,
    host: unbracket(target.host),
    port: target.port ?? DEFAULT_PORTS[target.dialect],
    dbName: target.database,
    ...(target.user === undefined ? {} : { user: target.user }),
    ...(password === undefined ? {} : { password }),
    ...(target.dialect === "postgresql" && target.schema !== undefined ? { schema: target.schema } : {}),
  };
}

function unbracket(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** `pg` Pool options. `ssl: false` disables TLS; an object enables it. */
function postgresDriverOptions(tls: TlsMode | undefined, connectTimeoutMs: number): Record<string, unknown> {
  const options: Record<string, unknown> = { connectionTimeoutMillis: connectTimeoutMs };
  switch (tls) {
    case "disable":
      options["ssl"] = false;
      break;
    case "require":
      options["ssl"] = { rejectUnauthorized: false };
      break;
    case "verify-full":
      options["ssl"] = { rejectUnauthorized: true };
      break;
    case undefined:
      break;
  }
  return options;
}

/** `mysql2` pool options. No `ssl` key means plain TCP, which is mysql2's default. */
function mariaDbDriverOptions(tls: TlsMode | undefined, connectTimeoutMs: number): Record<string, unknown> {
  const options: Record<string, unknown> = { connectTimeout: connectTimeoutMs };
  switch (tls) {
    case "require":
      options["ssl"] = { rejectUnauthorized: false };
      break;
    case "verify-full":
      options["ssl"] = { rejectUnauthorized: true };
      break;
    case "disable":
    case undefined:
      break;
  }
  return options;
}
