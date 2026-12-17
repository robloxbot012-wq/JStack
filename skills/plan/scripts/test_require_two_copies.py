"""Presence and order checks for the two /plan copies."""

from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("require_two_copies.py")
SPEC = importlib.util.spec_from_file_location("require_two_copies", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)

ROOT = Path(__file__).resolve().parents[3]


def plan(plain: str, full: str, *, plain_first: bool = True) -> str:
    plain_block = f"{mod.PLAIN_HEADING}\n\n{plain}\n"
    full_block = f"{mod.FULL_HEADING}\n\n{full}\n"
    if plain_first:
        return plain_block + "\n" + full_block
    return full_block + "\n" + plain_block


class RequireTwoCopiesTest(unittest.TestCase):
    def test_headings_match_the_plan_rule_and_bro_is_the_style(self) -> None:
        rule = (ROOT / "rules" / "dual-output-bro.mdc").read_text(encoding="utf-8")
        bro = (ROOT / "skills" / "bro" / "SKILL.md").read_text(encoding="utf-8")
        plan_skill = (ROOT / "skills" / "plan" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn(mod.PLAIN_HEADING, rule)
        self.assertIn(mod.FULL_HEADING, rule)
        self.assertIn("jargon", bro)
        self.assertIn("../bro/SKILL.md", plan_skill)
        self.assertIn("require_two_copies.py", plan_skill)

    def test_both_copies_pass(self) -> None:
        text = plan("Say it in plain words.", "Add src/login.ts and the session table.")
        self.assertEqual(mod.check(text), [])
        self.assertEqual(mod.main(["--text", text]), 0)

    def test_missing_plain_copy_fails(self) -> None:
        text = f"{mod.FULL_HEADING}\n\nAdd src/login.ts.\n"
        problems = mod.check(text)
        self.assertTrue(any(item.startswith("Missing:") and "Plain Version" in item for item in problems))
        self.assertEqual(mod.main(["--text", text]), 1)

    def test_missing_full_copy_fails(self) -> None:
        text = f"{mod.PLAIN_HEADING}\n\nWe will add sign-in.\n"
        problems = mod.check(text)
        self.assertTrue(any(item.startswith("Missing:") and "Full Technical Plan" in item for item in problems))
        self.assertEqual(mod.main(["--text", text]), 1)

    def test_empty_copy_fails(self) -> None:
        problems = mod.check(plan("   ", "Add src/login.ts."))
        self.assertTrue(any(item.startswith("Empty:") and "Plain Version" in item for item in problems))
        problems = mod.check(plan("We will add sign-in.", "\n\n"))
        self.assertTrue(any(item.startswith("Empty:") and "Full Technical Plan" in item for item in problems))

    def test_wrong_order_fails(self) -> None:
        text = plan("We will add sign-in.", "Add src/login.ts.", plain_first=False)
        problems = mod.check(text)
        self.assertTrue(any(item.startswith("Order:") for item in problems))
        self.assertEqual(mod.main(["--text", text]), 1)

    def test_file_and_text_together_are_rejected(self) -> None:
        self.assertEqual(mod.main(["--text", "x", "unused.md"]), 2)


if __name__ == "__main__":
    unittest.main()
