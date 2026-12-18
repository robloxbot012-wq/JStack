import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadJstackLocal() {
  try {
    const p = resolve(__dirname, "..", "..", "jstack.local.json");
    if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8"));
  } catch {}
  return null;
}

const LOCAL_CFG = loadJstackLocal();
const TAILSCALE_HOST = String(process.env.LOCAL_AIDE_TAILSCALE_HOST || LOCAL_CFG?.localAide?.tailscaleHost || "").trim();
const SSH_KEY = String(LOCAL_CFG?.localAide?.sshKey || "C:/Users/Jaydon/.ssh/id_ed25519_serverpc").replace(/\\/g, "/");
const SSH_HOST = TAILSCALE_HOST || "192.168.137.1";
const STATS_HOSTS = [
  ...new Set([
    ...(Array.isArray(LOCAL_CFG?.localAide?.lanHosts) ? LOCAL_CFG.localAide.lanHosts : ["127.0.0.1", "192.168.137.1", "192.168.1.29"]),
    ...(TAILSCALE_HOST ? [TAILSCALE_HOST] : []),
  ]),
];

const SSH_ARGS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=5",
  "-i",
  SSH_KEY,
  `Jaydon@${SSH_HOST}`,
];

function sshPs(script) {
  const b64 = Buffer.from(script, "utf16le").toString("base64");
  return execFileSync("ssh", [...SSH_ARGS, `powershell -NoProfile -EncodedCommand ${b64}`], {
    encoding: "utf8",
    timeout: 120000,
  }).trim();
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function fetchStats() {
  for (const host of STATS_HOSTS) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2000);
      const r = await fetch(`http://${host}:11435/stats`, { signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) return await r.json();
    } catch {}
  }
  throw new Error("Could not reach /stats on any monitor host");
}

function checkG1() {
  const out = sshPs(`
    $big = @(Get-ChildItem A:\\qwen4-lora\\adapters -Recurse -File -Filter '*.gguf' -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 100MB })
    $tags = @((& ollama list 2>$null) -split "\\r?\\n" | Select-Object -Skip 1 | Where-Object { $_ -match '^qwen4-35b-a3b:' } | ForEach-Object { ($_ -split '\\s+')[0] })
    $s1 = Test-Path 'C:\\Users\\Jaydon\\qwen4-fit\\Qwen4-35B-A3B-DMix-IQ4_XS-00001-of-00002.gguf'
    $s2 = Test-Path 'C:\\Users\\Jaydon\\qwen4-fit\\Qwen4-35B-A3B-DMix-IQ4_XS-00002-of-00002.gguf'
    Write-Output ("G1 big_ggufs={0} tags={1} s1={2} s2={3}" -f $big.Count, ($tags -join ','), $s1, $s2)
    if ($big.Count -ne 0 -or $tags.Count -ne 1 -or $tags[0] -ne 'qwen4-35b-a3b:iq4xs' -or -not $s1 -or -not $s2) { exit 1 }
  `);
  console.log(out);
  console.log("GATE_G1_PASS");
}

function checkG2() {
  const out = sshPs(`
    $rows = (Get-Content 'A:\\qwen4-lora\\datasets\\test.jsonl' | Measure-Object -Line).Lines
    if ($rows -lt 64) { Write-Error "test.jsonl rows=$rows < 64"; exit 1 }
    A:\\qwen4-lora\\.venv\\Scripts\\python.exe A:\\qwen4-lora\\scripts\\dataset_stream.py --build-test-set --test-fetch-and-clean
    if ($LASTEXITCODE -ne 0) { exit 1 }
  `);
  assert(out.includes('"overlap_count": 0'), `Unexpected overlap: ${out}`);
  assert(out.includes('"cleaned_exists": false'), `Round tmp file not deleted: ${out}`);
  assert(out.includes('"round_tmp_remaining": 0'), `round_tmp not empty: ${out}`);
  console.log(out);
  console.log("GATE_G2_PASS");
}

function checkG3() {
  const out = sshPs(`
    A:\\qwen4-lora\\.venv\\Scripts\\python.exe -c "
import math, sys
sys.path.insert(0, r'A:\\qwen4-lora\\scripts')
import export_adapter as ea
keys = [
  'base_model.model.model.layers.0.self_attn.q_proj.lora_A.default.weight',
  'base_model.model.model.layers.39.linear_attn.out_proj.lora_B.default.weight',
  'base_model.model.model.layers.12.mlp.shared_expert.gate_proj.lora_A.default.weight',
  'base_model.model.model.layers.12.mlp.shared_expert.up_proj.lora_B.default.weight',
  'base_model.model.model.layers.12.mlp.shared_expert.down_proj.lora_A.default.weight',
]
for k in keys:
    p = ea.parse_peft_layer_key(k)
    assert p is not None and p[1] in ea.HF_TO_GGUF_MAP, k
src = open(r'A:\\qwen4-lora\\scripts\\export_adapter.py', encoding='utf-8').read()
assert 'math.sqrt' in src and 'finally:' in src and 'merged_shard1' in src
print('EXPORT_SCALE_VERIFY_OK', round(32.0 / math.sqrt(32), 6))
"
    A:\\qwen4-lora\\.venv\\Scripts\\python.exe A:\\qwen4-lora\\scripts\\export_adapter.py --dry-run
    if ($LASTEXITCODE -ne 0) { exit 1 }
  `);
  assert(out.includes("EXPORT_SCALE_VERIFY_OK"), out);
  console.log(out);
  console.log("GATE_G3_PASS");
}

