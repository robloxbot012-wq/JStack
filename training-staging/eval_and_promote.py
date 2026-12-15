#!/usr/bin/env python3
"""
Evaluate Ollama live vs candidate models on deterministic Local Aide probes,
snapshot the base model tag once if missing, promote candidate to live ONLY
when candidate_score > live_score, and write a JSON report.
"""

from __future__ import annotations

import argparse
import ast
import datetime
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Safely import status_writer from the same directory
try:
    from . import status_writer
except ImportError:
    try:
        import status_writer
    except ImportError:
        status_writer = None

STATUS_FILE = Path(r"A:\qwen4-lora\state\training-status.json")

DEFAULT_SYSTEM_PROMPT = (
    "You are Local Aide, a concise, accurate local coding and engineering assistant. "
    "Follow output formatting instructions strictly."
)

CODE_BLOCK_RE = re.compile(r"```(?:[a-zA-Z0-9_-]*)\s*\r?\n(.*?)```", re.DOTALL)


def http_json(url: str, payload: Optional[Dict[str, Any]] = None, timeout: int = 120) -> Dict[str, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"} if data is not None else {},
        method="POST" if data is not None else "GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw)


def list_ollama_tags(ollama_url: str) -> List[str]:
    data = http_json(f"{ollama_url.rstrip('/')}/api/tags", timeout=15)
    return [str(m.get("name", "")) for m in data.get("models", []) if m.get("name")]


def run_ollama_cp(src: str, dst: str) -> Tuple[bool, str]:
    proc = subprocess.run(
        ["ollama", "cp", src, dst],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    return proc.returncode == 0, out.strip()


def ensure_base_snapshot(ollama_url: str, live_tag: str, base_tag: str) -> Dict[str, Any]:
    tags = list_ollama_tags(ollama_url)
    if base_tag in tags:
        return {"status": "exists", "base_tag": base_tag}
    if live_tag not in tags:
        raise RuntimeError(f"Live tag '{live_tag}' not found in Ollama tags: {tags}")
    ok, msg = run_ollama_cp(live_tag, base_tag)
    if not ok:
        raise RuntimeError(f"Failed to snapshot '{live_tag}' -> '{base_tag}': {msg}")
    return {"status": "created", "base_tag": base_tag, "from": live_tag, "output": msg}


def query_model(
    ollama_url: str,
    model: str,
    prompt: str,
    system_prompt: str,
    max_tokens: int,
    timeout: int,
) -> Tuple[str, float, Optional[str]]:
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt or DEFAULT_SYSTEM_PROMPT},
            {"role": "user", "content": prompt},
        ],
        "stream": False,
        "think": False,
        "options": {
            "temperature": 0,
            "num_predict": max_tokens,
        },
    }
    t0 = time.perf_counter()
    try:
        resp = http_json(f"{ollama_url.rstrip('/')}/api/chat", payload=payload, timeout=timeout)
        elapsed = round(time.perf_counter() - t0, 3)
        msg = resp.get("message") or {}
        content = str(msg.get("content") or "").strip()
        return content, elapsed, None
    except Exception as exc:
        elapsed = round(time.perf_counter() - t0, 3)
        return "", elapsed, f"{type(exc).__name__}: {exc}"


def extract_code(text: str) -> str:
    m = CODE_BLOCK_RE.search(text)
    if m:
        return m.group(1).strip()
    return text.strip().strip("`").strip()


