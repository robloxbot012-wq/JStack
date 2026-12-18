# Gates: Prompt translation layer for Antigravity and Cursor

OWNS: package.json, README.md, src/**, test/**

Scope: Build, verify, and globally install the standalone Node.js v22 prompt translation layer in c:\Users\Jaydon\Ai tesithng for Antigravity and Cursor.

- [x] G1: Pure domain unit tests pass all lexical, gating, similarity, redaction, contract, and renderer checks
  CHECK: node test/scripts/run-unit-gate.mjs
  EXPECT: UNIT_GATES_PASSED
  EVIDENCE: automatic-evidence=v1; definition-sha256=41210d0beb6cd68fdd9fef8cef470c0843834aea9be958cf2148096be2b28cd6; exit=0; EXPECT=matched; output-sha256=758e598f9cce3e60b8cdf7d09b963a66eb3e1f51087fca10228937d7b8a8d413; output-bytes=7603; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\Ai tesithng; path=22017c814bc7/29 entries

- [x] G2: Adapter integration tests pass concurrency, workspace security, lockout, mock Ollama, and installer checks
  CHECK: node test/scripts/run-integration-gate.mjs
  EXPECT: INTEGRATION_GATES_PASSED
  EVIDENCE: automatic-evidence=v1; definition-sha256=cf5231c7adab1401f923b0a60861b1104012c02137381555fff9e873d7c09370; exit=0; EXPECT=matched; output-sha256=ce2b84d48ec4f2f4b0a79a34587c4935acec8f4c7a638796d689ac8ca719784b; output-bytes=3853; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\Ai tesithng; path=22017c814bc7/29 entries

- [x] G3: Real subprocess hook contract tests pass via cmd.exe /c for Antigravity and Cursor
  CHECK: node test/scripts/run-contract-gate.mjs
  EXPECT: CONTRACT_GATES_PASSED
  EVIDENCE: automatic-evidence=v1; definition-sha256=f93e5eac096203b2e0aac962aa0e93ff1365013cecbf75d89fb7356e90e88f14; exit=0; EXPECT=matched; output-sha256=d826ce34fb0ce9306656757d69b6c17f8b54996c4356bd294bfd93582f112a5a; output-bytes=2972; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\Ai tesithng; path=22017c814bc7/29 entries

- [x] G4: Global install preserves existing guard-read-hook.mjs and migrated-settings while doctor passes
  CHECK: node src/cli/main.mjs doctor --json
  EXPECT: "ok": true
  EVIDENCE: automatic-evidence=v1; definition-sha256=f6e3277b21ed99ad550293a341a97082fdba653d53fa50b533a9d6a9c4c3413b; exit=0; EXPECT=matched; output-sha256=ba6ac2ceb473014eccb31f80a1352090d40351dd2ca343b93080941740260aaa; output-bytes=1330; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\Ai tesithng; path=22017c814bc7/29 entries

- [x] G5: CLI translate command succeeds with grounded output or explicit lockout fallback alert
  CHECK: node src/cli/main.mjs translate "can we make the model have more generalization in training" --cwd "C:\Users\Jaydon\local-aide" --json
  EXPECT: "gateAction": "translate"
  EVIDENCE: automatic-evidence=v1; definition-sha256=12ee2161b2b52769bf2ceeeb21a6eeaab73eb5526312d6534baf8204a3422a26; exit=0; EXPECT=matched; output-sha256=35296e5ee26d736adb10c805df8063265fbbe9367ad1ce3142ec91157fdb98c7; output-bytes=7823; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\Ai tesithng; path=22017c814bc7/29 entries

- [x] G6: Live smoke harness passes lockout-safe checks and full test suite passes after final edit
  CHECK: node test/smoke/live-smoke.mjs
  EXPECT: LIVE_SMOKE_PASSED
  EVIDENCE: automatic-evidence=v1; definition-sha256=2067af05e737f37ff5a075cd2f9d6bcdc67adbc07ffab91c86681f99e31b5bac; exit=0; EXPECT=matched; output-sha256=0dbd0a22e466ce78c514433aa20efea6df328cb1c219e2e2f846fde1f54bde98; output-bytes=106; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\Ai tesithng; path=22017c814bc7/29 entries
