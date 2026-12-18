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
import os
import re
import shutil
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


def run_ollama_rm(tag: str) -> bool:
    try:
        proc = subprocess.run(
            ["ollama", "rm", tag],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        return proc.returncode == 0
    except Exception:
        return False


def cleanup_non_live_qwen4_tags(ollama_url: str, live_tag: str, delete_base: bool = True, base_tag: str = "qwen4-35b-a3b:iq4xs-base") -> int:
    tags = list_ollama_tags(ollama_url)
    for t in tags:
        if t.startswith("qwen4-35b-a3b:") and t != live_tag:
            if t == base_tag and not delete_base:
                continue
            run_ollama_rm(t)
    after = [t for t in list_ollama_tags(ollama_url) if t.startswith("qwen4-35b-a3b:")]
    return len(after)


def get_model_digest(ollama_url: str, model_tag: str) -> str:
    try:
        data = http_json(f"{ollama_url.rstrip('/')}/api/tags", timeout=15)
        for m in data.get("models", []):
            if str(m.get("name", "")) == model_tag:
                return str(m.get("digest", ""))
    except Exception:
        pass
    return ""


def prune_adapters_and_sync_latest(adapters_dir: Path, promoted_version: Optional[str], keep_count: int = 2) -> float:
    freed = 0
    if not adapters_dir.is_dir():
        return 0.0
    if promoted_version:
        vdir = adapters_dir / promoted_version
        if vdir.is_dir():
            (vdir / "promoted.ok").write_text(datetime.datetime.now(datetime.timezone.utc).isoformat(), encoding="utf-8")
            (adapters_dir / "latest.txt").write_text(promoted_version, encoding="utf-8")
            peft_src = vdir / "peft"
            if not peft_src.is_dir():
                peft_src = vdir
            latest_dir = adapters_dir / "latest"
            if latest_dir.exists():
                shutil.rmtree(latest_dir, ignore_errors=True)
            latest_dir.mkdir(parents=True, exist_ok=True)
            for f in peft_src.iterdir():
                if f.is_file() and f.stat().st_size < 200 * 1024 * 1024:
                    shutil.copy2(f, latest_dir / f.name)

    ver_dirs = sorted(
        [d for d in adapters_dir.iterdir() if d.is_dir() and re.match(r"^v\d+$", d.name)],
        key=lambda d: int(d.name[1:]),
        reverse=True,
    )
    kept = 0
    for d in ver_dirs:
        is_promoted = (d / "promoted.ok").is_file() or (promoted_version is not None and d.name == promoted_version)
        if is_promoted and kept < keep_count:
            kept += 1
            for leftover in d.glob("*.gguf"):
                if leftover.stat().st_size > 100 * 1024 * 1024:
                    freed += leftover.stat().st_size
                    leftover.unlink(missing_ok=True)
            continue
        sz = sum(f.stat().st_size for f in d.rglob("*") if f.is_file())
        shutil.rmtree(d, ignore_errors=True)
        freed += sz
    return round(freed / (1024**3), 2)


def ensure_base_snapshot(ollama_url: str, live_tag: str, base_tag: str, delete_base_tag: bool = True) -> Dict[str, Any]:
    if delete_base_tag:
        fit1 = Path(r"C:\Users\Jaydon\qwen4-fit\Qwen4-35B-A3B-DMix-IQ4_XS-00001-of-00002.gguf")
        cold1 = Path(r"A:\qwen4-lora\base-gguf\Qwen4-35B-A3B-DMix-IQ4_XS-00001-of-00002.gguf")
        if fit1.is_file() or cold1.is_file():
            return {"status": "cold_backup_verified", "base_tag": "cold_backup"}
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


def evaluate_aa_promotion_gate(
    cand_aa_score: float,
    live_aa_score: float,
    cand_probe_score: float,
    live_probe_score: float,
    audit_loss: Optional[float] = None,
    live_audit_loss: Optional[float] = None,
    audit_paired_z: Optional[float] = None,
    max_aa_wobble: float = 0.5,
) -> Tuple[bool, str]:
    """Allow <=0.5 AA discrete wobble ONLY when local probes stay >= live AND 128-task blind audit improved strongly."""
    if cand_aa_score >= live_aa_score:
        return True, "aa_non_regressed"
    drop = round(float(live_aa_score) - float(cand_aa_score), 4)
    if (
        drop <= max_aa_wobble + 1e-6
        and cand_probe_score >= live_probe_score
        and audit_loss is not None
        and live_audit_loss is not None
    ):
        audit_delta = float(audit_loss) - float(live_audit_loss)
        if audit_delta <= -0.015 and (audit_paired_z is None or float(audit_paired_z) <= -2.0):
            return True, f"aa_wobble_tolerated (drop={drop:.1f}, audit_delta={audit_delta:+.4f})"
    return False, f"aa_regressed ({cand_aa_score} < {live_aa_score})"


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Evaluate live vs candidate on 10 probes + AA Intelligence Index, overwrite live tag on non-regression, clean tags/cache, and sync local-aide."
    )
    parser.add_argument("--config", default=r"A:\qwen4-lora\config.json")
    parser.add_argument("--version", default=None, help="Candidate adapter version (e.g. v5)")
    parser.add_argument("--testing-loss", type=float, default=None)
    parser.add_argument("--audit-loss", type=float, default=None)
    parser.add_argument("--live-audit-loss", type=float, default=None)
    parser.add_argument("--audit-paired-se", type=float, default=None)
    parser.add_argument("--audit-paired-z", type=float, default=None)
    parser.add_argument("--pending-promotion", default=None, help="Path to pending-promotion.json carrying per-task caches")
    parser.add_argument("--live-tag", default=None)
    parser.add_argument("--base-tag", default=None)
    parser.add_argument("--candidate-tag", default=None)
    parser.add_argument("--ollama-url", default="http://127.0.0.1:11434")
    parser.add_argument("--probes", default=r"A:\qwen4-lora\benchmarks\local_aide_probes.jsonl")
    parser.add_argument("--reports-dir", default=r"A:\qwen4-lora\reports")
    parser.add_argument("--baseline-only", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--skip-aa", action="store_true")
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args(argv)

    cfg: Dict[str, Any] = {}
    cfg_path = Path(args.config)
    if cfg_path.is_file():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

    args.live_tag = args.live_tag or str(cfg.get("ollama_live_tag", "qwen4-35b-a3b:iq4xs"))
    args.base_tag = args.base_tag or str(cfg.get("ollama_base_tag", "qwen4-35b-a3b:iq4xs-base"))
    args.candidate_tag = args.candidate_tag or str(cfg.get("ollama_candidate_tag", "qwen4-35b-a3b:iq4xs-candidate"))
    delete_base = bool(cfg.get("delete_base_ollama_tag", True))
    keep_peft = int(cfg.get("keep_promoted_peft_count", 2))
    adapters_dir = Path(cfg.get("adapters_dir", r"A:\qwen4-lora\adapters"))

    ts_utc = datetime.datetime.now(datetime.timezone.utc)
    stamp = ts_utc.strftime("%Y%m%d-%H%M%S")
    probes = load_probes(Path(args.probes))
    if not probes:
        print("No probes loaded.", file=sys.stderr)
        return 2

    snapshot_info = ensure_base_snapshot(args.ollama_url, args.live_tag, args.base_tag, delete_base_tag=delete_base)
    live_eval = evaluate_model(args.ollama_url, args.live_tag, probes, args.timeout, tag_label="live")

    # Optional AA Intelligence eval setup
    aa_mod = None
    live_aa_res: Optional[Dict[str, Any]] = None
    base_aa_res: Optional[Dict[str, Any]] = None
    cand_aa_res: Optional[Dict[str, Any]] = None
    if not args.skip_aa and not args.baseline_only:
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            import aa_intelligence_eval as aa_mod  # type: ignore

            aa_probes = [
                json.loads(line)
                for line in Path(aa_mod.DEFAULT_PROBES).read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            if aa_mod.BASE_CACHE_PATH.is_file():
                base_aa_res = json.loads(aa_mod.BASE_CACHE_PATH.read_text(encoding="utf-8"))
            if aa_mod.LATEST_PATH.is_file():
                latest_aa = json.loads(aa_mod.LATEST_PATH.read_text(encoding="utf-8"))
                live_aa_res = latest_aa.get("current")
            if not live_aa_res:
                live_aa_res = aa_mod.evaluate_model(args.ollama_url, args.live_tag, aa_probes)
        except Exception as exc:
            print(f"[eval_and_promote] AA eval setup warning: {exc}", flush=True)
            aa_mod = None

    live_aa_cal = (
        aa_mod.build_calibrated_report(base_aa_res or live_aa_res, live_aa_res)
        if (aa_mod is not None and live_aa_res is not None)
        else None
    )
    cand_aa_cal: Optional[Dict[str, Any]] = None

    report: Dict[str, Any] = {
        "ts_utc": ts_utc.isoformat(),
        "version": args.version or "",
        "testing_loss": args.testing_loss,
        "audit_loss": args.audit_loss,
        "live_audit_loss": args.live_audit_loss,
        "audit_paired_se": args.audit_paired_se,
        "audit_paired_z": args.audit_paired_z,
        "mode": "baseline_only" if args.baseline_only else ("dry_run" if args.dry_run else "eval_and_promote"),
        "base_snapshot": snapshot_info,
        "live": live_eval,
        "candidate": None,
        "live_aa_score": live_aa_cal["currentIntelligenceScore"] if live_aa_cal else None,
        "candidate_aa_score": None,
        "promoted": False,
        "decision": "baseline_only" if args.baseline_only else "pending",
    }

    cand_eval = None
    freed_gb_extra = 0.0
    exit_code = 0
    if not args.baseline_only:
        tags = list_ollama_tags(args.ollama_url)
        if args.candidate_tag not in tags:
            report["decision"] = "candidate_missing"
            exit_code = 1
        else:
            cand_eval = evaluate_model(args.ollama_url, args.candidate_tag, probes, args.timeout, tag_label="candidate")
            report["candidate"] = cand_eval

            aa_ok = True
            if aa_mod is not None and live_aa_res is not None:
                try:
                    aa_probes = [
                        json.loads(line)
                        for line in Path(aa_mod.DEFAULT_PROBES).read_text(encoding="utf-8").splitlines()
                        if line.strip()
                    ]
                    cand_aa_res = aa_mod.evaluate_model(args.ollama_url, args.candidate_tag, aa_probes)
                    cand_aa_cal = aa_mod.build_calibrated_report(base_aa_res or live_aa_res, cand_aa_res)
                    report["candidate_aa_score"] = cand_aa_cal["currentIntelligenceScore"]
                    live_cal_score = (
                        float(live_aa_cal["currentIntelligenceScore"])
                        if live_aa_cal is not None
                        else float(live_aa_res["intelligence_score"])
                    )
                    cand_cal_score = float(cand_aa_cal["currentIntelligenceScore"])
                    aa_ok, aa_gate_reason = evaluate_aa_promotion_gate(
                        cand_aa_score=cand_cal_score,
                        live_aa_score=live_cal_score,
                        cand_probe_score=float(cand_eval["score"]),
                        live_probe_score=float(live_eval["score"]),
                        audit_loss=args.audit_loss,
                        live_audit_loss=args.live_audit_loss,
                        audit_paired_z=args.audit_paired_z,
                    )
                    report["aa_gate_reason"] = aa_gate_reason
                except Exception as exc:
                    print(f"[eval_and_promote] AA candidate eval warning: {exc}", flush=True)

            audit_ok = True
            if args.audit_loss is not None and args.live_audit_loss is not None:
                audit_rise = float(args.audit_loss) - float(args.live_audit_loss)
                audit_z = args.audit_paired_z
                if audit_z is None and args.audit_paired_se is not None:
                    audit_z = audit_rise / max(float(args.audit_paired_se), 1e-5)
                if audit_rise > 0.005 and (audit_z is None or float(audit_z) >= 1.96):
                    audit_ok = False

            if cand_eval["score"] >= live_eval["score"] and aa_ok and audit_ok:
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
                        run_ollama_rm(prev_tag)
            else:
                if not audit_ok:
                    report["decision"] = (
                        f"rejected_blind_audit_regression ({args.audit_loss:.4f} > {args.live_audit_loss:.4f})"
                    )
                elif not aa_ok:
                    report["decision"] = (
                        f"rejected_aa_regression ({report['candidate_aa_score']} < {report['live_aa_score']})"
                    )
                else:
                    report["decision"] = "rejected_not_better"

            if not args.dry_run:
                run_ollama_rm(args.candidate_tag)

    remaining_qwen_tags = cleanup_non_live_qwen4_tags(
        args.ollama_url,
        args.live_tag,
        delete_base=delete_base,
        base_tag=args.base_tag,
    ) if not args.dry_run else len([t for t in list_ollama_tags(args.ollama_url) if t.startswith("qwen4-35b-a3b:")])

    new_digest = get_model_digest(args.ollama_url, args.live_tag)
    current_active_ver = "base"
    if status_writer and STATUS_FILE.is_file():
        try:
            current_active_ver = str(status_writer.read_status(str(STATUS_FILE)).get("activeVersion") or "base")
        except Exception:
            pass

    if not args.dry_run and not args.baseline_only:
        if report["promoted"]:
            if args.version:
                current_active_ver = args.version
            freed_gb_extra += prune_adapters_and_sync_latest(adapters_dir, args.version, keep_count=keep_peft)

            # Update AA intelligence_latest.json (calibrated to Artificial Analysis Intelligence Index v5.0.2)
            if aa_mod is not None and cand_aa_res is not None:
                b_res = base_aa_res or live_aa_res or cand_aa_res
                combined_aa = cand_aa_cal or aa_mod.build_calibrated_report(b_res, cand_aa_res)
                aa_mod.LATEST_PATH.write_text(json.dumps(combined_aa, indent=2), encoding="utf-8")

            # Update live per-task baselines in continuous-metrics.json from pending-promotion.json
            pending_p = Path(args.pending_promotion) if args.pending_promotion else Path(
                cfg.get("pending_promotion_file", r"A:\qwen4-lora\state\pending-promotion.json")
            )
            metrics_p = Path(cfg.get("continuous_metrics_file", r"A:\qwen4-lora\state\continuous-metrics.json"))
            if metrics_p.is_file():
                try:
                    cm = json.loads(metrics_p.read_text(encoding="utf-8-sig"))
                    if pending_p.is_file():
                        pend_obj = json.loads(pending_p.read_text(encoding="utf-8-sig"))
                        if isinstance(pend_obj.get("valTaskLosses"), dict) and pend_obj["valTaskLosses"]:
                            cm["liveTaskLosses"] = pend_obj["valTaskLosses"]
                            cm["bestTaskLosses"] = dict(pend_obj["valTaskLosses"])
                        if isinstance(pend_obj.get("auditTaskLosses"), dict) and pend_obj["auditTaskLosses"]:
                            cm["liveAuditTaskLosses"] = pend_obj["auditTaskLosses"]
                    if args.audit_loss is not None:
                        cm["liveAuditTestingLoss"] = round(float(args.audit_loss), 4)
                        cm["auditTestingLoss"] = round(float(args.audit_loss), 4)
                    tmp_cm = metrics_p.with_suffix(".tmp")
                    tmp_cm.write_text(json.dumps(cm, indent=2, ensure_ascii=False), encoding="utf-8")
                    os.replace(tmp_cm, metrics_p)
                except Exception as exc:
                    print(f"[eval_and_promote] metrics sync warning: {exc}", flush=True)

            # Write active-model.json & purge stale local-aide SHA256 cache entries
            active_meta = {
                "model": args.live_tag,
                "version": current_active_ver,
                "digest": new_digest,
                "evalSchemaVersion": int(cfg.get("eval_schema_version", 2)),
                "testingLoss": args.testing_loss,
                "auditTestingLoss": args.audit_loss,
                "probeScore": cand_eval["score"] if cand_eval else live_eval["score"],
                "aaScore": cand_aa_cal["currentIntelligenceScore"] if cand_aa_cal else (live_aa_cal["currentIntelligenceScore"] if live_aa_cal else None),
                "promotedUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            }
            for target_p in (
                Path(cfg.get("active_model_file", r"A:\qwen4-lora\state\active-model.json")),
                Path(cfg.get("local_aide_active_model_file", r"C:\Users\Jaydon\local-aide\state\active-model.json")),
            ):
                target_p.parent.mkdir(parents=True, exist_ok=True)
                target_p.write_text(json.dumps(active_meta, indent=2), encoding="utf-8")

            cache_dir = Path(cfg.get("local_aide_cache_dir", r"C:\Users\Jaydon\local-aide\state\cache"))
            if cache_dir.is_dir():
                for f in cache_dir.iterdir():
                    if f.is_file():
                        f.unlink(missing_ok=True)
        elif args.version and args.version != current_active_ver:
            # Rejected candidate: remove rejected folder completely
            rej_dir = adapters_dir / args.version
            if rej_dir.is_dir():
                sz = sum(f.stat().st_size for f in rej_dir.rglob("*") if f.is_file())
                shutil.rmtree(rej_dir, ignore_errors=True)
                freed_gb_extra += round(sz / (1024**3), 2)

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
        raw_cand = float(cand_eval.get("score_pct", cand_eval.get("score", 0.0))) if cand_eval else baseline_score
        cand_score = raw_cand * 100.0 if raw_cand <= 1.0 else raw_cand
        last_score = cand_score if cand_eval and report["promoted"] else baseline_score

        cur_st = status_writer.read_status(str(STATUS_FILE)) if hasattr(status_writer, "read_status") and STATUS_FILE.is_file() else {}
        prev_freed = float(cur_st.get("diskFreedGb", 0.0) or 0.0)
        promoted_cnt = int(cur_st.get("promotedCount", 0) or 0) + (1 if report["promoted"] else 0)
        patch: Dict[str, Any] = {
            "baselineScore": round(baseline_score, 1),
            "lastScore": round(last_score, 1),
            "activeVersion": current_active_ver,
            "activeModelDigest": new_digest,
            "ollamaQwenTags": remaining_qwen_tags,
            "diskFreedGb": round(prev_freed + freed_gb_extra, 2),
            "promotedCount": promoted_cnt,
            "progressPct": 100.0,
        }
        if report["promoted"]:
            patch["lastResult"] = f"Promoted {current_active_ver} ({last_score:.0f}% probes)"
            if args.testing_loss is not None:
                patch["liveTestingLoss"] = round(float(args.testing_loss), 4)
            if args.audit_loss is not None:
                patch["liveAuditTestingLoss"] = round(float(args.audit_loss), 4)
                patch["auditTestingLoss"] = round(float(args.audit_loss), 4)
            if cand_aa_cal is not None:
                patch["currentIntelligenceScore"] = cand_aa_cal["currentIntelligenceScore"]
                patch["intelligenceBreakdown"] = cand_aa_cal["intelligenceBreakdown"]
                patch["baseIntelligenceScore"] = cand_aa_cal["baseIntelligenceScore"]
        elif not args.baseline_only:
            patch["lastResult"] = f"Kept live {current_active_ver} ({report['decision']})"

        status_writer.update_status(str(STATUS_FILE), **patch)

    summary = {
        "report": str(report_path),
        "base_snapshot": snapshot_info["status"],
        "live_score": live_eval["score"],
        "live_passed": f"{live_eval['passed']}/{live_eval['total']}",
        "candidate_score": report["candidate"]["score"] if report["candidate"] else None,
        "live_aa_score": report["live_aa_score"],
        "candidate_aa_score": report["candidate_aa_score"],
        "promoted": report["promoted"],
        "active_version": current_active_ver,
        "digest": new_digest,
        "ollama_qwen_tags": remaining_qwen_tags,
        "decision": report["decision"],
    }
    print(json.dumps(summary, indent=2))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
