import { describe, expect, it } from "vitest";
import { ConnectionFailureClassifier } from "../../src/connection/connection-failure.js";

const classifier = new ConnectionFailureClassifier();

function driverError(message: string, code?: string): Error {
  return code === undefined ? new Error(message) : Object.assign(new Error(message), { code });
}

describe("ConnectionFailureClassifier", () => {
  // Shapes recorded from pg, mysql2 and better-sqlite3 against Postgres 15 / MariaDB 10.11.
  it.each([
    ["pg wrong password", driverError('password authentication failed for user "diadem"', "28P01"), "authentication", false],
    ["mysql2 wrong password", driverError("Access denied for user 'diadem'@'x'", "ER_ACCESS_DENIED_ERROR"), "authentication", false],
    ["pg unknown database", driverError('database "nope" does not exist', "3D000"), "databaseNotFound", false],
    ["mysql2 unknown database", driverError("Unknown database 'nope'", "ER_BAD_DB_ERROR"), "databaseNotFound", false],
    ["mysql2 database access denied", driverError("Access denied ... to database 'x'", "ER_DBACCESS_DENIED_ERROR"), "databaseNotFound", false],
    ["pg no TLS on server", driverError("The server does not support SSL connections"), "tls", false],
    ["mysql2 no TLS on server", driverError("Server does not support secure connection", "HANDSHAKE_NO_SSL_SUPPORT"), "tls", false],
    ["self-signed certificate", driverError("self-signed certificate", "DEPTH_ZERO_SELF_SIGNED_CERT"), "tls", false],
    ["sqlite missing directory", new TypeError("Cannot open database because the directory does not exist"), "sqliteFile", false],
    ["sqlite not a database", driverError("file is not a database", "SQLITE_NOTADB"), "sqliteFile", false],
    ["refused", driverError("connect ECONNREFUSED 127.0.0.1:1", "ECONNREFUSED"), "unreachable", true],
    ["dns", driverError("getaddrinfo ENOTFOUND db", "ENOTFOUND"), "unreachable", true],
    ["pg starting up", driverError("the database system is starting up", "57P03"), "unreachable", true],
    ["pg dropped socket", driverError("Connection terminated unexpectedly"), "unreachable", true],
    ["mysql2 dropped socket", driverError("Connection lost: The server closed the connection.", "PROTOCOL_CONNECTION_LOST"), "unreachable", true],
    ["mysql2 connect timeout", driverError("connect ETIMEDOUT", "ETIMEDOUT"), "timeout", true],
    ["pg-pool connect timeout", driverError("Connection terminated due to connection timeout"), "timeout", true],
    ["native binding", driverError("Could not locate the bindings file."), "driver", false],
    ["anything else", driverError("something odd", "XX000"), "unknown", false],
  ] as const)("%s → %s (retryable: %s)", (_label, error, kind, retryable) => {
    expect(classifier.classify(error)).toEqual({ kind, retryable });
  });

  it("looks through causes", () => {
    const wrapped = new Error("connect failed", { cause: driverError("auth", "28P01") });
    expect(classifier.classify(wrapped).kind).toBe("authentication");
  });

  it("looks inside AggregateErrors", () => {
    const aggregate = new AggregateError([driverError("x", "ECONNREFUSED"), driverError("y", "ECONNREFUSED")], "");
    expect(classifier.classify(aggregate)).toEqual({ kind: "unreachable", retryable: true });
  });

  it("prefers a non-retryable classification anywhere in the chain over a retryable one", () => {
    // e.g. a dropped socket whose cause is a rejected password must not be retried.
    const error = new Error("Connection terminated unexpectedly", { cause: driverError("auth", "28P01") });
    expect(classifier.classify(error)).toEqual({ kind: "authentication", retryable: false });
  });

  it("classifies non-errors as unknown", () => {
    expect(classifier.classify("boom")).toEqual({ kind: "unknown", retryable: false });
    expect(classifier.classify(undefined)).toEqual({ kind: "unknown", retryable: false });
  });

  it("describes every kind", () => {
    for (const kind of [
      "unreachable",
      "timeout",
      "authentication",
      "databaseNotFound",
      "tls",
      "sqliteFile",
      "driver",
      "configuration",
      "unknown",
    ] as const) {
      expect(ConnectionFailureClassifier.describe(kind)).not.toBe("");
    }
  });
});
