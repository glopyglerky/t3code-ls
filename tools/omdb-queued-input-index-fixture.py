#!/usr/bin/env python3
"""Retained migration 092 SQL/native shared vectors; uses only in-memory SQLite."""
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess

root = Path(__file__).resolve().parents[1]
persistence = root / "apps/server/src/persistence"
cases = json.loads((persistence / "fixtures/queued-input-092.json").read_text())
connection = sqlite3.connect(":memory:")
connection.execute("CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, type TEXT, payload_json TEXT)")
table_before = connection.execute("PRAGMA table_info(orchestration_v2_projection_turn_items)").fetchall()

def apply(filename):
    source = (persistence / "Migrations" / filename).read_text()
    statements = re.findall(r"yield\* sql`([\s\S]*?)`", source)
    assert statements
    for sql in statements:
        assert "${" not in sql
        connection.execute(sql)
    return hashlib.sha256(source.encode()).hexdigest()

apply("086_QueuedTurnInputIndex.ts")
try:
    connection.execute("INSERT INTO orchestration_v2_projection_turn_items VALUES ('bad','user_message','{bad')")
except sqlite3.OperationalError as error:
    assert "malformed JSON" in str(error)
else:
    raise AssertionError("old expression did not reproduce malformed-JSON write refusal")
sha = apply("092_QueuedTurnInputIndexJsonValid.ts")
for i, (kind, payload, expected) in enumerate(cases):
    connection.execute("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?)", (str(i), kind, payload))
actual = {int(row[0]) for row in connection.execute("SELECT run_id FROM orchestration_v2_projection_turn_items WHERE type='user_message' AND json_valid(payload_json) AND json_extract(payload_json, '$.inputIntent')='queued_turn'")}
assert actual == {i for i, case in enumerate(cases) if case[2]}, actual
assert table_before == connection.execute("PRAGMA table_info(orchestration_v2_projection_turn_items)").fetchall()
plan = connection.execute("EXPLAIN QUERY PLAN SELECT run_id FROM orchestration_v2_projection_turn_items WHERE run_id='0' AND type='user_message' AND json_valid(payload_json) AND json_extract(payload_json, '$.inputIntent')='queued_turn'").fetchall()
assert any("queued_input_idx" in row[3] for row in plan), plan
old_bytes = subprocess.check_output(["git", "show", "8cf57aa069f3d689b4cc431f60fb5245d9e3d3f2:apps/server/src/persistence/omdb-schema.json"], cwd=root)
assert (persistence / "omdb-schema-91.json").read_bytes() == old_bytes
old, current = json.loads(old_bytes), json.loads((persistence / "omdb-schema-94.json").read_text())
assert old["schema"] == current["schema"]
assert current["migrations"][:91] == old["migrations"]
assert current["migrations"][91] == {"id": "92", "name": "QueuedTurnInputIndexJsonValid"}
for name, expected in json.loads((persistence / "omdb-schema.json").read_text())["sources"].items():
    assert hashlib.sha256((root / name).read_bytes()).hexdigest() == expected, name
print(json.dumps({"sqlite": sqlite3.sqlite_version, "cases": len(cases), "matches": sorted(actual), "migration_sha256": sha, "prior_schema_byte_exact": True, "physical_table_shape_unchanged": True, "source_hashes_verified": len(current["sources"]), "query_plan": plan}))