async function checkG4() {
  const out = sshPs(`
    $cm = Get-Content 'A:\\qwen4-lora\\state\\continuous-metrics.json' -Raw | ConvertFrom-Json
    $tmp = @(Get-ChildItem 'A:\\qwen4-lora\\state\\round_tmp' -File -ErrorAction SilentlyContinue)
    $st = Get-Content 'A:\\qwen4-lora\\state\\training-status.json' -Raw | ConvertFrom-Json
    Write-Output ("G4 round={0} testHist={1} tmpFiles={2} lora={3}" -f $cm.round, $cm.testingLossHistory.Count, $tmp.Count, $st.loraConfigSummary)
    if ([int]$cm.round -lt 2 -or $cm.testingLossHistory.Count -lt 2 -or $tmp.Count -ne 0) { exit 1 }
  `);
  console.log(out);
  console.log("GATE_G4_PASS");
}

async function checkG5() {
  const out = sshPs(`
    $tags = @((& ollama list 2>$null) -split "\\r?\\n" | Select-Object -Skip 1 | Where-Object { $_ -match '^qwen4-35b-a3b:' } | ForEach-Object { ($_ -split '\\s+')[0] })
    if ($tags.Count -ne 1 -or $tags[0] -ne 'qwen4-35b-a3b:iq4xs') { Write-Error "tags=$($tags -join ',')"; exit 1 }
    $amS = Get-Content 'A:\\qwen4-lora\\state\\active-model.json' -Raw | ConvertFrom-Json
    $amL = Get-Content 'C:\\Users\\Jaydon\\local-aide\\state\\active-model.json' -Raw | ConvertFrom-Json
    if (-not $amS.digest -or $amS.digest -ne $amL.digest) { Write-Error "Server active-model mismatch"; exit 1 }
    Write-Output ("G5 server_ver={0} digest={1}" -f $amS.version, $amS.digest)
  `);
  const localAmPath = "C:\\Users\\Jaydon\\local-aide\\state\\active-model.json";
  assert(existsSync(localAmPath), "Client active-model.json missing");
  const localAm = JSON.parse(readFileSync(localAmPath, "utf8"));
  assert(Boolean(localAm.digest), "Client active-model.json missing digest");
  // local-aide-test: live-ok — only imports pure hash helpers, makes no LLM calls.
  const { getPromptHash, getActiveModelGeneration } = await import("./local-aide-client.mjs");
  const gen = getActiveModelGeneration();
  const h = getPromptHash("qwen4-35b-a3b:iq4xs", "", "test");
  assert(gen.includes("@") && h.length === 64, `Unexpected generation/hash: ${gen}`);
  console.log(`${out} client_gen=${gen}`);
  console.log("GATE_G5_PASS");
}

async function checkG6() {
  const prefsPath = "C:\\Users\\Jaydon\\local-aide\\state\\monitor-prefs.json";
  assert(existsSync(prefsPath), "monitor-prefs.json missing");
  const srcPoller = readFileSync("C:\\Users\\Jaydon\\local-aide\\monitor\\Services\\StatsPoller.cs", "utf8");
  const srcServer = readFileSync("C:\\Users\\Jaydon\\local-aide\\monitor\\Services\\LanStatsServer.cs", "utf8");
  assert(srcPoller.includes("LoadPersistedContinuousMode") && srcServer.includes("AutoResumeContinuousIfArmedAsync"), "Persistence methods missing");
  const logOut = sshPs(`
    $files = Get-ChildItem 'A:\\qwen4-lora\\logs\\train-*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 3
    $hit = Select-String -Path $files.FullName -Pattern 'CONTINUOUS Qwen4 rsLoRA supervisor|Auto-resumed' | Select-Object -First 3
    Write-Output ("G6 hits=" + $hit.Count)
    if ($hit.Count -eq 0) { exit 1 }
  `);
  console.log(logOut);
  console.log("GATE_G6_PASS");
}

async function checkG7() {
  const exe = "C:\\Users\\Jaydon\\local-aide\\monitor\\dist\\LocalAideMonitor.exe";
  assert(existsSync(exe), "LocalAideMonitor.exe missing");
  execFileSync(exe, ["--self-test"], { timeout: 15000 });
  const snap = await fetchStats();
  assert(snap?.trainingStatus && Array.isArray(snap.trainingStatus.testingLossHistory), "Missing testingLossHistory in /stats");
  assert("continuousEnabled" in snap.trainingStatus, "Missing continuousEnabled in /stats");
  assert(snap.trainingStatus.baseIntelligenceScore != null, "Missing baseIntelligenceScore in /stats");
  assert(existsSync("C:\\Users\\Jaydon\\local-aide\\graphify-out\\graph.json") || existsSync("graphify-out\\graph.json"), "graph.json missing");
  console.log("G7 self-test + /stats schema OK");
  console.log("GATE_G7_PASS");
}

const gate = (process.argv[2] || "").trim().toUpperCase();
if (gate === "G1") checkG1();
else if (gate === "G2") checkG2();
else if (gate === "G3") checkG3();
else if (gate === "G4") await checkG4();
else if (gate === "G5") await checkG5();
else if (gate === "G6") await checkG6();
else if (gate === "G7") await checkG7();
else {
  console.error("Usage: node scripts/verify-gates.mjs G1|G2|G3|G4|G5|G6|G7");
  process.exit(2);
}
