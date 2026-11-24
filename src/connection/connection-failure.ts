import { DriverLoader } from "../drivers/driver-loader.js";

/**
 * Why a connection attempt failed. Also used by verification (Phase 4) to decide which
 * check failed.
 *
 * - `unreachable`: no server answered, or it dropped the connection (refused, DNS, reset, still starting up).
 * - `timeout`: the server did not complete the connection within the connect timeout.
 * - `authentication`: the server rejected the user name or password.
 * - `databaseNotFound`: the database does not exist, or the user may not access it.
 * - `tls`: TLS was required but the server does not offer it, or its certificate failed verification.
 * - `sqliteFile`: the SQLite file or its directory cannot be opened.
 * - `driver`: the driver's native module failed to load.
 * - `configuration`: MikroORM rejected the configuration (for example invalid entities).
 * - `unknown`: anything else.
 */
export type ConnectionFailureKind =
  | "unreachable"
  | "timeout"
  | "authentication"
  | "databaseNotFound"
  | "tls"
  | "sqliteFile"
  | "driver"
  | "configuration"
  | "unknown";

export interface ConnectionFailureClassification {
  readonly kind: ConnectionFailureKind;
  /** Whether trying again later could succeed, i.e. the server may simply not be up yet. */
  readonly retryable: boolean;
}

interface Rule {
  readonly kind: ConnectionFailureKind;
  readonly retryable: boolean;
  readonly codes?: readonly string[];
  readonly message?: RegExp;
}

/**
 * Ordered: the first rule that matches any error in the chain wins. Codes come from `pg`
 * (SQLSTATE), `mysql2` (symbolic codes), Node's `net`/`tls`/`dns`, and `better-sqlite3`.
 * Shapes were recorded against Postgres 15 and MariaDB 10.11 (see docs/DECISIONS.md).
 */
const RULES: readonly Rule[] = [
  {
    kind: "authentication",
    retryable: false,
    // pg: invalid_password, invalid_authorization_specification. mysql2: access denied.
    codes: ["28P01", "28000", "ER_ACCESS_DENIED_ERROR", "ER_NOT_SUPPORTED_AUTH_MODE"],
  },
  {
    kind: "databaseNotFound",
    retryable: false,
    // pg: invalid_catalog_name. mysql2: unknown database / access denied to database.
    codes: ["3D000", "ER_BAD_DB_ERROR", "ER_DBACCESS_DENIED_ERROR"],
  },
  {
    kind: "tls",
    retryable: false,
    codes: [
      "HANDSHAKE_NO_SSL_SUPPORT",
      "HANDSHAKE_SSL_ERROR",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
      "CERT_HAS_EXPIRED",
      "CERT_NOT_YET_VALID",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "ERR_SSL_WRONG_VERSION_NUMBER",
    ],
    // pg raises this without a code when sslmode requires TLS and the server has none.
    message: /does not support SSL|SSL is not enabled on the server|self[- ]signed certificate/i,
  },
  {
    kind: "sqliteFile",
    retryable: false,
    codes: ["SQLITE_CANTOPEN", "SQLITE_NOTADB", "SQLITE_PERM", "SQLITE_READONLY"],
    message: /Cannot open database because the directory does not exist|unable to open database file/i,
  },
  {
    kind: "timeout",
    retryable: true,
    codes: ["ETIMEDOUT"],
    // pg-pool's connectionTimeoutMillis errors.
    message: /connection timeout|timeout exceeded when trying to connect/i,
  },
  {
    kind: "unreachable",
    retryable: true,
    codes: [
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "EHOSTDOWN",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EPIPE",
      "EADDRNOTAVAIL",
      "PROTOCOL_CONNECTION_LOST",
      // pg: cannot_connect_now ("the database system is starting up"), too_many_connections.
      "57P03",
      "53300",
      // mysql2: too many connections; server shutting down.
      "ER_CON_COUNT_ERROR",
      "ER_SERVER_SHUTDOWN",
      "SQLITE_BUSY",
    ],
    // pg raises these without a code when the server closes the socket mid-handshake.
    message: /Connection terminated unexpectedly|Connection lost|server closed the connection/i,
  },
];

const MAX_DEPTH = 5;

/** Maps driver errors to a {@link ConnectionFailureKind} by inspecting codes and messages. */
export class ConnectionFailureClassifier {
  public classify(error: unknown): ConnectionFailureClassification {
    if (DriverLoader.isNativeBindingFailure(error)) {
      return { kind: "driver", retryable: false };
    }
    const chain = ConnectionFailureClassifier.flatten(error);
    for (const rule of RULES) {
      if (chain.some((e) => ConnectionFailureClassifier.matches(rule, e))) {
        return { kind: rule.kind, retryable: rule.retryable };
      }
    }
    return { kind: "unknown", retryable: false };
  }

  /** A short, human-readable phrase for a failure kind, used in error messages. */
  public static describe(kind: ConnectionFailureKind): string {
    switch (kind) {
      case "unreachable":
        return "the server could not be reached";
      case "timeout":
        return "the connection timed out";
      case "authentication":
        return "the user name or password was rejected";
      case "databaseNotFound":
        return "the database does not exist or the user may not access it";
      case "tls":
        return "the TLS requirement could not be met";
      case "sqliteFile":
        return "the SQLite database file could not be opened";
      case "driver":
        return "the database driver failed to load";
      case "configuration":
        return "MikroORM rejected the configuration";
      case "unknown":
        return "an unexpected error occurred";
    }
  }

  private static matches(rule: Rule, error: Error): boolean {
    const code = ConnectionFailureClassifier.codeOf(error);
    if (code !== undefined && rule.codes?.includes(code) === true) {
      return true;
    }
    return rule.message?.test(error.message) === true;
  }

  /** The error, its causes and any AggregateError members, as a flat list. */
  private static flatten(error: unknown): Error[] {
    const result: Error[] = [];
    const visit = (value: unknown, depth: number): void => {
      if (!(value instanceof Error) || depth > MAX_DEPTH || result.includes(value)) {
        return;
      }
      result.push(value);
      if (value instanceof AggregateError) {
        for (const inner of value.errors) {
          visit(inner, depth + 1);
        }
      }
      visit(value.cause, depth + 1);
    };
    visit(error, 0);
    return result;
  }

  private static codeOf(error: Error): string | undefined {
    const code: unknown = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
}
