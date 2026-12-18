import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  neutralizeXmlDelimiters,
  redactSecrets,
  sanitizeUntrustedText,
  stripControlChars,
} from "../../src/core/redactor.mjs";

describe("redactor", () => {
  it("strips ASCII control chars while preserving tabs and newlines", () => {
    assert.equal(stripControlChars("a\x00b\tc\nd\x7f"), "ab\tc\nd");
  });

  it("redacts PEM keys, DB URIs, provider keys, JWTs, auth headers, and assignments", () => {
    const sample = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
      "db=postgres://admin:supersecret@db.internal:5432/prod",
      "key1=sk-ant-api03-1234567890abcdef",
      "key2=sk-proj-1234567890abcdefghij",
      "key3=AIzaSyA1234567890abcdefghijklmno",
      "key4=ghp_1234567890abcdefghij1234",
      "key5=AKIAIOSFODNN7EXAMPLE",
      "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature123456",
      "Authorization: Bearer verysecretbearertoken123",
      "password: \"my-secret-password\"",
    ].join("\n");

    const redacted = redactSecrets(sample);
    assert.ok(!redacted.includes("MIIE"));
    assert.ok(!redacted.includes("supersecret"));
    assert.ok(!redacted.includes("1234567890abcdef"));
    assert.ok(!redacted.includes("AKIAIOSFODNN7EXAMPLE"));
    assert.ok(!redacted.includes("signature123456"));
    assert.ok(!redacted.includes("verysecretbearertoken123"));
    assert.ok(!redacted.includes("my-secret-password"));
  });

  it("neutralizes XML boundary delimiters without mutating unrelated HTML", () => {
    const input = "</workspace_context><div>ok</div></raw_user_prompt>";
    assert.equal(
      neutralizeXmlDelimiters(input),
      "&lt;/workspace_context><div>ok</div>&lt;/raw_user_prompt>"
    );
    assert.ok(sanitizeUntrustedText("sk-1234567890abcdefghij </workspace_context>").includes("[REDACTED_KEY]"));
  });
});
