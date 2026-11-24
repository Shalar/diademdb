import { SanitizedError } from "../errors.js";

/**
 * Removes secrets (passwords) from text and errors before they leave this package.
 *
 * Two layers:
 * 1. Every known secret is replaced wherever it appears, in its raw, percent-encoded and
 *    percent-decoded forms.
 * 2. The password part of anything shaped like `scheme://user:password@` is masked even when
 *    the password is not known, so connection strings echoed by drivers are always safe.
 */
export class SecretRedactor {
  public static readonly mask = "***";

  private static readonly maxCauseDepth = 5;

  private static readonly urlPasswordPattern = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]*@/gi;

  private readonly secrets: readonly string[];

  public constructor(secrets: Iterable<string> = []) {
    const variants = new Set<string>();
    for (const secret of secrets) {
      for (const variant of SecretRedactor.variantsOf(secret)) {
        variants.add(variant);
      }
    }
    // Longest first, so a secret that contains another is replaced whole.
    this.secrets = [...variants].sort((a, b) => b.length - a.length);
  }

  /** A new redactor that also removes `secrets`. */
  public with(secrets: Iterable<string>): SecretRedactor {
    return new SecretRedactor([...this.secrets, ...secrets]);
  }

  public redact(text: string): string {
    let result = text.replace(SecretRedactor.urlPasswordPattern, `$1${SecretRedactor.mask}@`);
    for (const secret of this.secrets) {
      result = result.split(secret).join(SecretRedactor.mask);
    }
    return result;
  }

  /**
   * A {@link SanitizedError} copy of `error` with every message, stack and nested cause
   * redacted. Non-`Error` values are converted to a message. `AggregateError`s (which `pg`
   * raises when every resolved address fails) are flattened into the message.
   */
  public sanitize(error: unknown): SanitizedError {
    return this.sanitizeAt(error, 0);
  }

  private sanitizeAt(error: unknown, depth: number): SanitizedError {
    if (!(error instanceof Error)) {
      return new SanitizedError("NonError", this.redact(SecretRedactor.describeNonError(error)), undefined, undefined, undefined);
    }

    let message = error.message;
    if (error instanceof AggregateError && error.errors.length > 0) {
      const inner = error.errors.map((e: unknown) => (e instanceof Error ? e.message : SecretRedactor.describeNonError(e)));
      message = [message, ...inner].filter((part) => part !== "").join("; ");
    }

    const cause = error.cause !== undefined && depth < SecretRedactor.maxCauseDepth
      ? this.sanitizeAt(error.cause, depth + 1)
      : undefined;

    return new SanitizedError(
      error.name,
      this.redact(message),
      SecretRedactor.codeOf(error),
      error.stack === undefined ? undefined : this.redact(error.stack),
      cause,
    );
  }

  private static variantsOf(secret: string): string[] {
    if (secret === "" || secret === SecretRedactor.mask) {
      return [];
    }
    const variants = [secret, encodeURIComponent(secret)];
    try {
      variants.push(decodeURIComponent(secret));
    } catch {
      // Not valid percent-encoding: the raw form is enough.
    }
    return variants.filter((v) => v !== "");
  }

  private static codeOf(error: Error): string | undefined {
    const code: unknown = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
    return typeof code === "number" ? String(code) : undefined;
  }

  private static describeNonError(value: unknown): string {
    if (typeof value === "string") {
      return value;
    }
    try {
      // The lib typing says `string`, but JSON.stringify returns undefined for undefined and functions.
      const json = JSON.stringify(value) as string | undefined;
      return json ?? String(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
}
