#!/usr/bin/env python3
"""In-memory retained-SQL oracle for the bounded native095/096 batch."""
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess

root = Path(__file__).resolve().parents[1]
persistence = root / "apps/server/src/persistence"
vectors = json.loads((persistence / "fixtures/batch-095-096.json").read_text())
db = sqlite3.connect(":memory:")
db.executescript("CREATE TABLE orchestration_v2_projection_turn_items (id TEXT,type TEXT,payload_json TEXT); CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT,payload_json TEXT); CREATE TABLE orchestration_v2_effect_outbox (thread_id TEXT,command_id TEXT,effect_type TEXT,status TEXT);")
for i, case in enumerate(vectors["inline"]):
    db.execute("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?)", (str(i),case["kind"],case["raw"]))
for case in vectors["threads"]:
    db.execute("INSERT INTO orchestration_v2_projection_threads VALUES (?,?)", (case["id"],case["raw"]))
for case in vectors["jobs"]:
    db.execute("INSERT INTO orchestration_v2_effect_outbox VALUES (?,?,?,?)", (case["thread"],case["command"],case["kind"],case["status"]))
for filename in ["095_TurnItemInlineWorkOutput.ts","096_RepairStaleTitleRegeneration.ts"]:
    statements = re.findall(r"yield\* sql`([\s\S]*?)`", (persistence/"Migrations"/filename).read_text())
    assert statements
    for statement in statements:
        assert "${" not in statement
        db.execute(statement)
for i, case in enumerate(vectors["inline"]):
    assert db.execute("SELECT inline_work_output FROM orchestration_v2_projection_turn_items WHERE id=?", (str(i),)).fetchone()[0] == case["expected"], i
for case in vectors["threads"]:
    assert db.execute("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id=?", (case["id"],)).fetchone()[0] == case["expected"], case["id"]
old = subprocess.check_output(["git","show","f0de23f58d6fc6d75f6c44a144b777aa2156bece:apps/server/src/persistence/omdb-schema.json"],cwd=root)
assert (persistence/"omdb-schema-94.json").read_bytes() == old
previous = json.loads(old)
intermediate = json.loads((persistence/"omdb-schema-95.json").read_text())
current = json.loads((persistence/"omdb-schema.json").read_text())
assert previous["migrations"] == current["migrations"][:94]
assert intermediate["migrations"] == current["migrations"][:95]
next(table for table in previous["schema"]["tables"] if table["name"]=="orchestration_v2_projection_turn_items")["columns"].append("inline_work_output")
assert previous["schema"] == intermediate["schema"] == current["schema"]
assert len(current["migrations"]) == 96
for name, digest in current["sources"].items():
    assert hashlib.sha256((root/name).read_bytes()).hexdigest() == digest, name
print(json.dumps({"sqlite":sqlite3.sqlite_version,"inline_cases":len(vectors["inline"]),"title_cases":len(vectors["threads"]),"jobs":len(vectors["jobs"]),"exact_prior94":True,"declared95_prefix":True,"current96_shape":True,"source_hashes_verified":len(current["sources"]),"native_real_request_ids":"explicitly refuse before publication"}))
