#!/usr/bin/env python3
"""List and invoke Antigravity skills from a Cursor cloud session.

A skill is ``skills/<name>/SKILL.md`` with YAML frontmatter. Antigravity
resolves it by the frontmatter ``name``. Discovery follows the order in
``agy-customizations``: workspace ``.agents`` / ``.agent`` / ``_agents`` /
``_agent`` (walking up to the git root), ``skills.json`` and ``plugins.json``
entries, ``~/.gemini/config``, then builtin skills mounted from
``~/.gemini/antigravity/builtin/skills``.

``invoke`` prints that file and names the Cursor tool that stands in for
``ask_question``, ``update_steps``, ``invoke_subagent``, and
``ArtifactMetadata``. ``run`` executes a script inside the skill directory.
Neither command starts the Antigravity IDE. This script does not copy skills
into ``skills-cursor``.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

RUNTIME_NOTE = (
    "This VM has no Antigravity IDE process. "
    "This chat has AskQuestion, TodoWrite, and Task. "
    "ask_question maps to AskQuestion, update_steps maps to TodoWrite, "
    "and invoke_subagent maps to Task. "
    "ArtifactMetadata is a file write. Plan and walkthrough go under .jstack/. "
    "invoke prints the skill file for this chat to follow. "
    "run executes a script inside the skill directory when that file is on this machine."
)

PC_INSTALL = (
    "Antigravity on the PC loads 20 builtin skills from "
    "C:\\Users\\Jaydon\\.gemini\\antigravity\\builtin\\skills, "
    "plugin directories under C:\\Users\\Jaydon\\.gemini\\config\\plugins "
    "(pstack 0.15.51, migrated-settings with apple-design and local-aide, "
    "prompt-translator, auto-graphify), "
    "the global skill C:\\Users\\Jaydon\\.gemini\\config\\skills\\newproject\\SKILL.md, "
    "and C:\\Users\\Jaydon\\.agents\\skills\\rea\\SKILL.md. "
    "JStack at C:\\Users\\Jaydon\\.gemini\\antigravity\\scratch\\JStack has 64 skills "
    "and no Antigravity installer, so Antigravity is still on those older plugin copies."
)

# Lower rank wins. Workspace distance is added on top of the base.
RANK_WORKSPACE = 0
RANK_EXPLICIT = 40
RANK_MANIFEST = 50
RANK_GLOBAL = 60
RANK_PLUGIN = 70
RANK_USER_AGENTS = 80
RANK_BUILTIN = 90
RANK_CONTRIB = 95
RANK_CHECKOUT = 200
RANK_WORKFLOW_BIAS = 1

AGENT_DIR_NAMES = (".agents", ".agent", "_agents", "_agent")
CURSOR_TOOL_MAP = (
    ("ask_question", "AskQuestion"),
    ("update_steps", "TodoWrite"),
    ("invoke_subagent", "Task"),
)
MAX_SKILL_BYTES = 1_000_000
REPO_ROOT = Path(__file__).resolve().parents[1]


class SkillError(Exception):
    def __init__(self, message: str, code: int) -> None:
        super().__init__(message)
        self.code = code


_FRONTMATTER = re.compile(r"---\r?\n(.*?)\r?\n---(?:\r?\n|\Z)(.*)\Z", re.DOTALL)


def parse_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    """Return ``(mapping, instructions)`` for an Antigravity skill or workflow file."""
    text = text.lstrip("\ufeff")
    match = _FRONTMATTER.match(text)
    if match is None:
        raise ValueError("missing frontmatter")
    meta = _parse_yaml_subset(match.group(1).splitlines())
    return meta, match.group(2)


def _parse_yaml_subset(lines: list[str]) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    idx = 0
    while idx < len(lines):
        line = lines[idx]
        if not line.strip() or line.lstrip().startswith("#"):
            idx += 1
            continue
        if line.startswith((" ", "\t")):
            idx += 1
            continue
        if ":" not in line:
            raise ValueError(f"expected key: value, got {line!r}")
        key, raw = line.split(":", 1)
        key = key.strip()
        if not key:
            raise ValueError("empty frontmatter key")
        raw = raw.strip()
        if raw in {"|", ">", "|-", ">-", "|+", ">+"}:
            block, idx = _read_block(lines, idx + 1)
            if raw.startswith("|"):
                meta[key] = "\n".join(block)
            else:
                meta[key] = " ".join(part for part in block if part != "")
            continue
        meta[key] = _coerce(_unquote(raw))
        idx += 1
    return meta


def _read_block(lines: list[str], idx: int) -> tuple[list[str], int]:
    block: list[str] = []
    while idx < len(lines):
        line = lines[idx]
        if line.startswith((" ", "\t")):
            block.append(line.strip())
            idx += 1
            continue
        if line == "":
            nxt = idx + 1
            while nxt < len(lines) and lines[nxt] == "":
                nxt += 1
            if nxt < len(lines) and lines[nxt].startswith((" ", "\t")):
                block.append("")
                idx += 1
                continue
        break
    return block, idx


def _unquote(raw: str) -> str:
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in {'"', "'"}:
        inner = raw[1:-1]
        if raw[0] == '"':
            inner = (
                inner.replace("\\\\", "\0")
                .replace('\\"', '"')
                .replace("\\n", "\n")
                .replace("\\t", "\t")
                .replace("\0", "\\")
            )
        return inner
    return raw


def _coerce(value: str) -> Any:
    if value == "true":
        return True
    if value == "false":
        return False
    if value in {"null", "~"}:
        return None
    return value


def _read_text(path: Path) -> str:
    if path.stat().st_size > MAX_SKILL_BYTES:
        raise ValueError(f"file exceeds {MAX_SKILL_BYTES} bytes")
    return path.read_text(encoding="utf-8")


def _skill_record(path: Path, scope: str) -> dict[str, Any]:
    text = _read_text(path)
    meta, instructions = parse_frontmatter(text)
    name = meta.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("frontmatter name is missing")
    description = meta.get("description")
    if description is None:
        description = ""
    if not isinstance(description, str):
        description = str(description)
    skill_dir = path.parent
    return {
        "name": name.strip(),
        "description": description,
        "kind": "workflow" if scope == "workflow" else "skill",
        "scope": scope,
        "path": str(path),
        "directory": str(skill_dir),
        "frontmatter": meta,
        "instructions": instructions,
        "body": text,
        "scripts": [] if scope == "workflow" else _script_paths(skill_dir),
        "cursor_tools": cursor_tools_for(text),
    }


def _script_paths(skill_dir: Path) -> list[str]:
    scripts = skill_dir / "scripts"
    if not scripts.is_dir():
        return []
    found: list[str] = []
    for path in sorted(scripts.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(skill_dir)
        if any(part.startswith(".") or part == "__pycache__" for part in rel.parts):
            continue
        found.append(rel.as_posix())
    return found


def _iter_skill_files(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    files: list[Path] = []
    if (root / "SKILL.md").is_file():
        files.append(root / "SKILL.md")
    for child in sorted(root.iterdir(), key=lambda p: p.name):
        if child.name.startswith(".") or not child.is_dir():
            continue
        skill = child / "SKILL.md"
        if skill.is_file():
            files.append(skill)
    return files


def _iter_plugin_skills(plugins: Path) -> list[Path]:
    if not plugins.is_dir():
        return []
    files: list[Path] = []
    for plugin in sorted(plugins.iterdir(), key=lambda p: p.name):
        if plugin.name.startswith(".") or not plugin.is_dir():
            continue
        direct = plugin / "SKILL.md"
        if direct.is_file():
            files.append(direct)
        files.extend(_iter_skill_files(plugin / "skills"))
    return files


def _iter_workflows(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    return sorted(path for path in root.glob("*.md") if path.is_file())


def cursor_tools_for(text: str) -> list[dict[str, str]]:
    """Cursor stand-ins for Antigravity tool names that appear in a skill."""
    found = [
        {"antigravity": needle, "cursor": cursor}
        for needle, cursor in CURSOR_TOOL_MAP
        if needle in text
    ]
    if "ArtifactMetadata" in text:
        found.append(
            {
                "antigravity": "ArtifactMetadata",
                "cursor": (
                    "Write the markdown file in the workspace. "
                    "This chat has no ArtifactMetadata field. "
                    "Plan and walkthrough go to .jstack/implementation_plan.md and .jstack/walkthrough.md."
                ),
            }
        )
    return found


def _workspace_chain(project: Path) -> list[Path]:
    """Project directory, then parents, stopping at the git root."""
    chain: list[Path] = []
    current = project.resolve()
    for _ in range(8):
        chain.append(current)
        if (current / ".git").exists():
            break
        parent = current.parent
        if parent == current:
            break
        current = parent
    return chain


def _manifest_files(manifest: Path) -> list[Path]:
    data = json.loads(manifest.read_text(encoding="utf-8"))
    entries: list[Any] = []
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        for key in ("skills", "plugins", "entries"):
            value = data.get(key)
            if isinstance(value, list):
                entries.extend(value)
    files: list[Path] = []
    for entry in entries:
        raw: Any
        if isinstance(entry, str):
            raw = entry
        elif isinstance(entry, dict):
            raw = entry.get("path") or entry.get("root") or entry.get("directory") or entry.get("skill")
        else:
            raw = None
        if not isinstance(raw, str) or not raw.strip():
            continue
        target = Path(raw)
        if not target.is_absolute():
            target = manifest.parent / target
        if target.is_file() and target.name == "SKILL.md":
            files.append(target)
            continue
        files.extend(_iter_skill_files(target))
        nested = target / "skills"
        if nested.is_dir():
            files.extend(_iter_skill_files(nested))
    unique: list[Path] = []
    seen: set[Path] = set()
    for path in files:
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        unique.append(path)
    return unique


def _pc_roots(home: Path) -> list[tuple[str, Path]]:
    return [
        ("global-skills", home / ".gemini" / "config" / "skills"),
        ("plugins", home / ".gemini" / "config" / "plugins"),
        ("builtin-skills", home / ".gemini" / "antigravity" / "builtin" / "skills"),
        ("builtin-contrib", home / ".gemini" / "antigravity" / "builtin" / "contrib" / "skills"),
        ("user-agents", home / ".agents" / "skills"),
    ]


def candidate_roots(home: Path, project: Path, explicit: list[Path], checkout: Path | None) -> list[dict[str, Any]]:
    rows: list[tuple[str, Path]] = []
    for distance, workspace in enumerate(_workspace_chain(project)):
        for agent_name in AGENT_DIR_NAMES:
            base = workspace / agent_name
            rows.append((f"workspace-skills:{distance}:{agent_name}", base / "skills"))
            rows.append((f"workspace-workflows:{distance}:{agent_name}", base / "workflows"))
        rows.append((f"workspace-manifest:{distance}", workspace / "skills.json"))
    rows.extend(_pc_roots(home))
    rows.append(("config-manifest", home / ".gemini" / "config" / "skills.json"))
    for extra in explicit:
        rows.append(("explicit", extra))
    if checkout is not None:
        rows.append(("jstack-checkout", checkout))
    out = []
    for role, path in rows:
        exists = path.is_file() if path.suffix == ".json" else path.is_dir()
        out.append({"role": role, "path": str(path), "exists": exists})
    return out


def _pc_tree_present(roots: list[dict[str, Any]]) -> bool:
    pc_roles = {role for role, _ in _pc_roots(Path("."))}
    # Compare by role prefix. candidate_roots uses those exact role names.
    return any(row["exists"] and row["role"] in pc_roles for row in roots)


def _mount_gap(roots: list[dict[str, Any]]) -> str:
    missing = [row["path"] for row in roots if row["role"] in {role for role, _ in _pc_roots(Path("."))} and not row["exists"]]
    checked = ", ".join(missing)
    return (
        "The PC Antigravity trees are absent from this VM. "
        f"Checked {checked}. "
        + PC_INSTALL
        + " Names present in this checkout's skills/ can be invoked here. "
        "That checkout is not the copy Antigravity has loaded. "
        "principle-no-false-data exists only in the pstack plugin on the PC. "
        "Builtin names such as antigravity_guide exist only under builtin\\skills. "
        + RUNTIME_NOTE
    )


def discover(
    home: Path,
    project: Path,
    explicit: list[Path],
    checkout: Path | None = None,
) -> dict[str, Any]:
    roots = candidate_roots(home, project, explicit, checkout)
    batches: list[tuple[str, int, list[Path]]] = []
    skipped: list[dict[str, str]] = []

    for distance, workspace in enumerate(_workspace_chain(project)):
        base_rank = RANK_WORKSPACE + distance * 10
        for agent_name in AGENT_DIR_NAMES:
            base = workspace / agent_name
            batches.append(("project-skill", base_rank, _iter_skill_files(base / "skills")))
            batches.append(("workflow", base_rank + RANK_WORKFLOW_BIAS, _iter_workflows(base / "workflows")))
            for manifest_name in ("skills.json", "plugins.json"):
                manifest = base / manifest_name
                if not manifest.is_file():
                    continue
                try:
                    batches.append(("manifest", RANK_MANIFEST + distance * 10, _manifest_files(manifest)))
                except (OSError, UnicodeError, json.JSONDecodeError) as exc:
                    skipped.append({"path": str(manifest), "reason": str(exc)})
        for manifest_name in ("skills.json", "plugins.json"):
            manifest = workspace / manifest_name
            if not manifest.is_file():
                continue
            try:
                batches.append(("manifest", RANK_MANIFEST + distance * 10, _manifest_files(manifest)))
            except (OSError, UnicodeError, json.JSONDecodeError) as exc:
                skipped.append({"path": str(manifest), "reason": str(exc)})

    batches.append(
        (
            "explicit",
            RANK_EXPLICIT,
            [path for root in explicit for path in _iter_skill_files(root)],
        )
    )
    for manifest_name in ("skills.json", "plugins.json"):
        manifest = home / ".gemini" / "config" / manifest_name
        if manifest.is_file():
            try:
                batches.append(("manifest", RANK_MANIFEST, _manifest_files(manifest)))
            except (OSError, UnicodeError, json.JSONDecodeError) as exc:
                skipped.append({"path": str(manifest), "reason": str(exc)})
    batches.append(("global-skill", RANK_GLOBAL, _iter_skill_files(home / ".gemini" / "config" / "skills")))
    batches.append(("plugin-skill", RANK_PLUGIN, _iter_plugin_skills(home / ".gemini" / "config" / "plugins")))
    batches.append(("user-agents", RANK_USER_AGENTS, _iter_skill_files(home / ".agents" / "skills")))
    batches.append(
        (
            "builtin-skill",
            RANK_BUILTIN,
            _iter_skill_files(home / ".gemini" / "antigravity" / "builtin" / "skills"),
        )
    )
    batches.append(
        (
            "builtin-contrib",
            RANK_CONTRIB,
            _iter_skill_files(home / ".gemini" / "antigravity" / "builtin" / "contrib" / "skills"),
        )
    )
    if checkout is not None:
        batches.append(("jstack-checkout", RANK_CHECKOUT, _iter_skill_files(checkout)))

    chosen: dict[str, dict[str, Any]] = {}
    shadowed: list[dict[str, str]] = []
    for scope, rank, paths in batches:
        for path in paths:
            try:
                record = _skill_record(path, scope)
            except (OSError, UnicodeError, ValueError) as exc:
                skipped.append({"path": str(path), "reason": str(exc)})
                continue
            record["rank"] = rank
            current = chosen.get(record["name"])
            if current is None or rank < current["rank"]:
                if current is not None:
                    shadowed.append(
                        {
                            "name": current["name"],
                            "path": current["path"],
                            "scope": current["scope"],
                            "kept": record["path"],
                        }
                    )
                chosen[record["name"]] = record
            else:
                shadowed.append(
                    {
                        "name": record["name"],
                        "path": record["path"],
                        "scope": scope,
                        "kept": current["path"],
                    }
                )
    skills = [chosen[name] for name in sorted(chosen)]
    gap = None if _pc_tree_present(roots) else _mount_gap(roots)
    return {
        "ide_runtime_reachable": False,
        "runtime_note": RUNTIME_NOTE,
        "gap": gap,
        "roots": roots,
        "skills": skills,
        "shadowed": shadowed,
        "skipped": skipped,
    }


def _public_skill(record: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": record["name"],
        "description": record["description"],
        "kind": record["kind"],
        "scope": record["scope"],
        "path": record["path"],
        "scripts": record["scripts"],
        "cursor_tools": record["cursor_tools"],
    }


def _public_catalog(catalog: dict[str, Any]) -> dict[str, Any]:
    return {
        "ide_runtime_reachable": catalog["ide_runtime_reachable"],
        "runtime_note": catalog["runtime_note"],
        "gap": catalog["gap"],
        "roots": catalog["roots"],
        "skills": [_public_skill(skill) for skill in catalog["skills"]],
        "shadowed": catalog["shadowed"],
        "skipped": catalog["skipped"],
    }


def _find(catalog: dict[str, Any], name: str) -> dict[str, Any]:
    for skill in catalog["skills"]:
        if skill["name"] == name:
            return skill
    known = ", ".join(skill["name"] for skill in catalog["skills"]) or "(none)"
    if catalog["gap"]:
        raise SkillError(catalog["gap"] + f" Requested skill {name!r}. Loaded names: {known}.", 3)
    raise SkillError(f"No Antigravity skill named {name!r}. Loaded names: {known}.", 2)


def _resolve_inside(skill_dir: Path, relative: str) -> Path:
    if not relative or relative.startswith(("/", "\\")) or "\0" in relative:
        raise SkillError("Script path has to be relative to the skill directory.", 4)
    parts = Path(relative).parts
    if any(part == ".." for part in parts):
        raise SkillError("Script path has to stay inside the skill directory.", 4)
    root = skill_dir.resolve()
    target = (skill_dir / relative).resolve()
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise SkillError("Script path has to stay inside the skill directory.", 4) from exc
    if not target.is_file():
        raise SkillError(f"Script not found: {relative}", 4)
    return target


def _command_for(script: Path) -> list[str]:
    suffix = script.suffix.lower()
    if suffix == ".py":
        return [sys.executable, str(script)]
    if suffix in {".js", ".mjs", ".cjs"}:
        node = "node"
        return [node, str(script)]
    if suffix == ".sh":
        return ["bash", str(script)]
    if os.access(script, os.X_OK):
        return [str(script)]
    raise SkillError(
        f"No runner for {script.name}. Use a .py, .js, .mjs, .cjs, or .sh file, or mark it executable.",
        4,
    )


def run_script(record: dict[str, Any], relative: str, args: list[str], timeout: float) -> int:
    if record["kind"] == "workflow":
        raise SkillError("Workflows have no script directory. invoke prints the workflow file.", 4)
    script = _resolve_inside(Path(record["directory"]), relative)
    command = _command_for(script) + args
    print(f"ran {script}", file=sys.stderr)
    try:
        completed = subprocess.run(
            command,
            cwd=record["directory"],
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise SkillError(f"Script timed out after {timeout}s.", 124) from exc
    except OSError as exc:
        raise SkillError(str(exc), 4) from exc
    return completed.returncode


def _emit(payload: dict[str, Any], as_json: bool) -> None:
    if as_json:
        json.dump(payload, sys.stdout, indent=2)
        sys.stdout.write("\n")
        return
    if payload.get("gap"):
        print(payload["gap"], file=sys.stderr)
    for skill in payload["skills"]:
        scripts = ",".join(skill["scripts"])
        print(f"{skill['name']}\t{skill['kind']}\t{skill['scope']}\t{skill['path']}\t{scripts}")


def _load_explicit(values: list[str] | None) -> list[Path]:
    extras = list(values or [])
    env = os.environ.get("ANTIGRAVITY_SKILL_DIRS", "")
    if env:
        extras.extend(part for part in env.split(os.pathsep) if part)
    return [Path(part).expanduser() for part in extras]


def _add_common(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--home", type=Path, help="Profile home. Default: ANTIGRAVITY_HOME or the current home.")
    parser.add_argument("--project", type=Path, help="Workspace root. Default: ANTIGRAVITY_PROJECT or cwd.")
    parser.add_argument(
        "--skills",
        action="append",
        default=None,
        help="Extra directory of skill folders. Repeatable. Also read from ANTIGRAVITY_SKILL_DIRS.",
    )
    parser.add_argument("--json", action="store_true", help="Print JSON.")
    parser.add_argument(
        "--no-checkout",
        action="store_true",
        help="Skip the JStack checkout skills/ fallback.",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="List and invoke Antigravity skills.")
    sub = parser.add_subparsers(dest="command", required=True)

    listing = sub.add_parser("list", help="List skills resolved by frontmatter name.")
    _add_common(listing)

    invoke = sub.add_parser("invoke", help="Print one skill file.")
    _add_common(invoke)
    invoke.add_argument("name")

    run = sub.add_parser("run", help="Run a script inside a skill directory.")
    _add_common(run)
    run.add_argument("--timeout", type=float, default=120.0, help="Seconds to allow a skill script to run.")
    run.add_argument("name")
    run.add_argument("script")
    run.add_argument("script_args", nargs=argparse.REMAINDER)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    home = args.home or Path(os.environ.get("ANTIGRAVITY_HOME", "") or Path.home())
    project = args.project or Path(os.environ.get("ANTIGRAVITY_PROJECT", "") or Path.cwd())
    home = home.expanduser().resolve()
    project = project.expanduser().resolve()
    checkout = None if args.no_checkout else REPO_ROOT / "skills"
    if checkout is not None and not checkout.is_dir():
        checkout = None
    catalog = discover(home, project, _load_explicit(args.skills), checkout)
    try:
        if args.command == "list":
            _emit(_public_catalog(catalog), args.json)
            return 0
        record = _find(catalog, args.name)
        if args.command == "invoke":
            if args.json:
                public = _public_skill(record)
                public["frontmatter"] = record["frontmatter"]
                public["instructions"] = record["instructions"]
                public["body"] = record["body"]
                payload = {
                    "ide_runtime_reachable": False,
                    "runtime_note": RUNTIME_NOTE,
                    "gap": catalog["gap"],
                    "skill": public,
                }
                json.dump(payload, sys.stdout, indent=2)
                sys.stdout.write("\n")
            else:
                print(
                    f"invoked {record['name']} from {record['path']} ({record['scope']})",
                    file=sys.stderr,
                )
                for tool in record["cursor_tools"]:
                    print(f"cursor tool: {tool['antigravity']} -> {tool['cursor']}", file=sys.stderr)
                if record["scope"] == "jstack-checkout" and catalog["gap"]:
                    print(
                        "source is the JStack checkout, not the Antigravity plugin copy on the PC.",
                        file=sys.stderr,
                    )
                sys.stdout.write(record["body"])
                if not record["body"].endswith("\n"):
                    sys.stdout.write("\n")
            return 0
        script = args.script
        script_args = list(args.script_args)
        if script == "--":
            if not script_args:
                raise SkillError("Pass the script path after --.", 4)
            script = script_args[0]
            script_args = script_args[1:]
        elif script_args and script_args[0] == "--":
            script_args = script_args[1:]
        return run_script(record, script, script_args, args.timeout)
    except SkillError as exc:
        print(str(exc), file=sys.stderr)
        return exc.code


if __name__ == "__main__":
    raise SystemExit(main())
