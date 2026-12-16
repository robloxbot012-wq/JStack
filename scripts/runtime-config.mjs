import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(__dirname, "..");
export const STATE_DIR = join(ROOT_DIR, "state");
export const CONFIG_PATH = join(ROOT_DIR, "config.json");

export const DEFAULT_MODEL = "qwen4-35b-a3b:iq4xs";
export const DEFAULT_OLLAMA_PORT = 11434;
export const DEFAULT_MONITOR_PORT = 11435;
export const DEFAULT_LAN_HOSTS = ["127.0.0.1", "192.168.137.1", "192.168.1.29", "100.68.207.44"];

export function getMachineName() {
  return process.env.COMPUTERNAME || os.hostname() || "local";
}

export function loadUserConfig() {
  try {
    if (existsSync(CONFIG_PATH)) {
      return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) || {};
    }
  } catch {}
  return {};
}

export function getModelName() {
  const cfg = loadUserConfig();
  return String(process.env.LOCAL_AIDE_MODEL || cfg.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
}

export function getLanHosts() {
  const cfg = loadUserConfig();
  const hosts = [];
  if (Array.isArray(cfg.hosts)) {
    for (const h of cfg.hosts) {
      const s = String(h || "").trim();
      if (s && !hosts.includes(s)) hosts.push(s);
    }
  }
  for (const h of DEFAULT_LAN_HOSTS) {
    if (!hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

export function getRemoteConfig() {
  const cfg = loadUserConfig();
  const rawUrl = String(process.env.LOCAL_AIDE_URL || cfg.remoteUrl || "").trim().replace(/\/+$/, "");
  const token = String(process.env.LOCAL_AIDE_TOKEN || cfg.remoteToken || "").trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
  return { url: rawUrl, token };
}

export function checkTcpPort(host, port, timeoutMs = 250) {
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
    try {
      sock.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

export function httpRequestJson(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 1500 } = {}) {
  return new Promise((resolvePromise) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, status: 0, text: "invalid url", json: null });
    }
    const mod = parsed.protocol === "https:" ? https : http;
    const reqHeaders = { ...headers };
    let bodyBuf = null;
    if (body !== null && body !== undefined) {
      bodyBuf = Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json; charset=utf-8";
      reqHeaders["Content-Length"] = bodyBuf.length;
    }

    let done = false;
    const finish = (res) => {
      if (!done) {
        done = true;
        resolvePromise(res);
      }
    };

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        timeout: timeoutMs,
        headers: reqHeaders,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
          if (data.length > 2 * 1024 * 1024) {
            req.destroy();
            finish({ ok: false, status: res.statusCode || 0, text: "response too large", json: null });
          }
        });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          const status = res.statusCode || 0;
          finish({ ok: status >= 200 && status < 300, status, text: data, json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, status: 0, text: "timeout", json: null });
    });
    req.on("error", (err) => finish({ ok: false, status: 0, text: err?.message || "error", json: null }));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export async function resolveOllamaEndpoint() {
  const cfg = loadUserConfig();
  const ollamaPort = Number(cfg.ollamaPort || DEFAULT_OLLAMA_PORT);
  const monitorPort = Number(cfg.monitorPort || DEFAULT_MONITOR_PORT);

  // 1. Fast local / LAN probe (prefer direct gigabit LAN when at home)
  if (process.env.LOCAL_AIDE_FORCE_REMOTE !== "1") {
    for (const host of getLanHosts()) {
      const ok = await checkTcpPort(host, ollamaPort, host === "127.0.0.1" ? 150 : 280);
      if (ok) {
        return {
          mode: host === "127.0.0.1" ? "local" : "lan",
          host,
          ollamaBaseUrl: `http://${host}:${ollamaPort}`,
          monitorBaseUrl: `http://${host}:${monitorPort}`,
          headers: {},
        };
      }
    }
  }

  // 2. Remote HTTPS fallback (Cursor Cloud Mode or off-LAN PCs — zero Tailscale/VPN)
  const remote = getRemoteConfig();
  if (remote) {
    const headers = remote.token ? { Authorization: `Bearer ${remote.token}` } : {};
    const probe = await httpRequestJson(`${remote.url}/api/tags`, { headers, timeoutMs: 1200 });
    if (probe.ok) {
      return {
        mode: "remote",
        host: new URL(remote.url).hostname,
        ollamaBaseUrl: remote.url,
        monitorBaseUrl: remote.url,
        headers,
      };
    }
  }

  return null;
}

export async function resolveMonitorEndpoint() {
  const cfg = loadUserConfig();
  const monitorPort = Number(cfg.monitorPort || DEFAULT_MONITOR_PORT);

  if (process.env.LOCAL_AIDE_FORCE_REMOTE !== "1") {
    for (const host of getLanHosts()) {
      const res = await httpRequestJson(`http://${host}:${monitorPort}/stats`, {
        timeoutMs: host === "127.0.0.1" ? 150 : 350,
      });
      if (res.ok && res.json && typeof res.json === "object") {
        return { baseUrl: `http://${host}:${monitorPort}`, headers: {}, snapshot: res.json };
      }
    }
  }

  const remote = getRemoteConfig();
  if (remote) {
    const headers = remote.token ? { Authorization: `Bearer ${remote.token}` } : {};
    const res = await httpRequestJson(`${remote.url}/stats`, { headers, timeoutMs: 1200 });
    if (res.ok && res.json && typeof res.json === "object") {
      return { baseUrl: remote.url, headers, snapshot: res.json };
    }
  }

  return null;
}

export async function isOllamaReachable() {
  return Boolean(await resolveOllamaEndpoint());
}
