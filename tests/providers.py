"""Test registration and reviewer transports with a private test HOME and no cloud calls."""

import json, os, pathlib, subprocess, tempfile, time, sqlite3

fixture = """#!/usr/bin/env python3
import sys, json, os
kind=os.path.basename(sys.argv[0])
if kind=="acp":
 for line in sys.stdin:
  req=json.loads(line)
  result={"protocolVersion":1,"sessionId":"fixture"}
  if req["method"]=="session/prompt":
   assert "fixture prompt" in req["params"]["prompt"][0]["text"]
   print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"fixture","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"fixture review"}}}}),flush=True)
   result={"stopReason":"end_turn"}
  print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":result}),flush=True)
else:
 assert "fixture prompt" in sys.stdin.read()
 if kind=="codex":assert "read-only" in sys.argv
 if kind=="claude":assert "--tools" in sys.argv and "" in sys.argv
 print('{"type":"text","part":{"text":"fixture review"}}' if kind=="opencode" else "fixture review")
"""
with tempfile.TemporaryDirectory() as tmp:
    home = pathlib.Path(tmp)
    directory = home / ".local/bin"
    directory.mkdir(parents=True)
    project = home / "sample"
    project.mkdir()
    state = home / "state"
    state.mkdir()
    with sqlite3.connect(state / "state.db") as db:
        db.execute(
            "create table endpoints (id text primary key, name text, base_url text, keychain_service text, default_model text,models_json text,created_at integer)"
        )
        db.execute(
            "insert into endpoints values('old','legacy','http://localhost',null,'legacy','[0,0,0]',0)"
        )
    agents = ["codex", "claude", "opencode", "acp"]
    for k in agents:
        path = directory / k
        path.write_text(fixture)
        path.chmod(0o700)
    with subprocess.Popen(
        ["target/debug/paperaerod", "--stdio"],
        env=dict(
            os.environ,
            HOME=tmp,
            PAPER_HOME=str(state),
            PAPER_ACP_BIN=str(directory / "acp"),
        ),
        text=True,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as d:

        def call(op, reject=False, **args):
            print(
                json.dumps({"id": "x", "body": dict(op=op, **args)}),
                file=d.stdin,
                flush=True,
            )
            for line in d.stdout:
                reply = json.loads(line)
                if "event" in reply:
                    continue
                assert ("error" in reply) == reject, reply
                return reply.get("data")
            raise RuntimeError("daemon stopped")

        try:
            assert call("state")["endpoints"][0]["kind"] == "compatible"
            pid = call("project", path=str(project))
            lan = call(
                "endpoint",
                kind="compatible",
                name="LAN",
                url="http://192.168.0.180:11434/v1",
                model="test",
                prices=[0, 0, 0],
            )
            assert any(e["id"] == lan for e in call("state")["endpoints"])
            call("remove", id=lan)

            def add(k, reject=False):
                return call(
                    "endpoint",
                    kind=k,
                    name=k,
                    model="test",
                    prices=[0, 0, 0],
                    reject=reject,
                )

            for k in ["chatgpt", "anthropic", "openai", "unknown"]:
                add(k, True)
            for k in ["apple", "ollama", *agents]:
                ep = add(k)
                if k in agents:
                    params = dict(id=pid, endpoint=ep, task="fixture prompt")
                    call("start", True, **params)
                    call("policy", True, id=pid, mode="strict", checker=ep)
                    session = call("start", confirmReview=True, **params)
                    for _ in range(100):
                        result = call("state", id=session)
                        if result["sessions"][0]["status"] != "running":
                            break
                        time.sleep(0.05)
                    assert result["sessions"][0]["status"] == "completed", result
                    assert result["messages"][-1]["content"].strip() == "fixture review"
                call("remove", id=ep)
                call("start", True, id=pid, endpoint=ep, task="cannot run")
            assert len(call("state")["endpoints"]) == 1
            print(
                "Legacy migration, provider validation, review confirmation, CLI and ACP fixtures passed"
            )
        finally:
            d.stdin.close()
