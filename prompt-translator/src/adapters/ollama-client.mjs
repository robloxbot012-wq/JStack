import http from "node:http";
import https from "node:https";
import net from "node:net";
import {
  DEFAULT_MIN_ATTEMPT_BUDGET_MS,
  DEFAULT_OLLAMA_CONNECT_MS,
  DEFAULT_OLLAMA_STALL_MS,
  DEFAULT_OLLAMA_TIMEOUT_MS,
} from "../core/types.mjs";
import { classifyTransportFailure } from "../core/circuit-breaker.mjs";
import { httpJson } from "./lockout.mjs";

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

/**
 * Discover ordered Ollama endpoint candidates:
 * 1. Explicit directOllamaUrl override (if configured via PROMPT_TRANSLATOR_OLLAMA_URL)
 * 2. 127.0.0.1:11434 (150ms TCP)
 * 3. Remaining LAN hosts in parallel (280ms TCP, preserving configured order)
 * 4. Remote HTTPS gateway (appended as lazy candidate unless no local/LAN host is reachable)
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 * @param {{ excludeHosts?: string[], probeRemote?: boolean }} [opts]
 */
export async function resolveOllamaEndpoints(config, opts = {}) {
  const excluded = new Set((opts.excludeHosts || []).map((h) => String(h || "").toLowerCase()));
  const candidates = [];
  const pushUnique = (cand) => {
    if (!cand || excluded.has(String(cand.host || "").toLowerCase())) return;
    if (!candidates.some((c) => c.baseUrl === cand.baseUrl)) {
      candidates.push(cand);
    }
  };

  if (config.directOllamaUrl) {
    const parsed = new URL(config.directOllamaUrl);
    const headers = config.remote?.token
      ? { Authorization: `Bearer ${config.remote.token}` }
      : {};
    pushUnique({
      mode: parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" ? "local" : "remote",
      host: parsed.hostname,
      baseUrl: config.directOllamaUrl,
      headers,
      lazyProbe: false,
    });
    return candidates;
  }

  if (!config.isCloud && process.env.LOCAL_AIDE_FORCE_REMOTE !== "1" && Array.isArray(config.hosts) && config.hosts.length > 0) {
    const hosts = [...config.hosts];
    if (hosts[0] === "127.0.0.1") {
      if (!excluded.has("127.0.0.1") && (await checkTcpPort("127.0.0.1", config.ollamaPort, 150))) {
        pushUnique({
          mode: "local",
          host: "127.0.0.1",
          baseUrl: `http://127.0.0.1:${config.ollamaPort}`,
          headers: {},
          lazyProbe: false,
        });
      }
      hosts.shift();
    }

    const remainingHosts = hosts.filter((h) => !excluded.has(String(h || "").toLowerCase()));
    if (remainingHosts.length > 0) {
      const checks = await Promise.all(
        remainingHosts.map(async (host) => ({
          host,
          ok: await checkTcpPort(host, config.ollamaPort, host === "127.0.0.1" ? 150 : 280),
        }))
      );
      for (const hit of checks) {
        if (!hit.ok) continue;
        pushUnique({
          mode: hit.host === "127.0.0.1" ? "local" : "lan",
          host: hit.host,
          baseUrl: `http://${hit.host}:${config.ollamaPort}`,
          headers: {},
          lazyProbe: false,
        });
      }
    }
  }

  if (config.remote?.url) {
    const headers = config.remote.token ? { Authorization: `Bearer ${config.remote.token}` } : {};
    const remoteHost = new URL(config.remote.url).hostname;
    if (!excluded.has(remoteHost.toLowerCase())) {
      if (candidates.length === 0 || opts.probeRemote) {
        const probe = await httpJson(`${config.remote.url}/api/tags`, { headers, timeoutMs: 1200 });
        if (probe.ok) {
          pushUnique({
            mode: "remote",
            host: remoteHost,
            baseUrl: config.remote.url,
            headers,
            lazyProbe: false,
          });
        }
      } else {
        // Lazy remote fallback: avoid 1200ms HTTPS probe tax on healthy local/LAN happy path.
        pushUnique({
          mode: "remote",
          host: remoteHost,
          baseUrl: config.remote.url,
          headers,
          lazyProbe: true,
        });
      }
    }
  }

  return candidates;
}

/**
 * Resolve fastest reachable Ollama endpoint (backward-compatible single-endpoint helper).
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 */
export async function resolveOllamaEndpoint(config) {
  const endpoints = await resolveOllamaEndpoints(config);
  return endpoints[0] || null;
}

