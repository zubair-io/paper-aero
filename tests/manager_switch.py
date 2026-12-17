#!/usr/bin/env python3
"""Standalone offline regression test: goal_checks evidence must keep the
model/provider/digest it was recorded with, even after the session switches
provider/model.

Uses only the Python standard library, an in-memory sqlite3 database and the
real DDL from src/schema.sql (read at runtime). The manager_evidence rows are
populated by the `manager_attribute` trigger defined in that schema.
"""

import sqlite3
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMA = REPO_ROOT / "src" / "schema.sql"

FIXTURE = """
insert into projects(id,name,root_path,created_at)
  values('p','Test','/tmp/test',0);
insert into endpoints(id,name,base_url,default_model,models_json,created_at)
  values('e','First','local','alpha','[]',0),
        ('f','Second','local','beta','[]',0);
insert into sessions(id,project_id,endpoint_id,model,container_name,task,status,created_at)
  values('s','p','e','alpha','fixture','test','running',0);
insert into goals(session_id,check_cmd,required_mac,review,since_log)
  values('s','true','',1,0);
insert into goal_plans(session_id,stages)
  values('s','[{"title":"Inspect","check":"true"}]');
insert into manager_runs(session_id,project_id,version,objective,stages,task,model,provider)
  values('s','p',1,'test','[]','test','alpha','First');
insert into goal_checks(id,session_id,version,stage,result,digest,evidence)
  values('one','s',1,0,'passed','v1','first');
-- session switches provider and model between the two checks
update sessions set model='beta', endpoint_id='f' where id='s';
insert into goal_checks(id,session_id,version,stage,result,digest,evidence)
  values('two','s',1,0,'passed','v2','second');
"""


def build_db():
    if not SCHEMA.is_file():
        raise AssertionError(f"schema not found at {SCHEMA}")
    db = sqlite3.connect(":memory:")
    db.executescript(SCHEMA.read_text())
    db.executescript(FIXTURE)
    return db


def main():
    db = build_db()
    rows = db.execute(
        "select model, provider, digest from manager_evidence order by rowid"
    ).fetchall()

    expected = [("alpha", "First", "v1"), ("beta", "Second", "v2")]
    assert rows == expected, f"attribution drifted across provider switch: {rows!r}"
    assert len(rows) == 2, f"expected 2 evidence rows, got {len(rows)}"
    assert rows[0] != rows[1], "rows must carry distinct model/provider/digest"

    # Ordering is preserved: rowid order matches the goal_checks insertion order.
    ordered = db.execute(
        "select goal_check_id, model, provider, digest from manager_evidence order by rowid"
    ).fetchall()
    assert [r[0] for r in ordered] == ["one", "two"], ordered
    assert [(r[1], r[2], r[3]) for r in ordered] == expected, ordered

    # The first row still reflects the state at insertion time, not the session now.
    session_model, endpoint_name = db.execute(
        "select s.model, e.name from sessions s join endpoints e on e.id=s.endpoint_id"
        " where s.id='s'"
    ).fetchone()
    assert (session_model, endpoint_name) == ("beta", "Second"), (session_model, endpoint_name)
    assert ordered[0][1:3] == ("alpha", "First"), ordered[0]
    assert ordered[0][1:3] != (session_model, endpoint_name), "first row must not follow the switch"

    # Stage title/check come from goal_plans and are preserved on both rows too.
    meta = db.execute(
        "select goal_check_id, stage, title, check_cmd, version, plan_version"
        " from manager_evidence order by rowid"
    ).fetchall()
    assert meta == [
        ("one", 0, "Inspect", "true", 1, 1),
        ("two", 0, "Inspect", "true", 1, 1),
    ], meta

    db.close()
    print(
        "PASS tests/manager_switch.py: 2 goal_checks kept their own "
        "(model, provider, digest) across a session provider/model switch"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
