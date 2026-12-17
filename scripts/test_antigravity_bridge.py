#!/usr/bin/env python3
"""Tests for the Antigravity skill bridge."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import antigravity_bridge as bridge  # noqa: E402

SCRIPT = ROOT / "scripts" / "antigravity_bridge.py"


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


SKILL = """---
name: {name}
description: {description}
disable-model-invocation: true
---

Follow {name}.
"""

WORKFLOW = """---
name: graphify
description: Turn any folder of files into a navigable knowledge graph
---

# Workflow: graphify

Follow the graphify skill to run the full pipeline.

If no path argument is given, use `.` (current directory).
"""


class ParseTests(unittest.TestCase):
    def test_jstack_bro_skill(self) -> None:
        text = (ROOT / "skills" / "bro" / "SKILL.md").read_text(encoding="utf-8")
        meta, instructions = bridge.parse_frontmatter(text)
        self.assertEqual(meta["name"], "bro")
        self.assertEqual(
            meta["description"],
            "Restate the last message in plain human language, with no jargon.",
        )
        self.assertIs(meta["disable-model-invocation"], True)
        self.assertIn("Restate your last message.", instructions)

    def test_quoted_description(self) -> None:
        text = (ROOT / "skills" / "principle-never-block-on-the-human" / "SKILL.md").read_text(
            encoding="utf-8"
        )
        meta, _ = bridge.parse_frontmatter(text)
        self.assertEqual(meta["name"], "principle-never-block-on-the-human")
        self.assertIn("should I do X?", meta["description"])

    def test_crlf_and_block_scalar(self) -> None:
        text = "---\r\nname: blocky\r\ndescription: >\r\n  one\r\n  two\r\n---\r\nBody\r\n"
        meta, instructions = bridge.parse_frontmatter(text)
        self.assertEqual(meta["name"], "blocky")
        self.assertEqual(meta["description"], "one two")
        self.assertEqual(instructions, "Body\r\n")

    def test_missing_frontmatter(self) -> None:
        with self.assertRaises(ValueError):
            bridge.parse_frontmatter("# just markdown\n")

    def test_nested_metadata_keeps_the_name(self) -> None:
        text = "---\nname: agy\ndescription: guide\nmetadata:\n  color: blue\n---\nBody\n"
        meta, instructions = bridge.parse_frontmatter(text)
        self.assertEqual(meta["name"], "agy")
        self.assertEqual(meta["description"], "guide")
        self.assertEqual(instructions, "Body\n")

    def test_cursor_tool_map_from_newproject(self) -> None:
        text = (ROOT / "skills" / "newproject" / "SKILL.md").read_text(encoding="utf-8")
        names = {row["antigravity"] for row in bridge.cursor_tools_for(text)}
        self.assertEqual(names, {"ask_question", "update_steps", "invoke_subagent", "ArtifactMetadata"})


class DiscoverTests(unittest.TestCase):
    def test_precedence_and_workflow_format(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "project"
            _write(
                home / ".gemini" / "config" / "plugins" / "demo" / "skills" / "shared" / "SKILL.md",
                SKILL.format(name="shared", description="from plugin"),
            )
            _write(
                home / ".gemini" / "config" / "skills" / "shared" / "SKILL.md",
                SKILL.format(name="shared", description="from global"),
            )
            _write(
                home / ".gemini" / "config" / "skills" / "only-global" / "SKILL.md",
                SKILL.format(name="only-global", description="global only"),
            )
            _write(
                project / ".agents" / "skills" / "shared" / "SKILL.md",
                SKILL.format(name="shared", description="from project"),
            )
            _write(
                project / ".agents" / "skills" / "renamed" / "SKILL.md",
                SKILL.format(name="real-name", description="frontmatter id"),
            )
            _write(project / ".agents" / "workflows" / "graphify.md", WORKFLOW)
            _write(
                project / ".agents" / "workflows" / "shared.md",
                SKILL.format(name="shared", description="from workflow"),
            )
            _write(project / ".agents" / "skills" / "broken" / "SKILL.md", "# no frontmatter\n")
            explicit = Path(tmp) / "extra"
            _write(
                explicit / "extra-skill" / "SKILL.md",
                SKILL.format(name="only-global", description="from explicit"),
            )

            catalog = bridge.discover(home, project, [explicit])
            by_name = {skill["name"]: skill for skill in catalog["skills"]}

            self.assertIsNone(catalog["gap"])
            self.assertFalse(catalog["ide_runtime_reachable"])
            self.assertEqual(by_name["shared"]["description"], "from project")
            self.assertEqual(by_name["shared"]["scope"], "project-skill")
            self.assertEqual(by_name["only-global"]["description"], "from explicit")
            self.assertEqual(by_name["real-name"]["scope"], "project-skill")
            self.assertNotIn("renamed", by_name)
            self.assertEqual(by_name["graphify"]["kind"], "workflow")
            self.assertIn("Follow the graphify skill", by_name["graphify"]["instructions"])
            self.assertTrue(any(row["reason"] == "missing frontmatter" for row in catalog["skipped"]))
            shadowed_scopes = {row["scope"] for row in catalog["shadowed"] if row["name"] == "shared"}
            self.assertIn("global-skill", shadowed_scopes)
            self.assertIn("plugin-skill", shadowed_scopes)
            self.assertIn("workflow", shadowed_scopes)

    def test_absent_tree_names_the_gap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "project"
            home.mkdir()
            project.mkdir()
            catalog = bridge.discover(home, project, [])
            self.assertEqual(catalog["skills"], [])
            self.assertFalse(catalog["ide_runtime_reachable"])
            self.assertIn("absent from this VM", catalog["gap"])
            self.assertIn(str(home / ".gemini" / "config" / "skills"), catalog["gap"])
            self.assertIn(str(home / ".gemini" / "antigravity" / "builtin" / "skills"), catalog["gap"])
            self.assertIn("principle-no-false-data", catalog["gap"])
            self.assertIn("invoke_subagent", catalog["gap"])

    def test_builtin_manifest_and_closer_workspace(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "repo"
            child = project / "pkg"
            (project / ".git").mkdir(parents=True)
            _write(
                home / ".gemini" / "antigravity" / "builtin" / "skills" / "guide" / "SKILL.md",
                SKILL.format(name="antigravity_guide", description="builtin"),
            )
            _write(
                home / ".gemini" / "antigravity" / "builtin" / "contrib" / "skills" / "guide" / "SKILL.md",
                SKILL.format(name="antigravity_guide", description="contrib"),
            )
            _write(
                home / ".gemini" / "config" / "plugins" / "pstack" / "skills" / "extra" / "SKILL.md",
                SKILL.format(name="principle-no-false-data", description="pstack only"),
            )
            _write(
                home / ".agents" / "skills" / "rea" / "SKILL.md",
                SKILL.format(name="rea", description="user agents"),
            )
            _write(
                project / ".agents" / "skills" / "from-parent" / "SKILL.md",
                SKILL.format(name="from-parent", description="parent"),
            )
            _write(
                child / ".agent" / "skills" / "from-parent" / "SKILL.md",
                SKILL.format(name="from-parent", description="child"),
            )
            manifest_skill = project / "extra" / "manifest-skill"
            _write(manifest_skill / "SKILL.md", SKILL.format(name="from-manifest", description="json"))
            _write(
                project / "skills.json",
                json.dumps({"skills": [{"path": "extra/manifest-skill"}]}),
            )
            catalog = bridge.discover(home, child, [])
            by_name = {skill["name"]: skill for skill in catalog["skills"]}
            self.assertIsNone(catalog["gap"])
            self.assertEqual(by_name["antigravity_guide"]["description"], "builtin")
            self.assertEqual(by_name["antigravity_guide"]["scope"], "builtin-skill")
            self.assertEqual(by_name["principle-no-false-data"]["scope"], "plugin-skill")
            self.assertEqual(by_name["rea"]["scope"], "user-agents")
            self.assertEqual(by_name["from-parent"]["description"], "child")
            self.assertEqual(by_name["from-manifest"]["scope"], "manifest")
            self.assertEqual(by_name["from-manifest"]["description"], "json")


class CliTests(unittest.TestCase):
    def _env(self, home: Path, project: Path) -> dict[str, str]:
        env = os.environ.copy()
        env.pop("ANTIGRAVITY_HOME", None)
        env.pop("ANTIGRAVITY_PROJECT", None)
        env.pop("ANTIGRAVITY_SKILL_DIRS", None)
        env["ANTIGRAVITY_HOME"] = str(home)
        env["ANTIGRAVITY_PROJECT"] = str(project)
        return env

    def _run(
        self,
        args: list[str],
        home: Path,
        project: Path,
        *,
        checkout: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        if not checkout:
            args = [args[0], "--no-checkout", *args[1:]]
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            cwd=ROOT,
            env=self._env(home, project),
            text=True,
            capture_output=True,
            check=False,
        )

    def test_invoke_prints_the_file_and_run_stays_inside(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "project"
            skill = project / ".agents" / "skills" / "folder-name" / "SKILL.md"
            body = SKILL.format(name="real-name", description="frontmatter id")
            _write(skill, body)
            script = skill.parent / "scripts" / "echo.py"
            _write(script, "import sys\nprint(' '.join(sys.argv[1:]))\n")
            outside = project / "secret.txt"
            outside.write_text("nope\n", encoding="utf-8")

            listed = self._run(["list", "--json"], home, project)
            self.assertEqual(listed.returncode, 0, listed.stderr)
            payload = json.loads(listed.stdout)
            self.assertEqual([row["name"] for row in payload["skills"]], ["real-name"])
            self.assertEqual(payload["skills"][0]["scripts"], ["scripts/echo.py"])

            invoked = self._run(["invoke", "real-name"], home, project)
            self.assertEqual(invoked.returncode, 0, invoked.stderr)
            self.assertEqual(invoked.stdout, body)
            self.assertIn("invoked real-name", invoked.stderr)

            (home / ".gemini" / "antigravity" / "builtin" / "skills").mkdir(parents=True)
            missing = self._run(["invoke", "folder-name"], home, project)
            self.assertEqual(missing.returncode, 2, missing.stderr)

            ran = self._run(["run", "real-name", "--", "scripts/echo.py", "hello"], home, project)
            self.assertEqual(ran.returncode, 0, ran.stderr)
            self.assertEqual(ran.stdout, "hello\n")

            escaped = self._run(["run", "real-name", "--", "../secret.txt"], home, project)
            self.assertEqual(escaped.returncode, 4)
            self.assertIn("inside the skill directory", escaped.stderr)

            absolute = self._run(["run", "real-name", "--", str(script)], home, project)
            self.assertEqual(absolute.returncode, 4)

    def test_invoke_without_a_tree_exits_3(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "project"
            home.mkdir()
            project.mkdir()
            result = self._run(["invoke", "bro"], home, project)
            self.assertEqual(result.returncode, 3)
            self.assertIn("absent from this VM", result.stderr)
            self.assertIn(".gemini", result.stderr)

    def test_script_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "project"
            skill = project / ".agents" / "skills" / "slow" / "SKILL.md"
            _write(skill, SKILL.format(name="slow", description="sleeps"))
            _write(skill.parent / "scripts" / "sleep.py", "import time\ntime.sleep(30)\n")
            result = self._run(["run", "slow", "--timeout", "0.2", "--", "scripts/sleep.py"], home, project)
            self.assertEqual(result.returncode, 124, result.stderr)

    def test_checkout_invokes_bro_and_builtin_stays_on_the_pc(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            project = Path(tmp) / "project"
            home.mkdir()
            project.mkdir()
            invoked = self._run(["invoke", "bro"], home, project, checkout=True)
            self.assertEqual(invoked.returncode, 0, invoked.stderr)
            self.assertEqual(invoked.stdout, (ROOT / "skills" / "bro" / "SKILL.md").read_text(encoding="utf-8"))
            self.assertIn("jstack-checkout", invoked.stderr)
            self.assertIn("not the Antigravity plugin copy", invoked.stderr)

            missing = self._run(["invoke", "antigravity_guide"], home, project, checkout=True)
            self.assertEqual(missing.returncode, 3, missing.stderr)
            self.assertIn("builtin\\skills", missing.stderr)
            self.assertIn("principle-no-false-data", missing.stderr)


if __name__ == "__main__":
    unittest.main()
