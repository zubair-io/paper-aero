"""Project Manager end to end: real SQLite, daemon and offline guests, local model fixture."""

import http.server
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time


partial_responses = [True]
verdict = "PASS"
repairing = False
repair_cmd = "cat view.txt"


class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if req["model"] == "reviewer":
            prompt = req["messages"][0]["content"]
            assert "Display a real RAW gallery" in prompt
            assert "grep -qx detail tap.txt" in prompt
        # Always claim success. The operator checks have to establish the truth.
        delta = {"content": verdict if req["model"] == "reviewer" else "Done."}
        task = req["messages"][1]["content"]
        command_for_worker = "cat view.txt"
        if repairing:
            if req["model"] == "coder" and "fixture defect" in task:
                command_for_worker = repair_cmd
            if req["model"] == "reviewer":
                assert "fixture defect" not in task
                if task == "Inspect view.txt":
                    delta = {"content": "BLOCK\nfixture defect"}
        if req["model"] == "lead" and work:
            command = work.pop(0)
            delta = {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "work" + str(len(work)),
                        "function": {
                            "name": "bash",
                            "arguments": json.dumps({"command": command}),
                        },
                    }
                ]
            }
        elif req["model"] in ("coder", "reviewer") and not any(
            m["role"] == "tool" for m in req["messages"]
        ):
            delta = {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "inspect",
                        "function": {
                            "name": "bash",
                            "arguments": json.dumps({"command": command_for_worker}),
                        },
                    }
                ]
            }
        event = {
            "choices": [{"delta": delta, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 10},
        }
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if partial_responses:
            partial_responses.pop()
            event["choices"][0] = {"delta":{"tool_calls":[{"index":0,"id":"truncated","function":{"name":"bash","arguments":json.dumps({"command":"touch should-not-run"})}}]}}
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
            return
        self.wfile.write(
            ("data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n").encode()
        )


def launch():
    return subprocess.Popen(
        [os.environ.get("PAPER_TEST_BIN", "target/debug/paperaerod"), "--stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        env=dict(os.environ, PAPER_HOME=str(base / "data")),
    )


def api(op, reject=False, **params):
    request = {"id": 123, "body": dict(op=op, **params)}
    print(json.dumps(request), file=daemon.stdin, flush=True)
    for line in daemon.stdout:
        answer = json.loads(line)
        if answer.get("id") == 123:
            if reject:
                assert answer.get("error"), (op, answer)
                return
            assert not answer.get("error"), (op, answer)
            return answer.get("data")
    raise AssertionError("helper exited")


def wait(sid):
    for _ in range(300):
        row = next(s for s in api("state")["sessions"] if s["id"] == sid)
        if row["status"] not in ("running", "waiting_approval"):
            return row
        time.sleep(0.2)
    raise AssertionError("session timed out")


def stop():
    daemon.stdin.close()
    daemon.wait(timeout=10)


with (
    tempfile.TemporaryDirectory() as tmp,
    http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as server,
):
    base = Path(tmp).resolve()
    root = base / "source"
    other = base / "other"
    root.mkdir()
    other.mkdir()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    daemon = launch()
    try:
        assets = base / "assets"
        assets.mkdir()
        pid = api("project", path=str(root), folders=[{"path": str(assets)}])
        peer = api("project", path=str(other))
        endpoint = api(
            "endpoint",
            name="Fixture",
            model="alpha",
            prices=[1, 1, 1],
            url=f"http://127.0.0.1:{server.server_port}/v1",
        )

        def board():
            return api("manager", id=pid)

        stages = [
            {"title": "Render a grid", "check": "grep -qx grid view.txt"},
            {"title": "Open a tile", "check": "grep -qx detail tap.txt"},
        ]
        objective = "Display the gallery"
        assert board()["version"] == 0
        saved = api(
            "saveManager", id=pid, version=0, objective=objective, stages=stages
        )
        assert saved["version"] == 1 and not saved["verified"]
        api(
            "saveManager",
            id=pid,
            version=0,
            objective="stale",
            stages=stages,
            reject=True,
        )
        goal = dict(managerVersion=1, stages=stages, review=True)
        args = dict(id=pid, endpoint=endpoint, task=objective)
        api("start", **args, goal=dict(goal, stages=stages[:1]), reject=True)
        api(
            "start",
            id=pid,
            endpoint=endpoint,
            task="Unrelated task",
            goal=goal,
            reject=True,
        )
        api("start", **args, goal=dict(goal, autoRepair=True), reject=True)
        api("start", **args, goal=dict(goal, review=False), reject=True)
        api("start", **args, goal=dict(goal, coder="unapproved/model"), reject=True)
        assert not api("state")["sessions"], "rejected launch left an orphan"
        (root / "view.txt").write_text("grid\n")
        (root / "tap.txt").write_text("detail\n")
        sid = api("start", **args, goal=goal)
        assert wait(sid)["status"] == "review"
        assert not (root/"should-not-run").exists()
        assert any("Incomplete provider stream" in str(m["content"]) for m in api("state",id=sid)["messages"])
        api("supervise", id=sid, recipe="managed", reject=True)
        api("supervise", id=sid, recipe="maple-m0", confirm=True, reject=True)
        api("supervise", id=sid, recipe="managed", confirm=True)
        for _ in range(50):
            record = api("supervision", id=sid)
            if record["job"]["state"] != "monitored":
                break
            time.sleep(0.2)
        assert record["job"]["state"] == "verified", record
        assert record["events"][0]["event"] == "finished verified"
        api("supervisorGrant", id=sid, confirm=True, inputs=record["inputs"], reject=True)
        before = board()
        assert before["verified"] and len(before["evidence"]) >= 2, before
        assert not api("manager", id=peer)["evidence"]
        stop()
        daemon = launch()
        assert api("supervision", id=sid)["events"] == record["events"]
        assert board()["verified"]
        api("restart", id=sid, endpoint=endpoint, model="beta")
        assert wait(sid)["status"] == "review"
        current = board()
        assert current["verified"] and {r["model"] for r in current["evidence"]} == {
            "alpha",
            "beta",
        }, current
        (assets / "design").write_text("changed")
        assert not board()["verified"]
        api("acceptGoal", id=sid, reject=True)
        (assets / "design").unlink()
        assert board()["verified"]
        (root / "view.txt").write_text("stock demo\n")
        assert not board()["verified"]
        api("acceptGoal", id=sid, reject=True)
        (root / "view.txt").write_text("grid\n")
        new = api(
            "saveManager",
            id=pid,
            version=1,
            objective="Display a real RAW gallery",
            stages=stages,
        )
        assert new["version"] == 2 and new["evidence"] and not new["verified"]
        assert all(not row["current"] for row in new["evidence"])
        api("acceptGoal", id=sid, reject=True)
        api("start", **args, goal=goal, reject=True)
        assert len(api("state")["sessions"]) == 1
        stop()
        daemon = launch()
        assert board()["version"] == 2 and not board()["verified"]
        fresh = api(
            "start",
            id=pid,
            endpoint=endpoint,
            task=new["objective"],
            goal=dict(goal, managerVersion=2),
        )
        assert wait(fresh)["status"] == "review" and board()["verified"]
        api("acceptGoal", id=fresh)
        api(
            "chat",
            id=fresh,
            project=pid,
            endpoint=endpoint,
            currentModel="alpha",
            text="Explain the check",
        )
        assert wait(fresh)["status"] == "review" and not board()["verified"]
        api("acceptGoal", id=fresh, reject=True)
        api("acknowledgeGoal", id=fresh)
        assert wait(fresh)["status"] == "acknowledged" and not board()["verified"]
        if os.getenv("PAPER_VISUAL_TEST"):
            from visual import exercise
            exercise(api,wait,root,pid,peer,endpoint,new,goal)
        roles = {}
        work = []
        for model in ("coder", "reviewer"):
            eid = api(
                "endpoint",
                name=model,
                model=model,
                prices=[1, 1, 1],
                url=f"http://127.0.0.1:{server.server_port}/v1",
            )
            api("delegate", id=pid, endpoint=eid, model=model, allow=True)
            roles[model] = eid + "/" + model
        assigned = dict(goal, managerVersion=2, **roles)
        skipped = api(
            "start", id=pid, endpoint=endpoint, task=new["objective"], goal=assigned
        )
        assert wait(skipped)["status"] == "blocked" and not board()["verified"]
        work = [
            f"subagent spawn --model {key} --task 'Inspect view.txt'"
            for key in roles.values()
        ]
        sequential = work[:]
        work = [f"child=$({work[0]} --async); {work[1]}; subagent wait $child"]
        overlap = api(
            "start",
            id=pid,
            endpoint=endpoint,
            task=new["objective"],
            model="lead",
            goal=assigned,
        )
        assert wait(overlap)["status"] == "blocked"
        assert [
            s["model"]
            for s in api("state")["sessions"]
            if s["parent_session_id"] == overlap
        ] == ["coder"]
        work = sequential + ["touch changed_after_review"]
        changed = api(
            "start",
            id=pid,
            endpoint=endpoint,
            task=new["objective"],
            model="lead",
            goal=assigned,
        )
        assert wait(changed)["status"] == "blocked" and not board()["verified"]
        assert not board()["runs"][0]["review"]["matches_source"]
        verdict = "BLOCK\nReview found an unrelated source change."
        work = sequential + [sequential[-1]]  # Retry without changing the blocked source.
        rejected = api(
            "start",
            id=pid,
            endpoint=endpoint,
            task=new["objective"],
            model="lead",
            goal=assigned,
        )
        actual = wait(rejected)
        assert actual["status"] == "blocked" and not board()["verified"], (
            actual["status"],
            board()["verified"],
        )
        assert board()["runs"][0]["review"]["verdict"] == "blocked"
        assert len([s for s in api("state")["sessions"]
                    if s["parent_session_id"] == rejected and s["model"] == "reviewer"]) == 1
        api("acceptGoal", id=rejected, reject=True)
        verdict = "Looks fine."
        work = sequential.copy()
        unclear = api("start", id=pid, endpoint=endpoint, task=new["objective"],
                      model="lead", goal=assigned)
        assert wait(unclear)["status"] == "blocked" and not board()["verified"]
        assert board()["runs"][0]["review"]["verdict"] == "inconclusive"
        verdict = "PASS"
        work = sequential.copy()
        lead = api(
            "start",
            id=pid,
            endpoint=endpoint,
            task=new["objective"],
            model="lead",
            goal=assigned,
        )
        done = wait(lead)
        assert board()["runs"][0]["review"]["verdict"] == "passed"
        assert board()["runs"][0]["review"]["matches_source"]
        assert done["status"] == "review" and done["steps"] == 4, done
        assert (
            board()["verified"] and board()["runs"][0]["reviewer"] == roles["reviewer"]
        )
        assert (
            len([r for r in api("state")["sessions"] if r["parent_session_id"] == lead])
            == 2
        )
        auto = dict(assigned, autoRepair=True)
        repairing = True

        def trial(cmd, outcome):
            global work, repair_cmd, verdict
            work = sequential.copy()
            repair_cmd = cmd
            verdict = outcome
            return api("start", id=pid, endpoint=endpoint, task=new["objective"],
                       model="lead", goal=auto)

        stable = trial("cat view.txt", "PASS")
        unchanged = wait(stable)
        assert unchanged["status"] == "blocked" and not board()["verified"]
        assert "no source change" in unchanged["evidence"]
        assert board()["runs"][0]["repair"] == "stopped"
        repeat = trial("touch still_bad", "BLOCK\nUnresolved")
        assert wait(repeat)["status"] == "blocked" and not board()["verified"]
        assert len([r for r in api("state")["sessions"] if r["parent_session_id"] == repeat]) == 4
        api("acceptGoal", id=repeat, reject=True)
        (root / "view.txt").write_text("wrong\n")
        false_pass = trial("touch unrelated_change", "PASS")
        assert wait(false_pass)["status"] == "blocked" and not board()["verified"]
        assert board()["runs"][0]["review"]["verdict"] == "passed"
        api("acceptGoal", id=false_pass, reject=True)
        fixed = trial("echo grid > view.txt", "PASS")
        result = wait(fixed)
        assert result["status"] == "review", result
        assert board()["runs"][0]["repair"] == "reviewed"
        assert board()["verified"] and (root / "view.txt").read_text() == "grid\n"
        assert len([r for r in api("state")["sessions"] if r["parent_session_id"] == fixed]) == 4
        assert len([c for c in board()["evidence"] if c["current"]]) == 2
        if os.getenv("PAPER_MERGE_TEST"):
            from merge import exercise
            stop()
            os.environ["PATH"]=str(base/"tools")+os.pathsep+os.environ["PATH"]
            daemon=launch()
            work=[]
            exercise(api,wait,root,pid,endpoint,work)
        print("PASS automatic repair, unchanged input, repeat block and fresh verification")
        print("PASS assigned workers, skipped delegation, shared budget")
        print(
            "PASS restart, model switch, scoped history, stale input, revision and acceptance"
        )
    finally:
        stop()
        server.shutdown()
