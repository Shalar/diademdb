import { MikroORM } from "@mikro-orm/core";
import type { AbstractSqlDriver } from "@mikro-orm/sql";
import type { SqlDriverConstructor } from "../drivers/driver-loader.js";
import type { SanitizedError } from "../errors.js";
import type { SecretRedactor } from "../security/secret-redactor.js";
import type { ConnectionTarget } from "../url/parsed-connection.js";
import { ConnectionFailureClassifier, type ConnectionFailureClassification } from "./connection-failure.js";
import { buildOrmOptions, type PassThroughOrmOptions, type SqlOrmOptions } from "./mikro-orm-settings.js";

export type ConnectionAttempt =
  | { readonly ok: true; readonly orm: MikroORM<AbstractSqlDriver> }
  | {
      readonly ok: false;
      readonly failure: ConnectionFailureClassification;
      /** The failure with secrets removed. */
      readonly error: SanitizedError;
    };

export interface ConnectionAttemptSettings {
  readonly target: ConnectionTarget;
  readonly driver: SqlDriverConstructor;
  readonly entities: SqlOrmOptions["entities"];
  readonly connectTimeoutMs: number;
  readonly passThrough: PassThroughOrmOptions | undefined;
  readonly redactor: SecretRedactor;
}

const classifier = new ConnectionFailureClassifier();

/**
 * One connection attempt. Initialises MikroORM, connects and confirms the database answers
 * `select 1`. On failure, closes the ORM it created and returns the classified, sanitized
 * error. It never throws for connection problems.
 */
export async function openConnection(settings: ConnectionAttemptSettings): Promise<ConnectionAttempt> {
  const { target, driver, entities, connectTimeoutMs, passThrough, redactor } = settings;

  let orm: MikroORM<AbstractSqlDriver>;
  try {
    orm = await MikroORM.init<AbstractSqlDriver>(buildOrmOptions(target, driver, entities, connectTimeoutMs, passThrough));
  } catch (error: unknown) {
    // Init does not connect in v7, so this is a configuration or entity discovery problem.
    return { ok: false, failure: { kind: "configuration", retryable: false }, error: redactor.sanitize(error) };
  }

  let failure: unknown;
  try {
    await orm.connect();
    // With ensureDatabase off the pool is lazy, so connect() succeeds even when the server
    // is down. The real failure surfaces here.
    const check = await orm.checkConnection();
    if (check.ok) {
      return { ok: true, orm };
    }
    failure = check.error ?? new Error(check.reason);
  } catch (error: unknown) {
    failure = error;
  }

  await orm.close(true).catch(() => undefined);
  return { ok: false, failure: classifier.classify(failure), error: redactor.sanitize(failure) };
}
