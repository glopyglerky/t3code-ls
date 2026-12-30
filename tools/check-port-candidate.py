#!/usr/bin/env python3
"""Check a partial port inventory against immutable source and destination trees."""

import argparse
import json
import subprocess
from pathlib import Path


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def check(record):
    if record["qualified"] is not None:
        raise ValueError("A partial port cannot certify application parity")
    for revision in (record["detected"], record["integrated"]):
        if git("rev-parse", "--verify", revision + "^{commit}") != revision:
            raise ValueError("Expected an immutable source revision")
    commits = {}
    for item in record["paths"]:
        rev = item["commit"]
        path = item["path"]
        if rev not in commits:
            if git("rev-parse", "--verify", rev + "^{commit}") != rev:
                raise ValueError("Invalid destination commit")
            commits[rev] = set(git("diff", "--no-renames", "--name-only", rev + "^", rev).splitlines())
        if path not in commits[rev] or not item["status"]:
            raise ValueError("Unexpected or duplicate path " + path)
        commits[rev].remove(path)
        if git("rev-parse", "--verify", rev + ":" + path) != item["blob"]:
            raise ValueError("Changed destination " + path)
        upstream = item["upstreamPath"]
        if upstream is None:
            if item["upstreamBlob"] is not None:
                raise ValueError("Missing source path")
        elif git("rev-parse", "--verify", record["detected"] + ":" + upstream) != item["upstreamBlob"]:
            raise ValueError("Changed source " + upstream)
    if not commits or any(commits.values()):
        raise ValueError("Incomplete path coverage")
    print(f"Verified {len(record['paths'])} paths in {len(commits)} partial ports")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inventory", type=Path)
    check(json.loads(parser.parse_args().inventory.read_text(encoding="utf-8")))
