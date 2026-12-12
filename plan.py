"""Local, single-request planner. Only validated numeric values and indexes reach the trace."""
import argparse
import json
import math
import os
import re
import sys
import time
from pathlib import Path


def require(condition, reason="Check the input against example.json."):
    if not condition:
        raise ValueError(reason)


def fields(obj, keys):
    require(type(obj) is dict and set(obj) == set(keys.split()))


def number(n, minimum=0):
    require(type(n) in (int, float) and math.isfinite(n) and n >= minimum)
    return n


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "Remove duplicate fields.")
    return obj


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", nargs="?", type=Path, default=Path(__file__).with_name("example.json"))
    if "live" in globals():
        parser.add_argument("--live", action="store_true", help="Replace fixture signals with local estimates")
    view = parser.add_mutually_exclusive_group()
    view.add_argument("--developer", action="store_true")
    view.add_argument("--inspect", nargs="?", const="", metavar="SEARCH")
    args = parser.parse_args()
    start = time.time_ns()
    event = dict(version=1, trace=str(start), at_ns=start, source="file", target=TASK,
                 retries=0, cost=0, error=None)
    try:
        require(args.file.is_file(), "Supply a readable local JSON file.")
        with args.file.open("rb") as stream:
            data = stream.read(1048577)
        require(len(data) <= 1048576, "Split input into files of at most 1 MiB.")
        payload = json.loads(data.decode("utf8"), object_pairs_hook=unique)
        if getattr(args, "live", False):
            event["source"] = "file + system"
            require(isinstance(payload, dict))
            payload["signals"] = live()
        event["result"], event["input"] = plan(payload)
    except (OSError, ArithmeticError, RecursionError, KeyError, TypeError, ValueError, RuntimeError) as exc:
        event["error"] = str(exc) if type(exc) is ValueError and str(exc).startswith(
            ("Check ", "Supply ", "Split ", "Remove ", "Local ")) else "Check input format, permissions and local readings."
    event["duration_ns"] = time.time_ns() - start
    if args.inspect is not None:
        raw = json.dumps(event, allow_nan=False)
        if args.inspect.lower() in raw.lower():
            print(raw)
    else:
        print(event["error"] or event["result"]["summary"], file=sys.stderr if event["error"] else sys.stdout)
        if args.developer:
            print({k: v for k, v in event.items() if k != "input"})
    return 2 if event["error"] else 0

def _prefix(g: str) -> str:
    return re.split('[*?]', g)[0]

TASK = "portal"


def plan(data):
    fields(data, "active next")
    for paths in data.values():
        require(type(paths) is list and paths)
        for path in paths:
            require(type(path) is str and re.fullmatch(r"[a-zA-Z0-9_.?*/-]+", path))
            require(all(p not in ("", ".", "..") for p in path.split("/")))
    # Prefix comparisons suffice for the supported * and ? patterns.
    groups = [[_prefix(p).lower() for p in data[k]] for k in ("active", "next")]
    paths = sorted((p, group, i) for group, rows in enumerate(groups) for i, p in enumerate(rows))
    stack = []
    for path, group, i in paths:
        while stack and not path.startswith(stack[-1][0]):
            stack.pop()
        if stack and stack[-1][1] != group:
            j = stack[-1][2]
            a, b = (j, i) if group else (i, j)
            return dict(summary=f"WAIT · active #{a+1} overlaps next #{b+1}"), masked(groups)
        stack.append((path, group, i))
    return dict(summary="RUN · no shared path prefix"), masked(groups)


def masked(groups):
    return {k: len(rows) for k, rows in zip(("active", "next"), groups)}


if __name__ == "__main__":
    sys.exit(main())
