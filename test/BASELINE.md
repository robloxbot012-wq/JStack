# Baseline (U0, 2026-12-18, branch feat/multi-host at c0c65f8d)

Measured before any multi-host change. Later units must match or beat these. Pre-existing failures are recorded here and not fixed in U0.

Machine: Windows, node v22.22.0 (`C:\Users\Jaydon\.grok\tools\node-v22.22.0-win-x64`), python 3.14 (`pythoncore-3.14-64`).

## local-aide: `node scripts/run-all-verify.mjs --unit` (cwd `local-aide/`)

```
PASS  verify-engine-args.mjs  (0.1s)
PASS  verify-hardening.mjs  (3.5s)
PASS  verify-local-agent.mjs  (0.4s)
PASS  verify-local-macros.mjs  (1.4s)
PASS  verify-mcp-agents.mjs  (0.1s)
PASS  verify-post-compress.mjs  (0.7s)
PASS  verify-swarm-hook.mjs  (1.0s)
PASS  verify-test-isolation.mjs  (11.8s)

8/8 suites passed
```

## prompt-translator: `npm test`

```
# tests 78
# suites 19
# pass 78
# fail 0
```

## graphify: `python -m pytest graphify/tests -q`

As specified (from the repo root), collection aborts on a missing optional dependency:

```
E   ModuleNotFoundError: No module named 'anyio'
ERROR graphify\tests\test_serve_reload_off_loop.py
!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
19 skipped, 1 error in 13.45s
```

With that one module ignored (`cd graphify; python -m pytest tests -q --ignore=tests/test_serve_reload_off_loop.py`):

```
106 failed, 12570 passed, 788 skipped, 2 xfailed, 308 warnings in 889.56s (0:14:49)
```

The 106 failing test ids are in [baseline-graphify-failures.txt](baseline-graphify-failures.txt). By file: test_terraform_modules 32, test_terraform 23, test_hooks 15, test_pascal_singleton_resolution 9, test_ext_tagged_id_clash 7, test_export_path_length 6, test_csharp_verbatim_interpolation 3, test_export 2, test_code_only_update_all_hosts 2, and 1 each in test_detect_fastpath, test_export_svg_malformed, test_install_references, test_multilang, test_resolve_memoization, test_source_key_memoization, test_wiki. Later units compare against this list, not against zero.

## local-aide training-staging (after absorbing the 4 newer files)

`python -m pytest tests/test_eval_metrics.py -q` → `6 passed in 0.02s`.

## prompt-translator term canonicalization (real local qwen4)

`npm run eval:terms` (`test/scripts/run-term-eval.mjs`, fixtures `test/fixtures/term-canonicalization.json`, 23 cases). Each case runs through `runTurn` + `callOllamaChat` in backend_silent mode, the same path the live hooks use. It passes when one of the case's canonical terms appears (case-insensitive substring) in `rewrittenPrompt`. System prompts are unchanged from c0c65f8d.

Model `qwen4-35b-a3b:iq4xs`, endpoint `http://192.168.137.1:11434`, 0 engine errors in every run.

| Run | Passed |
|---|---|
| 1 | 16/23 |
| 2 | 14/23 |
| 3 | 16/23 |

Mean 15.3/23, spread 2. Cases that failed in all 3 runs: ux_perceived_latency, ux_optimistic_ui, ux_information_scent, conc_liveness. A U5 improvement must clear 16/23 by more than the 2-case spread to count.

An earlier draft fixture with long, hint-heavy prompts scored 20/21 in one run. That left no headroom, so it was replaced by the shorter, looser phrasing above (closer to how the operator actually writes). The 20/21 number is for the discarded draft and is not the baseline.
