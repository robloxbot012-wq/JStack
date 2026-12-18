#!/usr/bin/env node
/**
 * verify-engine-args.mjs — Offline unit checks for switch-engine.mjs flag synthesis,
 * mlock free-RAM safety floor, CUDA pinning, and non-blocking llama-router.mjs VRAM polling.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLlamaServerArgs, resolveCudaRuntimeEnv, resolveSafeLoadMode } from "../engine/switch-engine.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// 1. Default logVerbosity is 1 (not hardcoded 4) and optional flags render cleanly
const cfg = {
  engineExe: "C:\\Ollama\\llama-server.exe",
  nParallel: 5,
  ctxTotal: 163840,
  batchSize: 2048,
  ubatchSize: 512,
  kvUnified: true,
  kvUnifiedPerSlot: 65536,
  threads: 5,
  threadsBatch: 6,
  threadsHttp: 4,
  prio: 2,
  poll: 50,
  loadMode: "mlock",
};

const argsHighRam = buildLlamaServerArgs(cfg, "127.0.0.1", 11436, {
  modelPathOverride: "C:\\models\\qwen4.gguf",
  freeMemBytes: 8 * 1024 * 1024 * 1024,
});
assert.equal(argsHighRam[argsHighRam.indexOf("--log-verbosity") + 1], "1");
assert.equal(argsHighRam[argsHighRam.indexOf("--load-mode") + 1], "mlock");
assert.equal(argsHighRam[argsHighRam.indexOf("-t") + 1], "5");
assert.equal(argsHighRam[argsHighRam.indexOf("-tb") + 1], "6");
assert.equal(argsHighRam[argsHighRam.indexOf("--threads-http") + 1], "4");
assert.equal(argsHighRam[argsHighRam.indexOf("-b") + 1], "2048");

// 2. mlock safety floor blocks mlock when free RAM < 3 GiB
assert.equal(resolveSafeLoadMode({ loadMode: "mlock" }, 1024 * 1024 * 1024), "none");
assert.equal(resolveSafeLoadMode({ loadMode: "mmap+mlock" }, 2048 * 1024 * 1024), "none");
assert.equal(resolveSafeLoadMode({ loadMode: "mlock" }, 4096 * 1024 * 1024), "mlock");

// 3. Explicit logVerbosity honored
const argsCustomVerb = buildLlamaServerArgs({ ...cfg, logVerbosity: 2 }, "127.0.0.1", 11436, {
  modelPathOverride: "C:\\models\\qwen4.gguf",
  freeMemBytes: 8 * 1024 * 1024 * 1024,
});
assert.equal(argsCustomVerb[argsCustomVerb.indexOf("--log-verbosity") + 1], "2");

// 4. CUDA GPU-0 PCI_BUS_ID pinning
const cuda = resolveCudaRuntimeEnv(cfg);
assert.equal(cuda.env.GGML_CUDA_ENABLE_UNIFIED_MEMORY, "0");
assert.equal(cuda.env.CUDA_DEVICE_ORDER, "PCI_BUS_ID");
assert.equal(cuda.env.CUDA_VISIBLE_DEVICES, "0");

// 5. Verify llama-router.mjs contains ZERO synchronous execFileSync("nvidia-smi") stalls
const routerSrc = readFileSync(join(__dirname, "..", "engine", "llama-router.mjs"), "utf8");
assert.equal(routerSrc.includes("execFileSync"), false, "llama-router.mjs must not use blocking execFileSync");
assert.equal(routerSrc.includes("sampleVramBytesAsync"), true, "llama-router.mjs must use async TTL VRAM cache");

console.log("verify-engine-args: ALL PASSED");
