import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { isQuietHours, loadConfig, ROOT_DIR } from "./config.mjs";

const cfg = loadConfig();
const STATE_DIR = join(ROOT_DIR, "state");
const OPTOUT_DIR = join(STATE_DIR, "optout");
const LAST_SWARM_FILE = join(STATE_DIR, "last-swarm.txt");

const MAX_AGE_MS = 15 * 60 * 1000;
const OPTOUT_TTL_MS = 2 * 60 * 60 * 1000;

const platformIdx = process.argv.indexOf("--platform");
const platform = platformIdx >= 0 ? process.argv[platformIdx + 1] : "antigravity";

function inQuietHours() {
  const now = new Date();
  const utc8 = new Date(now.getTime() + 8 * 3600 * 1000);
  const hm = utc8.getUTCHours() * 100 + utc8.getUTCMinutes();
  return hm >= 30 && hm < 600;
}

function isOptOutText(text) {
  return /(^|\s)\/local-aide(\b|[\s,.;:!?]|$)/i.test(String(text || ""));
}

function checkOptout(payload) {
  const text = String(payload.lastUserInput || payload.prompt || "");
  const raw = String(payload.conversationId || payload.conversation_id || payload.session_id || "antigravity");
  const flagPath = join(OPTOUT_DIR, raw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".flag");
  if (isOptOutText(text)) {
    try {
      mkdirSync(OPTOUT_DIR, { recursive: true });
      writeFileSync(flagPath, new Date().toISOString(), "utf8");
    } catch {}
    return true;
  }
  if (existsSync(flagPath)) {
    try {
      if (Date.now() - statSync(flagPath).mtimeMs <= OPTOUT_TTL_MS) return true;
    } catch {}
  }
  return false;
}

function checkPort(host, port, timeoutMs = 250) {
  return new Promise((resolvePromise) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        sock.destroy();
        resolvePromise(ok);
      }
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.connect(port, host);
  });
}

function allow() {
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "allow" }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  }
  process.exit(0);
}

function deny(reason) {
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "deny", agent_message: reason, user_message: reason }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
  }
  process.exit(0);
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", async () => {
  try {
    const payload = JSON.parse(raw || "{}");
    if (platform !== "cursor") {
      const args = payload.toolCall?.args || payload.tool_input || payload.input || {};
      const action = String(args.action || "").toLowerCase();
      if (action !== "add") return allow();
    }
    if (checkOptout(payload) || isQuietHours(cfg)) return allow();

    const convRaw = String(payload.conversationId || payload.conversation_id || payload.session_id || "");
    if (convRaw) {
      const convSwarm = join(STATE_DIR, "sessions", convRaw.replace(/[^a-zA-Z0-9_-]/g, "_") + ".swarm");
      if (existsSync(convSwarm) && Date.now() - statSync(convSwarm).mtimeMs <= MAX_AGE_MS) {
        return allow();
      }
    } else if (existsSync(LAST_SWARM_FILE)) {
      if (Date.now() - statSync(LAST_SWARM_FILE).mtimeMs <= MAX_AGE_MS) return allow();
    }

    let up = false;
    for (const h of cfg.ollamaHosts) {
      if (await checkPort(h, Number(cfg.ollamaPort || 11434))) { up = true; break; }
    }
    if (!up) return allow();

    return deny(
      "Blocked cloud swarm worker: Call local_swarm(tasks=[...]) FIRST to run up to 3 local Ollama workers (0 cloud worker tokens) before spawning cloud workers."
    );
  } catch {
    return allow();
  }
});
