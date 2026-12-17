# Gates: Qwen4 Continuous Training Stack Overhaul

OWNS: scripts/**, monitor/**, local-aide.ps1, GATES.md

Scope: Overhaul Qwen4-35B-A3B LoRA training on ServerPC into a persistent in-VRAM continuous trainer with auto-cleanup, single-tag live Ollama overwrite, local-aide cache/version sync, frozen Testing Loss metric, and cross-reboot persistent Train Now / Stop Training toggle.

- [x] G1: Storage cleanup removes obsolete merged GGUFs (>100MB) and extra Qwen4 Ollama tags leaving only qwen4-35b-a3b:iq4xs while preserving qwen4-fit hardlinks
  CHECK: node scripts/verify-gates.mjs G1
  EXPECT: GATE_G1_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=af7c34164626759fe49641dd8dc907b2a8084264e1ea74e1f363193ea1f70196; exit=0; EXPECT=matched; output-sha256=a4210b7e045a845f3f894c1851418c3cfe99062f94f651c2c9f2ab081a2fa7fa; output-bytes=686; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries

- [x] G2: Frozen test.jsonl (64 stratified tasks) is built and cleanly disjoint from streamed dataset chunks, and round temp chunks auto-delete
  CHECK: node scripts/verify-gates.mjs G2
  EXPECT: GATE_G2_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=dacc3e246223da31f886e3c19642ce4b121afc2a00511722502b847ad13c9bbd; exit=0; EXPECT=matched; output-sha256=6b740d3d139490ebaaae7b416758edd134702c3f91ca257813f7fc5457ae02e9; output-bytes=1311; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries

- [x] G3: export_adapter.py uses exact rsLoRA scale (alpha / sqrt(r)), parses Attention + all 40 shared_expert MLP layers with 0 unmapped keys, and deletes merged shard GGUF
  CHECK: node scripts/verify-gates.mjs G3
  EXPECT: GATE_G3_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=b98f297978e1391750c9fbc94cb71cf9aacbfab7249a5e9b308d3805c05de8d4; exit=0; EXPECT=matched; output-sha256=f873c38ac2e1ed1a06717f89a5af81f3d7f7185df05224ffb0b263ed36d6c6ac; output-bytes=1534; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries

- [x] G4: Continuous in-VRAM GPU training runs >=2 consecutive rounds without reloading GGUF, logs real Testing Loss per round, and auto-deletes round_tmp after each turn
  CHECK: node scripts/verify-gates.mjs G4
  EXPECT: GATE_G4_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=f1c35c5d56686850d6471cf69a5ef8d27a24f8d47b9c22d9383d3cf228cf43da; exit=0; EXPECT=matched; output-sha256=cb6652011f1a6740cd34bbabc5c091effb121fc1ec2ceb42f8414a105ef50b26; output-bytes=710; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries

- [x] G5: Graceful Stop Training finalizes & promotes improved adapter, overwrites qwen4-35b-a3b:iq4xs in-place, keeps 1 Qwen4 tag, and syncs active-model.json & local-aide cache on both PCs
  CHECK: node scripts/verify-gates.mjs G5
  EXPECT: GATE_G5_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=35a1c1f351b0b84515f2298c0cd3774b7a1cebc7bc3fea1df717602e8faa35e5; exit=0; EXPECT=matched; output-sha256=7fde8434761cafd98a8b000659b57f0cb727fb67c4a4da48b6247cd501fca3da; output-bytes=746; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries

- [x] G6: Continuous mode persists Stop Training button across monitor restarts on client PC and auto-resumes training on ServerPC even before Ollama is running
  CHECK: node scripts/verify-gates.mjs G6
  EXPECT: GATE_G6_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=a4154c2af8598d008edc2309b7c5b7ed35a48ff1ceb97837039f3ca2c88fc007; exit=0; EXPECT=matched; output-sha256=95546c168f746ec644ee30f17ead267fda1a1332a43f3ce50ba3d6a1d97be8e7; output-bytes=640; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries

- [x] G7: LocalAideMonitor builds cleanly, passes --self-test on both PCs, renders Testing Loss KPI & dual-curve chart + AA Intelligence Index, and refreshes graphify
  CHECK: node scripts/verify-gates.mjs G7
  EXPECT: GATE_G7_PASS
  EVIDENCE: automatic-evidence=v1; definition-sha256=d1d9b778ef3527c89a57e64916452b5ba52da70b4dc1d76fd79f9ec4b253b422; exit=0; EXPECT=matched; output-sha256=1b0a5399b6903bf7cc75e3e3af9d4b0fe303dae40832aea2bd8a8ad3cc6f98cf; output-bytes=45; shell=C:\WINDOWS\system32\cmd.exe; cwd=C:\Users\Jaydon\local-aide; path=22017c814bc7/29 entries
