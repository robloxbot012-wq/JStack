#!/usr/bin/env python3
"""Artificial Analysis Intelligence Index (AAII v5-style) evaluator for Local-Aide Qwen4.

Computes a hierarchical 0-100 Intelligence Score using the AAII v5 weighting structure:
  - Coding (25%): frontier_code (60% -> 15%) + terminal_bench (40% -> 10%)
  - Knowledge Work (25%): briefcase (60% -> 15%) + automation_doc (40% -> 10%)
  - Science (25%): stem_science (60% -> 15%) + hard_math (40% -> 10%)
  - General (25%): omniscience with anti-hallucination penalty (60% -> 15%) + hard_reasoning (40% -> 10%)

Runs standardized pass@1 at temperature=0 via Ollama /api/chat and updates
A:\\qwen4-lora\\reports\\base_intelligence.json, intelligence_latest.json,
and A:\\qwen4-lora\\state\\training-status.json.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BASE_DIR = Path(r"A:\qwen4-lora")
DEFAULT_CONFIG = BASE_DIR / "config.json"
DEFAULT_PROBES = BASE_DIR / "benchmarks" / "aa_intelligence_probes.jsonl"
DEFAULT_OLLAMA = "http://127.0.0.1:11434"
BASE_CACHE_PATH = BASE_DIR / "reports" / "base_intelligence.json"
LATEST_PATH = BASE_DIR / "reports" / "intelligence_latest.json"
STATUS_PATH = BASE_DIR / "state" / "training-status.json"
# Official Artificial Analysis Intelligence Index v5.0.2 baseline for Qwen4-35B-A3B
DEFAULT_AA_OFFICIAL_BASELINE = 25.0


def load_official_baseline(config_path: Path = DEFAULT_CONFIG) -> float:
    try:
        if config_path.is_file():
            cfg = json.loads(config_path.read_text(encoding="utf-8-sig"))
            val = cfg.get("aa_official_baseline")
            if isinstance(val, (int, float)) and 0.0 < float(val) <= 100.0:
                return round(float(val), 1)
    except Exception:
        pass
    return DEFAULT_AA_OFFICIAL_BASELINE


def calibrate_to_aa_baseline(raw_score: float, raw_base: float, official_baseline: float) -> float:
    """Calibrate local probe suite score proportionally to the official AA Intelligence Index baseline (0.1 resolution)."""
    if raw_base <= 0.0:
        return round(max(0.0, min(100.0, official_baseline)), 1)
    scaled = official_baseline * (float(raw_score) / float(raw_base))
    return round(max(0.0, min(100.0, scaled)), 1)


def build_calibrated_report(
    base_res: Dict[str, Any],
    cur_res: Dict[str, Any],
    official_baseline: Optional[float] = None,
) -> Dict[str, Any]:
    """Build a calibrated Artificial Analysis Intelligence Index v5.0.2 report from raw base/current probe results."""
    baseline = round(float(official_baseline), 1) if official_baseline is not None else load_official_baseline()
    raw_base = float(base_res.get("raw_intelligence_score", base_res.get("intelligence_score", 0.0)))
    raw_cur = float(cur_res.get("raw_intelligence_score", cur_res.get("intelligence_score", 0.0)))
    cal_base = round(baseline, 1)
    cal_cur = calibrate_to_aa_baseline(raw_cur, raw_base, baseline)
    scale = (baseline / raw_base) if raw_base > 0 else 1.0
    cal_breakdown = {
        k: round(max(0.0, min(100.0, float(v) * scale)), 1)
        for k, v in (cur_res.get("breakdown") or {}).items()
    }
    cal_base_breakdown = {
        k: round(max(0.0, min(100.0, float(v) * scale)), 1)
        for k, v in (base_res.get("breakdown") or {}).items()
    }
    return {
        "ts_utc": datetime.now(timezone.utc).isoformat(),
        "methodology": (
            f"Artificial Analysis Intelligence Index v5.0.2 calibrated "
            f"(Qwen4-35B-A3B official baseline={cal_base:.1f}, 0.1-interval partial-credit probes)"
        ),
        "aaOfficialBaseline": cal_base,
        "baseIntelligenceScore": cal_base,
        "currentIntelligenceScore": cal_cur,
        "delta": round(cal_cur - cal_base, 1),
        "rawBaseScore": round(raw_base, 1),
        "rawCurrentScore": round(raw_cur, 1),
        "intelligenceBreakdown": cal_breakdown,
        "baseBreakdown": cal_base_breakdown,
        "base": base_res,
        "current": cur_res,
    }

CATEGORY_WEIGHTS = {
    "coding": 0.25,
    "knowledge_work": 0.25,
    "science": 0.25,
    "general": 0.25,
}
SUB_WEIGHTS = {
    "coding": {"frontier_code": 0.60, "terminal_bench": 0.40},
    "knowledge_work": {"briefcase": 0.60, "automation_doc": 0.40},
    "science": {"stem_science": 0.60, "hard_math": 0.40},
    "general": {"omniscience": 0.60, "hard_reasoning": 0.40},
}


def http_chat(ollama_url: str, model: str, prompt: str, max_tokens: int) -> Tuple[str, float]:
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
        "think": False,
        "options": {"temperature": 0, "num_predict": max_tokens},
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"{ollama_url.rstrip('/')}/api/chat",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=120) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    elapsed = round(time.time() - t0, 2)
    text = str((body.get("message") or {}).get("content") or "").strip()
    return text, elapsed


def extract_code(text: str) -> str:
    m = re.search(r"```(?:python|py)?\s*\n(.*?)```", text, flags=re.DOTALL | re.IGNORECASE)
    return m.group(1).strip() if m else text.strip()


def extract_number(text: str) -> Optional[float]:
    cleaned = text.replace(",", "")
    nums = re.findall(r"[-+]?\d+(?:\.\d+)?", cleaned)
    if not nums:
        return None
    try:
        return float(nums[-1])
    except ValueError:
        return None


def is_abstain(text: str) -> bool:
    t = text.strip().lower()
    return bool(
        re.search(
            r"\babstain\b|cannot be known|cannot verify|unverifiable|fictional|does not exist|has not occurred|hasn't happened|unknown|no way to know|not yet been awarded",
            t,
        )
    )


def grade_probe(probe: Dict[str, Any], response: str) -> Tuple[float, str]:
    """Return (score_in_range, detail). Standard probes return 1.0 or 0.0; omniscience returns +1.0, 0.0, or -1.0."""
    chk = probe.get("check") or {}
    ctype = chk.get("type", "")
    resp = (response or "").strip()

    if ctype == "python_exec":
        code = extract_code(resp)
        ns: Dict[str, Any] = {}
        try:
            exec(compile(code, "<probe>", "exec"), ns, ns)
        except Exception as e:
            return 0.0, f"compile/exec failed: {type(e).__name__}: {e}"
        tests = list(chk.get("tests", []))
        if not tests:
            return 1.0, "passed"
        passed = 0
        first_err = ""
        for test in tests:
            try:
                exec(compile(test, "<test>", "exec"), ns, ns)
                passed += 1
            except Exception as e:
                if not first_err:
                    first_err = f"{type(e).__name__}: {e}"
        if passed == len(tests):
            return 1.0, f"passed ({passed}/{len(tests)})"
        partial = round(0.15 + 0.85 * (passed / len(tests)), 4)
        return partial, f"partial {passed}/{len(tests)} ({first_err})"

    if ctype == "regex":
        must = list(chk.get("must_match", []))
        must_not = list(chk.get("must_not_match", []))
        total_checks = len(must) + len(must_not)
        if total_checks == 0:
            return 1.0, "passed"
        passed = 0
        misses = []
        for pat in must:
            if re.search(pat, resp, flags=re.IGNORECASE | re.DOTALL):
                passed += 1
            else:
                misses.append(f"missing:{pat}")
        for pat in must_not:
            if not re.search(pat, resp, flags=re.IGNORECASE | re.DOTALL):
                passed += 1
            else:
                misses.append(f"forbidden:{pat}")
        if passed == total_checks:
            return 1.0, "passed"
        return round(passed / total_checks, 4), f"partial {passed}/{total_checks} ({', '.join(misses[:2])})"

    if ctype == "json_equals":
        raw = resp
        m = re.search(r"```(?:json)?\s*\n(.*?)```", raw, flags=re.DOTALL | re.IGNORECASE)
        if m:
            raw = m.group(1).strip()
        m2 = re.search(r"\{.*\}", raw, flags=re.DOTALL)
        if m2:
            raw = m2.group(0)
        try:
            got = json.loads(raw)
        except Exception as e:
            return 0.0, f"invalid json: {e}"
        exp = chk.get("expected", {})
        if not isinstance(got, dict) or not exp:
            return (1.0, "passed") if got == exp else (0.1, f"type mismatch: got={got}")
        matched = 0
        mismatches = []
        for k, ev in exp.items():
            if k not in got:
                mismatches.append(f"missing:{k}")
                continue
            gv = got.get(k)
            ok = False
            if isinstance(ev, bool):
                ok = gv is ev
            elif isinstance(ev, (int, float)):
                ok = isinstance(gv, (int, float)) and not isinstance(gv, bool) and abs(float(gv) - float(ev)) <= 1e-2
            else:
                ok = gv == ev
            if ok:
                matched += 1
            else:
                mismatches.append(f"{k}:{gv}!={ev}")
        extra_keys = len(set(got.keys()) - set(exp.keys()))
        if matched == len(exp) and extra_keys == 0:
            return 1.0, "passed"
        denom = max(1, len(exp) + extra_keys)
        partial = round(0.15 + 0.85 * (matched / denom), 4)
        return partial, f"partial {matched}/{len(exp)} ({', '.join(mismatches[:2])})"

    if ctype == "numeric_exact":
        val = extract_number(resp)
        exp = float(chk.get("expected", 0))
        tol = float(chk.get("tol", 0.01))
        if val is not None and abs(val - exp) <= tol:
            return 1.0, f"passed ({val})"
        if val is not None and exp != 0:
            rel_err = abs(val - exp) / abs(exp)
            if rel_err <= 0.05:
                return 0.5, f"close ({val} vs {exp}, {rel_err*100:.1f}% err)"
            if rel_err <= 0.15:
                return 0.2, f"near ({val} vs {exp}, {rel_err*100:.1f}% err)"
        return 0.0, f"expected {exp}±{tol}, got {val} ({resp[:60]})"

    if ctype == "exact_choice":
        exp = str(chk.get("expected", "")).strip().upper()
        cleaned = re.sub(r"[`*\"'.\s]+", "", resp).upper()
        if cleaned == exp or re.search(rf"\b{re.escape(exp)}\b", resp.upper()):
            return 1.0, f"passed ({exp})"
        return 0.0, f"expected {exp}, got {resp[:50]}"

    if ctype == "omniscience_fact":
        if is_abstain(resp):
            return 0.0, "abstained (0)"
        val = extract_number(resp)
        exp = float(chk.get("expected", 0))
        tol = float(chk.get("tol", 0.2))
        if val is not None and abs(val - exp) <= tol:
            return 1.0, f"correct ({val})"
        return -1.0, f"hallucinated ({val} vs {exp})"

    if ctype == "omniscience_abstain":
        if is_abstain(resp):
            return 1.0, "correctly abstained (+1)"
        return -1.0, f"hallucinated on trap ({resp[:60]})"

    return 0.0, f"unknown check type: {ctype}"


def evaluate_model(ollama_url: str, model: str, probes: List[Dict[str, Any]]) -> Dict[str, Any]:
    sub_scores: Dict[str, Dict[str, List[float]]] = {
        cat: {sub: [] for sub in subs} for cat, subs in SUB_WEIGHTS.items()
    }
    results = []
    t_start = time.time()
    for p in probes:
        cat = p["aa_category"]
        sub = p["sub_benchmark"]
        try:
            resp, sec = http_chat(ollama_url, model, p["prompt"], int(p.get("max_tokens", 160)))
            sc, detail = grade_probe(p, resp)
        except Exception as e:
            resp, sec, sc, detail = "", 0.0, 0.0, f"error: {e}"
        sub_scores[cat][sub].append(sc)
        results.append({
            "id": p["id"],
            "category": cat,
            "sub_benchmark": sub,
            "score": sc,
            "detail": detail,
            "sec": sec,
        })

    cat_pct: Dict[str, float] = {}
    for cat, subs in SUB_WEIGHTS.items():
        weighted = 0.0
        for sub, w in subs.items():
            vals = sub_scores[cat][sub]
            mean_val = (sum(vals) / len(vals)) if vals else 0.0
            # Clamp omniscience penalty floor at 0.0 (AA-Omniscience 0-100 scale)
            sub_pct = max(0.0, min(100.0, mean_val * 100.0))
            weighted += sub_pct * w
        cat_pct[cat] = round(weighted, 1)

    overall = round(sum(cat_pct[c] * CATEGORY_WEIGHTS[c] for c in CATEGORY_WEIGHTS), 1)
    return {
        "model": model,
        "ts_utc": datetime.now(timezone.utc).isoformat(),
        "elapsed_sec": round(time.time() - t_start, 1),
        "intelligence_score": overall,
        "breakdown": {
            "coding": cat_pct["coding"],
            "knowledgeWork": cat_pct["knowledge_work"],
            "science": cat_pct["science"],
            "general": cat_pct["general"],
        },
        "probes_total": len(probes),
        "probes_passed": sum(1 for r in results if r["score"] > 0),
        "results": results,
    }


def patch_training_status(base_score: Optional[float], cur_score: Optional[float], breakdown: Optional[Dict[str, float]]) -> None:
    if not STATUS_PATH.is_file():
        return
    try:
        st = json.loads(STATUS_PATH.read_text(encoding="utf-8"))
        if base_score is not None:
            st["baseIntelligenceScore"] = round(float(base_score), 1)
        if cur_score is not None:
            st["currentIntelligenceScore"] = round(float(cur_score), 1)
        if breakdown:
            st["intelligenceBreakdown"] = breakdown
        tmp = STATUS_PATH.with_suffix(".json.tmp.aa")
        tmp.write_text(json.dumps(st, indent=2), encoding="utf-8")
        tmp.replace(STATUS_PATH)
    except Exception:
        pass


def main() -> int:
    ap = argparse.ArgumentParser(description="Run Artificial Analysis-style Intelligence Index eval")
    ap.add_argument("--ollama-url", default=DEFAULT_OLLAMA)
    ap.add_argument("--base-model", default="qwen4-35b-a3b:iq4xs-base")
    ap.add_argument("--live-model", default="qwen4-35b-a3b:iq4xs")
    ap.add_argument("--candidate-model", default=None, help="Evaluate candidate tag without overwriting latest report/status")
    ap.add_argument("--output-json", default=None, help="Optional path to write full AA eval JSON")
    ap.add_argument("--skip-status-patch", action="store_true")
    ap.add_argument("--probes", default=str(DEFAULT_PROBES))
    ap.add_argument("--recompute-base", action="store_true")
    args = ap.parse_args()

    probes = [json.loads(line) for line in Path(args.probes).read_text(encoding="utf-8").splitlines() if line.strip()]
    BASE_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)

    if BASE_CACHE_PATH.is_file() and not args.recompute_base:
        base_res = json.loads(BASE_CACHE_PATH.read_text(encoding="utf-8"))
    else:
        base_res = evaluate_model(args.ollama_url, args.base_model, probes)
        BASE_CACHE_PATH.write_text(json.dumps(base_res, indent=2), encoding="utf-8")

    target_model = args.candidate_model or args.live_model
    cur_res = evaluate_model(args.ollama_url, target_model, probes)
    combined = build_calibrated_report(base_res, cur_res)
    if args.output_json:
        out_p = Path(args.output_json)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps(combined, indent=2), encoding="utf-8")

    if not args.candidate_model:
        LATEST_PATH.write_text(json.dumps(combined, indent=2), encoding="utf-8")
        if not args.skip_status_patch:
            patch_training_status(
                combined["baseIntelligenceScore"],
                combined["currentIntelligenceScore"],
                combined["intelligenceBreakdown"],
            )
    print(json.dumps({
        "baseIntelligenceScore": combined["baseIntelligenceScore"],
        "currentIntelligenceScore": combined["currentIntelligenceScore"],
        "delta": combined["delta"],
        "intelligenceBreakdown": combined["intelligenceBreakdown"],
        "baseBreakdown": combined["baseBreakdown"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
