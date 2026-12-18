import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hookEntriesFor, loadHosts } from "../scripts/lib/hosts.mjs";
import { REPO_ROOT } from "../scripts/lib/local-config.mjs";
import { renderParity } from "../scripts/lib/parity.mjs";

const doc = loadHosts();

test("committed PARITY.md matches hosts.json", () => {
  const committed = readFileSync(join(REPO_ROOT, "PARITY.md"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(committed, renderParity(doc));
});

test("matchers are derived per host from tool classes", () => {
  const byId = (host) => Object.fromEntries(hookEntriesFor(doc, host).map((e) => [e.id, e]));
  assert.equal(byId("antigravity")["local-aide-read-guard"].matcher, "^(read_file|view_file)$");
  assert.equal(byId("cursor")["local-aide-read-guard"].matcher, "^(Read)$");
  assert.equal(byId("claude")["local-aide-swarm-guard"].matcher, "^(Task|Agent)$");
  assert.equal(byId("codex")["local-aide-command-guard"].matcher, "^(Bash)$");
  assert.equal(byId("codex")["local-aide-read-guard"], undefined);
});

test("args substitute host and native event", () => {
  const e = hookEntriesFor(doc, "claude").find((x) => x.id === "graphify-turn-start");
  assert.deepEqual(e.args, ["--host", "claude", "--event", "UserPromptSubmit", "--auto-graphify-hook"]);
  assert.deepEqual(e.runtimeFlags, ["-S"]);
});

test("every hook script exists in the repo", () => {
  for (const b of doc.hooks) readFileSync(join(REPO_ROOT, b.script));
});

test("each host has a parseable fixture for every shared event", () => {
  const events = ["session_start", "turn_start", "pre_tool-read", "pre_tool-shell", "pre_tool-edit", "pre_tool-mcp", "post_tool"];
  for (const host of doc.hosts.map((h) => h.id)) {
    const dir = join(REPO_ROOT, "test/fixtures/hooks", host);
    assert.deepEqual(readdirSync(dir).map((f) => f.replace(/\.json$/, "")).sort(), [...events].sort());
    for (const ev of events) JSON.parse(readFileSync(join(dir, `${ev}.json`), "utf8"));
  }
});
