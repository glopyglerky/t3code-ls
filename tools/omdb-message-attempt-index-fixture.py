#!/usr/bin/env python3
"""In-memory SQLite oracle for retained 093/094 and shared native string-id cases."""
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess

root = Path(__file__).resolve().parents[1]
persistence = root / "apps/server/src/persistence"
fixture = json.loads((persistence / "fixtures/indexes-093-094.json").read_text())
db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, payload_json TEXT, ordinal INTEGER)")
db.execute("CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT, thread_id TEXT, run_attempt_id TEXT)")
shape = [db.execute(f"PRAGMA table_info({name})").fetchall() for name in ["orchestration_v2_projection_turn_items", "orchestration_v2_projection_provider_turns"]]
for filename in ["093_ProviderTurnAttemptIndex.ts", "094_TurnItemMessageOrdinalIndex.ts"]:
    text = (persistence / "Migrations" / filename).read_text()
    statements = re.findall(r"yield\* sql`([\s\S]*?)`", text)
    assert statements
    for statement in statements:
        assert "${" not in statement
        db.execute(statement)
for case in fixture["cases"]:
    db.execute("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?)", (case["thread"], case["kind"], case["raw"], case["ordinal"]))
# Application message identities are strings. Non-string and null JSON members
# do not identify conversation messages; this is the preserved native contract.
query = "SELECT json_extract(payload_json, '$.messageId'),MIN(ordinal) FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND type IN ('user_message','assistant_message') AND json_valid(payload_json) AND json_type(payload_json,'$.messageId')='text' GROUP BY json_extract(payload_json,'$.messageId')"
actual = [list(row) for row in db.execute(query, ("thread",))]
assert actual == fixture["expected"], actual
message_plan = db.execute("EXPLAIN QUERY PLAN " + query, ("thread",)).fetchall()
assert any("message_ordinal_idx" in row[3] for row in message_plan), message_plan
for row in [("a","thread","wanted"),("b","other","wanted"),("c","thread",None),("d","thread","different")]:
    db.execute("INSERT INTO orchestration_v2_projection_provider_turns VALUES (?,?,?)", row)
turn_query = "SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns WHERE run_attempt_id IN ('wanted','wanted') AND thread_id='thread'"
assert list(db.execute(turn_query)) == [("a",)]
attempt_plan = db.execute("EXPLAIN QUERY PLAN " + turn_query).fetchall()
assert any("attempt_idx" in row[3] for row in attempt_plan), attempt_plan
assert shape == [db.execute(f"PRAGMA table_info({name})").fetchall() for name in ["orchestration_v2_projection_turn_items", "orchestration_v2_projection_provider_turns"]]
old = subprocess.check_output(["git", "show", "c1beb4bdfb83299df6c95dbd6d036e7fc61477d3:apps/server/src/persistence/omdb-schema.json"], cwd=root)
assert (persistence / "omdb-schema-92.json").read_bytes() == old
previous, middle, current = [json.loads((persistence / name).read_text()) for name in ["omdb-schema-92.json","omdb-schema-93.json","omdb-schema-94.json"]]
assert current["schema"] == previous["schema"] == middle["schema"]
assert current["migrations"][:92] == previous["migrations"] and current["migrations"][:93] == middle["migrations"]
for name, digest in json.loads((persistence / "omdb-schema.json").read_text())["sources"].items():
    assert hashlib.sha256((root/name).read_bytes()).hexdigest() == digest, name
print(json.dumps({"sqlite":sqlite3.sqlite_version,"string_id_vectors":len(fixture["cases"]),"message_ordinals":actual,"message_plan":message_plan,"attempt_plan":attempt_plan,"exact_schema_92":True,"exact_schema_93_prefix":True,"table_shape_unchanged":True,"source_hashes":len(current["sources"])}))
