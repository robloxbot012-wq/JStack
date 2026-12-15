#!/usr/bin/env python3
"""
Atomic status writer for training pipeline.
Provides read_status, update_status, append_loss, append_log_line.
All writes are atomic via temp file + os.replace with UTF-8 no BOM.
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

# Default status keys as specified
DEFAULT_STATUS_KEYS = [
    "state", "stage", "stageDetail", "stageIndex", "stageTotal",
    "startedUtc", "updatedUtc", "elapsedSec", "etaSec",
    "step", "totalSteps", "epoch", "totalEpochs", "progressPct",
    "loss", "startLoss", "bestLoss", "evalLoss", "learningRate", "gradNorm",
    "trainTokensPerSec", "samplesPerSec",
    "lossHistory", "evalLossHistory",
    "datasetRows", "holdoutRows",
    "adapterVersion", "baseModelLabel", "loraConfigSummary",
    "downloadGb", "downloadTotalGb",
    "baselineScore", "lastScore", "lastResult", "activeVersion",
    "pid", "logTail"
]


def _ensure_parent(path: Path) -> None:
    """Ensure parent directory exists."""
    path.parent.mkdir(parents=True, exist_ok=True)


def _atomic_write(path: Path, data: str) -> None:
    """Write data atomically via temp file + os.replace with Windows share retry."""
    _ensure_parent(path)
    fd, tmp_path = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(data)
        for attempt in range(8):
            try:
                os.replace(tmp_path, str(path))
                return
            except PermissionError:
                if attempt == 7:
                    raise
                time.sleep(0.05)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def read_status(path: str) -> Dict[str, Any]:
    """Read status JSON from path. Returns empty dict if not found."""
    p = Path(path)
    if not p.exists():
        return {}
    try:
        with p.open("r", encoding="utf-8-sig") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return {}


def update_status(path: str, **fields: Any) -> Dict[str, Any]:
    """
    Update status file with given fields. Preserves existing fields.
    Sets updatedUtc automatically. Returns the updated status dict.
    """
    p = Path(path)
    current = read_status(path)
    
    # Merge fields
    for k, v in fields.items():
        current[k] = v
    
    # Set updatedUtc
    current["updatedUtc"] = datetime.now(timezone.utc).isoformat()
    
    # Write atomically
    _atomic_write(p, json.dumps(current, ensure_ascii=False, indent=2))
    return current


def append_loss(path: str, loss: float, eval_loss: Optional[float] = None) -> Dict[str, Any]:
    """
    Append loss (and optional eval_loss) to lossHistory/evalLossHistory.
    Clamps to last 120 entries. Updates current loss/evalLoss fields.
    """
    p = Path(path)
    current = read_status(path)
    
    # Update lossHistory
    val = float(loss)
    history: List[float] = list(current.get("lossHistory") or [])
    history.append(val)
    if len(history) > 120:
        history = history[-120:]
    current["lossHistory"] = history
    current["loss"] = val
    if current.get("startLoss") is None:
        current["startLoss"] = val
    prev_best = current.get("bestLoss")
    if prev_best is None or val < float(prev_best):
        current["bestLoss"] = val
    
    # Update evalLossHistory if provided
    if eval_loss is not None:
        eval_history: List[float] = current.get("evalLossHistory", [])
        eval_history.append(float(eval_loss))
        if len(eval_history) > 120:
            eval_history = eval_history[-120:]
        current["evalLossHistory"] = eval_history
        current["evalLoss"] = float(eval_loss)
    
    # Set updatedUtc
    current["updatedUtc"] = datetime.now(timezone.utc).isoformat()
    
    _atomic_write(p, json.dumps(current, ensure_ascii=False, indent=2))
    return current


def append_log_line(path: str, line: str, max_lines: int = 16) -> Dict[str, Any]:
    """
    Append a log line to logTail. Clamps to last max_lines (default 16).
    """
    p = Path(path)
    current = read_status(path)
    
    log_tail: List[str] = current.get("logTail", [])
    log_tail.append(line)
    if len(log_tail) > max_lines:
        log_tail = log_tail[-max_lines:]
    current["logTail"] = log_tail
    
    # Set updatedUtc
    current["updatedUtc"] = datetime.now(timezone.utc).isoformat()
    
    _atomic_write(p, json.dumps(current, ensure_ascii=False, indent=2))
    return current