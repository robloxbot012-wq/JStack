from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

JSTACK_ROOT = Path(__file__).resolve().parents[1]


def _remove_path(p: Path) -> None:
    if not p.exists() and not p.is_symlink():
        return
    if p.is_symlink() or (os.name == "nt" and p.is_dir() and os.path.isjunction(p)):
        p.rmdir() if p.is_dir() else p.unlink()
    elif p.is_dir():
        shutil.rmtree(p)
    else:
        p.unlink()


def _link_dir(src: Path, dst: Path) -> str:
    _remove_path(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        res = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(dst), str(src)],
            capture_output=True,
            text=True,
        )
        if res.returncode == 0:
            return "junction"
        shutil.copytree(src, dst)
        return "copy"
    os.symlink(src, dst, target_is_directory=True)
    return "symlink"


def cursor_skills_dir(croot: Path) -> Path:
    """Folder this Cursor loads.

    Desktop Cursor loads user skills from ~/.cursor/skills.
    Cursor cloud / Grok loads ~/.cursor/skills-cursor and does not create
    ~/.cursor/skills or hooks.json. Write there only for that layout.
    JSTACK_CURSOR_SKILLS_DIR overrides the choice.
    """
    override = os.environ.get("JSTACK_CURSOR_SKILLS_DIR")
    if override:
        return Path(override).expanduser()
    builtin = croot / "skills-cursor"
    user = croot / "skills"
    cloud_layout = builtin.is_dir() and not user.exists() and not (croot / "hooks.json").exists()
    if cloud_layout:
        return builtin
    return user


def _optional_json_object(path: Path) -> bool | None:
    if not path.exists():
        return None
    return isinstance(json.loads(path.read_text(encoding="utf-8")), dict)


def install_cursor(home_dir: Path | None = None) -> dict:
    home = home_dir or Path.home()
    croot = home / ".cursor"
    croot.mkdir(parents=True, exist_ok=True)

    # 1. Register JStack as native Cursor local plugin (~/.cursor/plugins/local/jstack)
    local_plugin = croot / "plugins" / "local" / "jstack"
    plugin_mode = _link_dir(JSTACK_ROOT, local_plugin)

    # 2. Switch the loaded skills folder over to JStack.
    # Desktop: ~/.cursor/skills. Cursor cloud / Grok: ~/.cursor/skills-cursor.
    # Preserve skills managed by bundled engines (e.g. auto-graphify installed by `graphify auto install`).
    preserved_external = {"auto-graphify"}
    cskills = cursor_skills_dir(croot)
    cskills.mkdir(parents=True, exist_ok=True)
    jstack_skills = sorted(
        d for d in (JSTACK_ROOT / "skills").iterdir() if d.is_dir() and (d / "SKILL.md").is_file()
    )
    jstack_names = {d.name for d in jstack_skills}

    removed_loose: list[str] = []
    for existing in list(cskills.iterdir()):
        if existing.name not in jstack_names and existing.name not in preserved_external:
            _remove_path(existing)
            removed_loose.append(existing.name)

    linked_skills = 0
    for sk_dir in jstack_skills:
        _link_dir(sk_dir, cskills / sk_dir.name)
        linked_skills += 1

    # 3. Sync JStack rules -> ~/.cursor/rules/
    crules = croot / "rules"
    crules.mkdir(parents=True, exist_ok=True)
    synced_rules: list[str] = []
    for rf in sorted((JSTACK_ROOT / "rules").glob("*.mdc")):
        shutil.copy2(rf, crules / rf.name)
        synced_rules.append(rf.name)

    # 4. Sync JStack agents -> ~/.cursor/agents/
    cagents = croot / "agents"
    cagents.mkdir(parents=True, exist_ok=True)
    synced_agents: list[str] = []
    for af in sorted((JSTACK_ROOT / "agents").glob("*.md")):
        shutil.copy2(af, cagents / af.name)
        synced_agents.append(af.name)

    return {
        "jstack_root": str(JSTACK_ROOT),
        "cursor_local_plugin": str(local_plugin),
        "plugin_link_mode": plugin_mode,
        "skills_dir": str(cskills),
        "skills_linked": linked_skills,
        "removed_loose_skills": removed_loose,
        "rules_synced": synced_rules,
        "agents_synced": synced_agents,
    }


def verify_cursor(home_dir: Path | None = None) -> dict:
    home = home_dir or Path.home()
    croot = home / ".cursor"
    cskills = cursor_skills_dir(croot)
    expected_skills = sorted(
        d.name for d in (JSTACK_ROOT / "skills").iterdir() if d.is_dir() and (d / "SKILL.md").is_file()
    )
    actual_skills = sorted(
        d.name for d in cskills.iterdir() if d.is_dir() and (d / "SKILL.md").is_file()
    )
    missing = sorted(set(expected_skills) - set(actual_skills))
    plugin_manifest = croot / "plugins" / "local" / "jstack" / ".cursor-plugin" / "plugin.json"
    # Cloud Grok has no hooks runtime. Absent files are fine. A file that exists must be a JSON object.
    hooks_state = _optional_json_object(croot / "hooks.json")
    mcp_state = _optional_json_object(croot / "mcp.json")

    assert not missing, f"Missing Cursor skills: {missing}"
    assert plugin_manifest.is_file(), f"Missing plugin manifest: {plugin_manifest}"
    assert hooks_state is not False, "hooks.json is not a JSON object"
    assert mcp_state is not False, "mcp.json is not a JSON object"
    return {
        "verified": True,
        "skills_dir": str(cskills),
        "skills_count": len(actual_skills),
        "plugin_manifest_ok": True,
        "hooks_json_ok": hooks_state is not False,
        "hooks_json_present": hooks_state is not None,
        "mcp_json_ok": mcp_state is not False,
        "mcp_json_present": mcp_state is not None,
        "rules": sorted(f.name for f in (croot / "rules").glob("*.mdc")),
        "agents": sorted(f.name for f in (croot / "agents").glob("*.md")),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Install and switch Cursor over to JStack.")
    parser.add_argument("--verify", action="store_true", help="Verify installation after syncing.")
    args = parser.parse_args()
    res = install_cursor()
    print(json.dumps(res, indent=2))
    if args.verify:
        ver = verify_cursor()
        print(json.dumps(ver, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
