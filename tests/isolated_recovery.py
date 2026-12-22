"""Live sandbox test with a fake streaming endpoint. Requires Apple container."""
import http.server, json, os, sqlite3, subprocess, tempfile, threading, time
from pathlib import Path

seen = []


class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        seen.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(item):
            self.wfile.write(("data: " + json.dumps(item) + "\n\n").encode())

        n = len(seen)
        if n >= 4:
            emit({"error": {"message": "authentication failed sentinel-secret"}})
            return
        cmd = "touch forbidden" if n < 3 else "mkdir -p Sources; echo once >> Sources/Preview.swift"
        call = dict(index=0, id=str(n), function=dict(name="bash", arguments=json.dumps(dict(command=cmd))))
        reason = [None, "length", "tool_calls"][n-1]
        emit(dict(choices=[dict(delta=dict(tool_calls=[call]), finish_reason=reason)]))
        if n == 1:
            emit({"error": {"message": "server temporarily unavailable sentinel-secret"}})
        else:
            emit(dict(usage=dict(prompt_tokens=20, completion_tokens=73), choices=[]))
            self.wfile.write(b"data: [DONE]\n\n")


with tempfile.TemporaryDirectory() as tmp, http.server.HTTPServer(("127.0.0.1", 0), Model) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    root = Path(tmp).resolve()
    project = root / "project"
    project.mkdir(mode=0o755)
    env = dict(os.environ, PAPER_HOME=str(root/"home"))
    with subprocess.Popen([os.environ.get("PAPER_TEST_BIN","target/debug/paperaerod"), "--stdio"],
                          env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        def api(op, **kw):
            print(json.dumps(dict(id=1, body=dict(op=op, **kw))), file=proc.stdin, flush=True)
            for line in proc.stdout:
                row = json.loads(line)
                if row.get("id")==1:
                    assert not row.get("error"), row
                    return row["data"]
            raise RuntimeError("daemon exited")

        try:
            pid = api("project",path=str(project))
            ep = api("endpoint",name="fixture",model="muse-glimmer",prices=[0,0,0],
                     url=f"http://127.0.0.1:{server.server_port}/v1")
            stages = [dict(title="M0",check="test -s Sources/main.swift && test -s Sources/Preview.swift && test -s Tests/main.swift")]
            task = "Test isolated M0 retry behavior in a disposable workspace."
            plan = api("saveManager",id=pid,objective=task,version=api("manager",id=pid)["version"],stages=stages)
            sid = api("start",id=pid,endpoint=ep,task=task,goal=dict(managerVersion=plan["version"],stages=stages,review=True,confirm=True,isolatedM0=True))
            db = sqlite3.connect(root/"home/state.db")
            for _ in range(120):
                row = db.execute("select status,result,state,error from sessions,goals,supervisor_jobs").fetchone()
                if row[2] == "blocked":
                    break
                time.sleep(.5)
            print(row)
            assert row == ("failed","blocked","blocked","Provider stream error (rejected)")
            assert len(seen)==4 and not (project/"forbidden").exists()
            assert (project/"Sources/Preview.swift").read_text()=="once\n"
            assert "write sources/main.swift" in str(seen[-1]).lower()
            assert 73 in [r[0] for r in db.execute("select output from model_usage where outcome='incomplete'")]
            assert "sentinel-secret" not in str(api("state",id=sid))
            print("PASS transient retry, late usage, no partial dispatch, current progress, terminal state and redaction")
        finally:
            proc.stdin.close()
