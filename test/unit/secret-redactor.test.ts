import { describe, expect, it } from "vitest";
import { SanitizedError } from "../../src/index.js";
import { SecretRedactor } from "../../src/security/secret-redactor.js";

describe("SecretRedactor.redact", () => {
  it("replaces every occurrence of a known secret", () => {
    const redactor = new SecretRedactor(["hunter2"]);
    expect(redactor.redact("pw=hunter2; again hunter2")).toBe("pw=***; again ***");
  });

  it("replaces percent-encoded and decoded forms of a secret", () => {
    const redactor = new SecretRedactor(["p%40ss w"]);
    expect(redactor.redact("raw p%40ss w, decoded p@ss w, encoded p%2540ss%20w")).toBe("raw ***, decoded ***, encoded ***");
  });

  it("replaces longer secrets before shorter ones they contain", () => {
    const redactor = new SecretRedactor(["abc", "abcdef"]);
    expect(redactor.redact("x abcdef y abc")).toBe("x *** y ***");
  });

  it("masks the password of any URL with credentials, even when the password is unknown", () => {
    const redactor = new SecretRedactor();
    expect(redactor.redact("failed: postgres://admin:topsecret@db:5432/app and mysql://root:r00t@h/x")).toBe(
      "failed: postgres://admin:***@db:5432/app and mysql://root:***@h/x",
    );
  });

  it("leaves URLs without passwords and ordinary text alone", () => {
    const redactor = new SecretRedactor(["hunter2"]);
    expect(redactor.redact("postgres://admin@db/app at 12:30")).toBe("postgres://admin@db/app at 12:30");
  });

  it("ignores empty secrets instead of masking every gap between characters", () => {
    expect(new SecretRedactor(["", "x"]).redact("abc")).toBe("abc");
  });

  it("can be extended with more secrets", () => {
    const redactor = new SecretRedactor(["one"]).with(["two"]);
    expect(redactor.redact("one two")).toBe("*** ***");
  });
});

describe("SecretRedactor.sanitize", () => {
  const redactor = new SecretRedactor(["hunter2"]);

  it("copies name, message, code and stack with secrets removed", () => {
    const original = Object.assign(new Error("auth failed for hunter2"), { code: "28P01" });
    original.name = "ConnectionException";

    const sanitized = redactor.sanitize(original);

    expect(sanitized).toBeInstanceOf(SanitizedError);
    expect(sanitized.originalName).toBe("ConnectionException");
    expect(sanitized.message).toBe("auth failed for ***");
    expect(sanitized.code).toBe("28P01");
    expect(sanitized.stack).toBeDefined();
    expect(sanitized.stack).not.toContain("hunter2");
  });

  it("converts numeric error codes to strings", () => {
    const original = Object.assign(new Error("denied"), { code: 1045 });
    expect(redactor.sanitize(original).code).toBe("1045");
  });

  it("drops every other property of the original error, such as a driver config object", () => {
    const original = Object.assign(new Error("boom"), { config: { password: "hunter2" }, client: {} });
    const sanitized = redactor.sanitize(original);
    expect(Object.keys(sanitized)).not.toContain("config");
    expect(JSON.stringify(sanitized)).not.toContain("hunter2");
  });

  it("sanitizes the cause chain", () => {
    const root = new Error("socket closed after sending hunter2");
    const middle = new Error("driver failed", { cause: root });
    const top = new Error("connect failed", { cause: middle });

    const sanitized = redactor.sanitize(top);
    const sanitizedMiddle = sanitized.cause;
    expect(sanitizedMiddle).toBeInstanceOf(SanitizedError);
    const sanitizedRoot = (sanitizedMiddle as SanitizedError).cause;
    expect(sanitizedRoot).toBeInstanceOf(SanitizedError);
    expect((sanitizedRoot as SanitizedError).message).toBe("socket closed after sending ***");
  });

  it("stops following causes after a fixed depth (cycles cannot hang it)", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    (a as { cause?: unknown }).cause = b;

    let depth = 0;
    let current: unknown = redactor.sanitize(a);
    while (current instanceof SanitizedError) {
      depth += 1;
      current = current.cause;
    }
    expect(depth).toBe(6);
  });

  it("flattens AggregateError messages (pg raises these when every address fails)", () => {
    const aggregate = new AggregateError(
      [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")],
      "",
    );
    expect(redactor.sanitize(aggregate).message).toBe("connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432");
  });

  it("describes non-Error throwables and redacts them", () => {
    expect(redactor.sanitize("bad hunter2").message).toBe("bad ***");
    expect(redactor.sanitize({ password: "hunter2" }).message).toBe('{"password":"***"}');
    expect(redactor.sanitize(undefined).originalName).toBe("NonError");
  });
});