def grade_probe(probe: Dict[str, Any], response: str) -> Tuple[bool, str]:
    if not response.strip():
        return False, "empty_response"
    check = probe.get("check") or {}
    ctype = check.get("type")

    if ctype == "python_exec":
        code = extract_code(response)
        max_lines = check.get("max_lines")
        if max_lines is not None:
            non_empty = [ln for ln in code.splitlines() if ln.strip()]
            if len(non_empty) > int(max_lines):
                return False, f"too_many_lines:{len(non_empty)}>{max_lines}"
        try:
            ast.parse(code)
        except SyntaxError as exc:
            return False, f"syntax_error:{exc}"
        ns: Dict[str, Any] = {}
        try:
            exec(compile(code, "<probe>", "exec"), ns, ns)
            for test_stmt in check.get("tests", []):
                exec(compile(test_stmt, "<test>", "exec"), ns, ns)
        except Exception as exc:
            return False, f"exec_failed:{type(exc).__name__}:{exc}"
        return True, "ok"

    if ctype == "json_equals":
        raw = extract_code(response)
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            return False, f"invalid_json:{exc}"
        expected = check.get("expected")
        if parsed != expected:
            return False, f"json_mismatch:got={parsed!r}"
        return True, "ok"

    if ctype == "regex_test":
        pat_raw = extract_code(response).splitlines()[0].strip()
        # Strip surrounding slashes or quotes if model wrapped it
        if len(pat_raw) >= 2 and pat_raw[0] == pat_raw[-1] and pat_raw[0] in ("/", "'", '"', "`"):
            pat_raw = pat_raw[1:-1]
        try:
            compiled = re.compile(pat_raw)
        except re.error as exc:
            return False, f"invalid_regex:{exc}"
        for sample in check.get("accept", []):
            if compiled.search(sample) is None:
                return False, f"missed_accept:{sample}"
        for sample in check.get("reject", []):
            if compiled.search(sample) is not None:
                return False, f"matched_reject:{sample}"
        return True, "ok"

    if ctype == "regex":
        if check.get("single_line"):
            non_empty_lines = [ln for ln in response.strip().splitlines() if ln.strip()]
            if len(non_empty_lines) != 1:
                return False, f"not_single_line:{len(non_empty_lines)}"
        words = re.findall(r"\S+", response.strip())
        if "min_words" in check and len(words) < int(check["min_words"]):
            return False, f"too_few_words:{len(words)}"
        if "max_words" in check and len(words) > int(check["max_words"]):
            return False, f"too_many_words:{len(words)}"
        for pat in check.get("must_match", []):
            if not re.search(pat, response, re.IGNORECASE):
                return False, f"missing_pattern:{pat}"
        for pat in check.get("must_not_match", []):
            if re.search(pat, response, re.IGNORECASE):
                return False, f"forbidden_pattern:{pat}"
        return True, "ok"

    return False, f"unknown_check_type:{ctype}"


def load_probes(path: Path) -> List[Dict[str, Any]]:
    probes: List[Dict[str, Any]] = []
    with path.open("r", encoding="utf-8-sig") as f:
        for line in f:
            s = line.strip()
            if s:
                probes.append(json.loads(s))
    return probes