function streamChatOnce(urlStr, headers, bodyObj, { connectMs, stallMs, hardTimeoutMs }) {
  return new Promise((resolvePromise) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, status: 0, code: "endpoint_unreachable", reason: "Invalid Ollama URL" });
    }

    const mod = parsed.protocol === "https:" ? https : http;
    const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
    let done = false;
    let connectTimer = null;
    let stallTimer = null;
    let hardTimer = null;
    let req = null;

    const cleanup = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };

    const finish = (result) => {
      if (!done) {
        done = true;
        cleanup();
        resolvePromise(result);
      }
    };

    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (req) req.destroy();
        finish({ ok: false, status: 0, code: "timeout", reason: `Ollama stream stalled for ${stallMs}ms` });
      }, stallMs);
    };

    hardTimer = setTimeout(() => {
      if (req) req.destroy();
      finish({ ok: false, status: 0, code: "timeout", reason: `Ollama request exceeded ${hardTimeoutMs}ms deadline` });
    }, hardTimeoutMs);

    const clearConnect = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    connectTimer = setTimeout(() => {
      if (req) req.destroy();
      finish({ ok: false, status: 0, code: "timeout", reason: `Ollama connection timed out after ${connectMs}ms` });
    }, connectMs);

    req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          ...headers,
          Accept: "application/x-ndjson, application/json",
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
        },
      },
      (res) => {
        clearConnect();
        resetStall();

        const status = res.statusCode || 0;
        let lineBuffer = "";
        let rawBody = "";
        let contentAcc = "";
        let doneReason = null;

        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          resetStall();
          if (status < 200 || status >= 300) {
            rawBody += chunk;
            return;
          }
          lineBuffer += chunk;
          const lines = lineBuffer.split(/\r?\n/);
          lineBuffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed);
              if (obj?.done_reason) doneReason = obj.done_reason;
              if (obj?.message?.content) {
                contentAcc += obj.message.content;
              } else if (typeof obj?.response === "string") {
                contentAcc += obj.response;
              }
            } catch {}
          }
        });

        res.on("end", () => {
          if (status < 200 || status >= 300) {
            if (status === 503 && rawBody.toLowerCase().includes("local-aide disabled:")) {
              const reason = rawBody.trim();
              const isQuiet = reason.toLowerCase().includes("quiet hours");
              return finish({
                ok: false,
                status,
                code: isQuiet ? "locked_out_quiet_hours" : "locked_out_lora_training",
                reason,
              });
            }
            return finish({
              ok: false,
              status,
              code: "http_error",
              reason: `Ollama HTTP ${status}: ${rawBody.slice(0, 200).trim()}`,
              rawBody,
            });
          }

          if (lineBuffer.trim()) {
            try {
              const obj = JSON.parse(lineBuffer.trim());
              if (obj?.done_reason) doneReason = obj.done_reason;
              if (obj?.message?.content) contentAcc += obj.message.content;
              else if (typeof obj?.response === "string") contentAcc += obj.response;
            } catch {
              if (!contentAcc) contentAcc = lineBuffer;
            }
          }

          if (status === 200 && !contentAcc.trim()) {
            return finish({
              ok: false,
              status,
              code: "invalid_output",
              reason: `Ollama returned empty content (done_reason=${doneReason || "unknown"})`,
            });
          }

          finish({ ok: true, status, content: contentAcc, doneReason: doneReason || null });
        });
      }
    );

    req.on("socket", (sock) => {
      if (!sock.connecting) {
        clearConnect();
      } else {
        sock.once("connect", clearConnect);
      }
    });

    req.on("error", (err) => {
      finish({
        ok: false,
        status: 0,
        code: "endpoint_unreachable",
        reason: err?.message || "Ollama connection failed",
      });
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Call local/LAN/remote Ollama /api/chat with circuit breaker gating,
 * multi-host failover (capped at 3 candidates), streaming stall detection,
 * HTTP 400 schema retry ("format": "json"), and HTTP 503 gateway lockout mapping.
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 * @param {object} requestBody
 * @param {{ circuitStore?: ReturnType<import("./circuit-store.mjs").createCircuitStore> | null, excludeHosts?: string[], deadlineMs?: number, nowMs?: () => number }} [opts]
 */
export async function callOllamaChat(config, requestBody, opts = {}) {
  const nowFn = typeof opts.nowMs === "function" ? opts.nowMs : () => Date.now();
  const startMs = nowFn();
  const hardTimeoutMs = config.ollamaTimeoutMs || DEFAULT_OLLAMA_TIMEOUT_MS;
  const deadlineMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : startMs + hardTimeoutMs;
  const circuitStore = opts.circuitStore || null;
  let circuitState = null;

  if (circuitStore) {
    const cbEval = circuitStore.evaluateAndReserve(startMs);
    circuitState = cbEval.nextState.status;
    if (!cbEval.allow) {
      const waitSec = Math.max(1, Math.ceil((cbEval.cooldownRemainingMs || 0) / 1000));
      return {
        ok: false,
        code: "circuit_open",
        reason: `Local Ollama circuit breaker is open (${waitSec}s cooldown remaining)`,
        circuitState,
        host: cbEval.nextState.lastFailureHost || null,
        endpointMode: null,
        elapsedMs: Math.max(1, nowFn() - startMs),
        retried: false,
        attempts: 0,
      };
    }
  }

  let candidates = await resolveOllamaEndpoints(config, {
    excludeHosts: opts.excludeHosts,
  });
  if (candidates.length === 0 && Array.isArray(opts.excludeHosts) && opts.excludeHosts.length > 0) {
    // If excluding the prior host left zero candidates, fall back to all configured endpoints.
    candidates = await resolveOllamaEndpoints(config);
  }
  if (candidates.length === 0) {
    const elapsedMs = Math.max(1, nowFn() - startMs);
    if (circuitStore) {
      const next = circuitStore.recordOutcome(
        { ok: false, transient: true, code: "endpoint_unreachable", host: null },
        nowFn()
      );
      circuitState = next.status;
    }
    return {
      ok: false,
      code: "endpoint_unreachable",
      reason: "No local, LAN, or remote Ollama endpoint reachable",
      circuitState,
      host: null,
      endpointMode: null,
      elapsedMs,
      retried: false,
      attempts: 0,
    };
  }

  const maxCandidates = Math.min(candidates.length, 3);
  let lastErr = null;
  let lastEndpoint = null;
  let attempts = 0;
  let retried = false;

  for (let i = 0; i < maxCandidates; i += 1) {
    const endpoint = candidates[i];
    const remainingMs = deadlineMs - nowFn();
    if (i > 0 && remainingMs < DEFAULT_MIN_ATTEMPT_BUDGET_MS) {
      break;
    }

    const attemptBudgetMs = Math.max(400, remainingMs);
    const connectMs = Math.min(DEFAULT_OLLAMA_CONNECT_MS, attemptBudgetMs);
    const stallMs = Math.min(DEFAULT_OLLAMA_STALL_MS, attemptBudgetMs);
    const chatUrl = `${endpoint.baseUrl}/api/chat`;
    attempts += 1;
    lastEndpoint = endpoint;

    let res = await streamChatOnce(chatUrl, endpoint.headers, requestBody, {
      connectMs,
      stallMs,
      hardTimeoutMs: attemptBudgetMs,
    });

    const failureClass = classifyTransportFailure(res);
    if (
      failureClass === "client_schema" &&
      res.status === 400 &&
      requestBody.format &&
      typeof requestBody.format === "object"
    ) {
      const remAfter400 = deadlineMs - nowFn();
      if (remAfter400 > 400) {
        retried = true;
        attempts += 1;
        res = await streamChatOnce(
          chatUrl,
          endpoint.headers,
          { ...requestBody, format: "json" },
          {
            connectMs: Math.min(connectMs, remAfter400),
            stallMs: Math.min(stallMs, remAfter400),
            hardTimeoutMs: remAfter400,
          }
        );
      }
    }

    if (res.ok) {
      if (circuitStore) {
        const next = circuitStore.recordOutcome({ ok: true }, nowFn());
        circuitState = next.status;
      }
      return {
        ok: true,
        content: res.content,
        doneReason: res.doneReason || null,
        model: requestBody.model,
        host: endpoint.host,
        endpointMode: endpoint.mode,
        elapsedMs: Math.max(1, nowFn() - startMs),
        circuitState,
        retried,
        attempts,
      };
    }

    lastErr = res;
    const finalClass = classifyTransportFailure(res);
    if (finalClass === "lockout") {
      // Never fail over or trip the circuit breaker on active quiet-hours or LoRA lockout.
      return {
        ok: false,
        code: res.code,
        reason: res.reason,
        host: endpoint.host,
        endpointMode: endpoint.mode,
        elapsedMs: Math.max(1, nowFn() - startMs),
        circuitState,
        retried,
        attempts,
      };
    }

    if (finalClass === "client_schema") {
      return {
        ok: false,
        code: res.code,
        reason: res.reason,
        host: endpoint.host,
        endpointMode: endpoint.mode,
        elapsedMs: Math.max(1, nowFn() - startMs),
        circuitState,
        retried,
        attempts,
      };
    }

    if (i + 1 < maxCandidates) {
      retried = true;
    }
  }

  const finalCode = lastErr?.code || "endpoint_unreachable";
  const finalReason = lastErr?.reason || "Ollama request failed";
  if (circuitStore) {
    const next = circuitStore.recordOutcome(
      { ok: false, transient: true, code: finalCode, host: lastEndpoint?.host || null },
      nowFn()
    );
    circuitState = next.status;
  }

  return {
    ok: false,
    code: finalCode,
    reason: finalReason,
    host: lastEndpoint?.host || null,
    endpointMode: lastEndpoint?.mode || null,
    elapsedMs: Math.max(1, nowFn() - startMs),
    circuitState,
    retried,
    attempts,
  };
}
