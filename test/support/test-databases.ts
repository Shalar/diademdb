import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Connection strings for the integration suite. Each can be overridden by an environment
 * variable; the defaults match docker-compose.test.yml, so `npm run db:up` is all a
 * developer needs.
 */
function fromEnv(name: string, fallback: string): string {
  const value = process.env[name];
  return value !== undefined && value !== "" ? value : fallback;
}

export const postgresUrl: string = fromEnv(
  "DIADEM_TEST_PG_URL",
  "postgresql://diadem:diadem_test_pw@127.0.0.1:55432/diadem",
);

export const postgresReadonlyUrl: string = fromEnv(
  "DIADEM_TEST_PG_READONLY_URL",
  "postgresql://diadem_readonly:readonly_test_pw@127.0.0.1:55432/diadem",
);

export const mariadbUrl: string = fromEnv(
  "DIADEM_TEST_MARIADB_URL",
  "mariadb://diadem:diadem_test_pw@127.0.0.1:53306/diadem",
);

export const mariadbReadonlyUrl: string = fromEnv(
  "DIADEM_TEST_MARIADB_READONLY_URL",
  "mariadb://diadem_readonly:readonly_test_pw@127.0.0.1:53306/diadem",
);

/** MariaDB root, for tests that must create users (the `diadem` user cannot). */
export const mariadbRootUrl: string = fromEnv(
  "DIADEM_TEST_MARIADB_ROOT_URL",
  "mariadb://root:root_test_pw@127.0.0.1:53306/diadem",
);

/** Passwords used by the fixtures above, for redaction sweep tests. */
export const knownPasswords: readonly string[] = ["diadem_test_pw", "readonly_test_pw", "root_test_pw"];

/** A fresh, empty temporary directory for a SQLite database file. */
export function createSqliteDirectory(): string {
  return mkdtempSync(join(tmpdir(), "diadem-db-test-"));
}
