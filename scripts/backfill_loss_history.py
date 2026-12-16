import glob, json, os, re
from datetime import datetime, timezone, timedelta

LOG_DIR = r"A:\qwen4-lora\logs"
STATE_FILE = r"A:\qwen4-lora\state\loss-history.json"
LOSS_RE = re.compile(r"['\"]loss['\"]:\s*['\"]?([\d.]+)['\"]?")
ROUND_TEST_RE = re.compile(r"Testing Loss:\s*[\d.]+\s*->\s*([\d.]+)", re.I)
TEST_RE = re.compile(r"(?:Baseline frozen Testing Loss|eval_loss|testing_loss|Testing Loss)[\s:=]+['\"]?([\d.]+)['\"]?", re.I)
AA_RE = re.compile(r"(?:AA Intelligence|intelligenceScore|candidate_aa|aaScore)[^\d]{1,20}(\d+(?:\.\d+)?)", re.I)
VER_RE = re.compile(r"\b(v\d+)\b")
TZ_CN = timezone(timedelta(hours=8))

state = {"schemaVersion": 1, "updatedUtc": "", "sessions": []}
if os.path.isfile(STATE_FILE):
    with open(STATE_FILE, "r", encoding="utf-8") as f:
        state = json.load(f)

existing = state.get("sessions", [])

def is_dup(train_list, started_utc):
    for s in existing:
        if started_utc and s.get("startedUtc", "")[:16] == started_utc[:16]:
            return True
        st = s.get("trainLosses") or []
        if len(train_list) >= 3 and len(st) >= 3 and all(abs(train_list[i] - st[i]) < 1e-3 for i in range(3)):
            return True
    return False

added = 0
for path in sorted(glob.glob(os.path.join(LOG_DIR, "train-*.log"))):
    train_losses, test_losses, test_steps = [], [], []
    started_utc, updated_utc = "", ""
    promoted, version, aa_score = False, "", None
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            m_ts = re.search(r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})", line)
            if m_ts:
                dt = datetime.strptime(m_ts.group(1), "%Y-%m-%d %H:%M:%S").replace(tzinfo=TZ_CN).astimezone(timezone.utc)
                iso = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
                if not started_utc:
                    started_utc = iso
                updated_utc = iso
            m_l = LOSS_RE.search(line)
            if m_l:
                v = float(m_l.group(1))
                if 0 < v < 50:
                    train_losses.append(round(v, 5))
            m_rt = ROUND_TEST_RE.search(line)
            m_t = m_rt if m_rt else TEST_RE.search(line)
            if m_t:
                v = float(m_t.group(1))
                if 0 < v < 50:
                    if not test_losses or abs(test_losses[-1] - round(v, 5)) > 1e-5:
                        test_losses.append(round(v, 5))
                        test_steps.append(max(0, len(train_losses) - 1))
            if "PROMOTED" in line.upper() or "state=promoted" in line.lower() or "Overwrote live" in line:
                promoted = True
                m_v = VER_RE.search(line)
                if m_v:
                    version = m_v.group(1)
            m_aa = AA_RE.search(line)
            if m_aa:
                val = float(m_aa.group(1))
                if 10 <= val <= 100:
                    aa_score = round(val, 1)
    if len(train_losses) < 4:
        continue
    if is_dup(train_losses, started_utc):
        continue
    base = os.path.splitext(os.path.basename(path))[0]
    existing.append({
        "sessionId": started_utc or base,
        "startedUtc": started_utc or base,
        "updatedUtc": updated_utc or started_utc or base,
        "version": version or base[-6:],
        "loraConfig": "backfilled",
        "round": max(1, len(test_losses)),
        "promoted": promoted,
        "aaScore": aa_score,
        "trainLosses": train_losses,
        "testLosses": test_losses,
        "testStepIndices": test_steps,
    })
    added += 1

existing.sort(key=lambda s: s.get("startedUtc", ""))
state["sessions"] = existing
state["updatedUtc"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
tmp = STATE_FILE + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(state, f, indent=2)
os.replace(tmp, STATE_FILE)
print(f"BACKFILL_OK added={added} total_sessions={len(existing)}")
for s in existing:
    print(f"  session={s['sessionId']} ver={s.get('version')} promoted={s.get('promoted')} aa={s.get('aaScore')} train={len(s.get('trainLosses',[]))} test={len(s.get('testLosses',[]))}")
