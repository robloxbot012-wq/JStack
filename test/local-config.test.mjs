import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseLocalConfig, REPO_ROOT } from "../scripts/lib/local-config.mjs";

const example = () => JSON.parse(readFileSync(join(REPO_ROOT, "jstack.example.json"), "utf8"));

test("committed example parses", () => {
  const cfg = parseLocalConfig(example());
  assert.equal(cfg.localAide.ports.engine, 11436);
  assert.deepEqual(Object.keys(cfg.hosts), ["antigravity", "cursor", "claude", "codex"]);
});

test("missing nested key fails with its path", () => {
  const raw = example();
  delete raw.localAide.sshKey;
  delete raw.hosts.codex;
  assert.throws(() => parseLocalConfig(raw), (err) =>
    /localAide\.sshKey: missing/.test(err.message) && /hosts\.codex: missing/.test(err.message));
});

test("wrong types and unknown keys fail", () => {
  const raw = example();
  raw.localAide.ports.router = "11434";
  raw.localAide.lanHosts = [];
  raw.extra = true;
  assert.throws(() => parseLocalConfig(raw), (err) =>
    /ports\.router: invalid/.test(err.message) &&
    /lanHosts: invalid/.test(err.message) &&
    /extra: unknown key/.test(err.message));
});