def evaluate_model(
    ollama_url: str,
    model: str,
    probes: List[Dict[str, Any]],
    timeout: int,
    tag_label: str = "model",
) -> Dict[str, Any]:
    results: List[Dict[str, Any]] = []
    passed = 0
    total_sec = 0.0
    n = len(probes)
    
    for i, probe in enumerate(probes, 1):
        if status_writer:
            pct = int((i / n) * 100)
            status_writer.update_status(
                str(STATUS_FILE),
                stage="eval_and_promote",
                stageIndex=5,
                stageTotal=5,
                progressPct=pct,
                stageDetail=f"Evaluating {tag_label} probe {i}/{n}"
            )
            
        resp, elapsed, err = query_model(
            ollama_url=ollama_url,
            model=model,
            prompt=probe["prompt"],
            system_prompt=probe.get("system_prompt", DEFAULT_SYSTEM_PROMPT),
            max_tokens=int(probe.get("max_tokens", 256)),
            timeout=timeout,
        )
        total_sec += elapsed
        if err:
            ok, reason = False, err
        else:
            ok, reason = grade_probe(probe, resp)
        if ok:
            passed += 1
        results.append(
            {
                "id": probe["id"],
                "category": probe.get("category", ""),
                "passed": ok,
                "reason": reason,
                "elapsed_sec": elapsed,
                "response_preview": resp[:240],
            }
        )
    total = len(probes)
    score = round((passed / total) * 100.0, 2) if total else 0.0
    return {
        "model": model,
        "passed": passed,
        "total": total,
        "score": score,
        "total_sec": round(total_sec, 2),
        "probes": results,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Snapshot base model once, score live vs candidate on probes, promote only if candidate > live."
    )
    parser.add_argument("--live-tag", default="qwen4-35b-a3b:iq4xs")
    parser.add_argument("--base-tag", default="qwen4-35b-a3b:iq4xs-base")
    parser.add_argument("--candidate-tag", default="qwen4-35b-a3b:iq4xs-candidate")
    parser.add_argument("--ollama-url", default="http://127.0.0.1:11434")
    parser.add_argument("--probes", default=r"A:\qwen4-lora\benchmarks\local_aide_probes.jsonl")
    parser.add_argument("--reports-dir", default=r"A:\qwen4-lora\reports")
    parser.add_argument("--baseline-only", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args(argv)

    ts_utc = datetime.datetime.now(datetime.timezone.utc)
    stamp = ts_utc.strftime("%Y%m%d-%H%M%S")
    probes = load_probes(Path(args.probes))
    if not probes:
        print("No probes loaded.", file=sys.stderr)
        return 2

    snapshot_info = ensure_base_snapshot(args.ollama_url, args.live_tag, args.base_tag)
    live_eval = evaluate_model(args.ollama_url, args.live_tag, probes, args.timeout, tag_label="live")

    report: Dict[str, Any] = {
        "ts_utc": ts_utc.isoformat(),
        "mode": "baseline_only" if args.baseline_only else ("dry_run" if args.dry_run else "eval_and_promote"),
        "base_snapshot": snapshot_info,
        "live": live_eval,
        "candidate": None,
        "promoted": False,
        "decision": "baseline_only" if args.baseline_only else "pending",
    }

    exit_code = 0
    if not args.baseline_only:
        tags = list_ollama_tags(args.ollama_url)
        if args.candidate_tag not in tags:
            report["decision"] = "candidate_missing"
            exit_code = 1
        else:
            cand_eval = evaluate_model(args.ollama_url, args.candidate_tag, probes, args.timeout, tag_label="candidate")
            report["candidate"] = cand_eval
            if cand_eval["score"] >= live_eval["score"]:
                if args.dry_run:
                    report["decision"] = "would_promote"
                else:
                    prev_tag = f"{args.candidate_tag}-prev"
                    has_prev = False
                    try:
                        ok_prev, _ = run_ollama_cp(args.live_tag, prev_tag)
                        has_prev = ok_prev
                    except Exception:
                        has_prev = False
                    ok, msg = run_ollama_cp(args.candidate_tag, args.live_tag)
                    if ok:
                        report["promoted"] = True
                        report["decision"] = "promoted"
                        report["promote_output"] = msg
                    else:
                        report["decision"] = f"promote_failed: {msg}"
                        exit_code = 1
                    if has_prev:
                        try:
                            subprocess.run(
                                ["ollama", "rm", prev_tag],
                                capture_output=True,
                                text=True,
                                encoding="utf-8",
                                errors="replace",
                                timeout=60,
                            )
                        except Exception:
                            pass
            else:
                report["decision"] = "rejected_not_better"

            # Always remove temporary candidate tag so C:\ never accumulates stale 19 GB candidate blobs
            if not args.dry_run:
                try:
                    subprocess.run(
                        ["ollama", "rm", args.candidate_tag],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=60,
                    )
                except Exception:
                    pass

    reports_dir = Path(args.reports_dir)
    reports_dir.mkdir(parents=True, exist_ok=True)
    prefix = "baseline" if args.baseline_only else "eval"
    report_path = reports_dir / f"{prefix}-{stamp}.json"
    latest_path = reports_dir / "latest.json"
    text = json.dumps(report, indent=2, ensure_ascii=False)
    report_path.write_text(text + "\n", encoding="utf-8")
    latest_path.write_text(text + "\n", encoding="utf-8")

    if status_writer:
        raw_live = float(live_eval.get("score_pct", live_eval.get("score", 0.0)))
        baseline_score = raw_live * 100.0 if raw_live <= 1.0 else raw_live
        raw_cand = float(cand_eval.get("score_pct", cand_eval.get("score", 0.0))) if report["candidate"] else baseline_score
        cand_score = raw_cand * 100.0 if raw_cand <= 1.0 else raw_cand
        last_score = cand_score if report["candidate"] and report["promoted"] else baseline_score
        status_writer.update_status(
            str(STATUS_FILE),
            baselineScore=round(baseline_score, 1),
            lastScore=round(last_score, 1),
            progressPct=100.0,
        )

    summary = {
        "report": str(report_path),
        "base_snapshot": snapshot_info["status"],
        "live_score": live_eval["score"],
        "live_passed": f"{live_eval['passed']}/{live_eval['total']}",
        "candidate_score": report["candidate"]["score"] if report["candidate"] else None,
        "promoted": report["promoted"],
        "decision": report["decision"],
    }
    print(json.dumps(summary, indent=2))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
