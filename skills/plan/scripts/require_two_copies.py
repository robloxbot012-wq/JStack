"""Reject a /plan that is missing either required copy.

The plain copy uses the headings already required by rules/dual-output-bro.mdc.
Style is not decided here. skills/bro/SKILL.md is the only plain-language style.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

PLAIN_HEADING = "## Plain Version (/bro — No Jargon)"
FULL_HEADING = "## Full Technical Plan"


def check(text: str) -> list[str]:
    problems: list[str] = []
    plain_at = text.find(PLAIN_HEADING)
    full_at = text.find(FULL_HEADING)
    if plain_at < 0:
        problems.append(f"Missing: {PLAIN_HEADING}")
    if full_at < 0:
        problems.append(f"Missing: {FULL_HEADING}")
    if plain_at < 0 or full_at < 0:
        return problems
    if plain_at > full_at:
        problems.append("Order: the /bro copy must come before the full technical copy.")
        return problems
    plain_body = text[plain_at + len(PLAIN_HEADING) : full_at]
    full_body = text[full_at + len(FULL_HEADING) :]
    if not plain_body.strip():
        problems.append(f"Empty: {PLAIN_HEADING}")
    if not full_body.strip():
        problems.append(f"Empty: {FULL_HEADING}")
    return problems


def load_text(path: str | None, inline: str | None) -> str:
    if inline is not None:
        return inline
    if path:
        return Path(path).read_text(encoding="utf-8")
    return sys.stdin.read()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check that a /plan includes the /bro copy and the full technical copy."
    )
    parser.add_argument("path", nargs="?")
    parser.add_argument("--text", help="Plan markdown. Otherwise pass a file or stdin.")
    args = parser.parse_args(argv)
    if args.path and args.text is not None:
        print("Pass a file or --text, not both.", file=sys.stderr)
        return 2
    try:
        text = load_text(args.path, args.text)
    except OSError as exc:
        print(f"Could not read plan: {exc}", file=sys.stderr)
        return 2
    problems = check(text)
    if problems:
        print("/plan requires two copies.", file=sys.stderr)
        for item in problems:
            print(item, file=sys.stderr)
        return 1
    print("ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
