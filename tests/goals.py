"""Exercise the real offline VM with a scripted model and a private database."""
import base64
import http.server
import sys
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import time


class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        messages = json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"]
        task = messages[1]["content"]
        assert "persistent goal" in messages[0]["content"]
        delta = {"content": "Done. I wrote a prep document."}
        if task in ("deny","simulator") and len(messages) == 2:
            command = "paper-mac ios-run Example"
        elif "recover" in task and "Verification attempt" in messages[-1]["content"]:
            command = "paper-mac list && echo verified > result"
        else:
            command = ""
        if command:
            delta = {"tool_calls": [{"index": 0, "id": "a", "function": {
                "name": "bash", "arguments": json.dumps({"command": command, "timeout_sec":600})}}]}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(("data: " + json.dumps({"choices": [{"delta": delta}]}) + "\n\ndata: [DONE]\n\n").encode())


with tempfile.TemporaryDirectory() as folder:
    root = pathlib.Path(folder) / "project"
    root.mkdir()
    simulator = "--simulator" in sys.argv
    if simulator:
        (root/'App.swift').write_text("""import SwiftUI
    @main struct Example: App { var body: some Scene { WindowGroup { Text("Paper Aero Simulator test").font(.title) } } }
    """)
        subprocess.run(['ruby','-rxcodeproj','-e',"""
    p=Xcodeproj::Project.new('Example.xcodeproj')
    t=p.new_target(:application,'Example',:ios,'17.0')
    t.add_file_references([p.main_group.new_file('App.swift')])
    t.build_configurations.each do |c|
     c.build_settings.merge!({'SWIFT_VERSION'=>'5.0','PRODUCT_BUNDLE_IDENTIFIER'=>'local.paperaero.fixture','GENERATE_INFOPLIST_FILE'=>'YES','INFOPLIST_KEY_UILaunchScreen_Generation'=>'YES','INFOPLIST_KEY_UIApplicationSceneManifest_Generation'=>'YES'})
    end
    p.save
    scheme=Xcodeproj::XCScheme.new
    scheme.configure_with_targets(t,t)
    scheme.save_as(p.path,'Example',true)
    """],cwd=root,check=True)
    else:
        (root / "Example.xcodeproj").mkdir()
    model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    with subprocess.Popen(["target/debug/paperaerod", "--stdio"],
                          env=dict(os.environ, PAPER_HOME=folder+"/db"),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as daemon:
        def api(op, **body):
            print(json.dumps({"id": 1, "body": dict(op=op, **body)}), file=daemon.stdin, flush=True)
            for line in daemon.stdout:
                reply = json.loads(line)
                if "id" in reply:
                    assert "error" not in reply, reply
                    return reply["data"]
            raise RuntimeError("daemon closed")

        try:
            project = api("project", path=str(root), folders=[])
            endpoint = api("endpoint", name="Goal model", url=f"http://127.0.0.1:{model.server_port}/v1",
                           model="fixture", prices=[0, 0, 0])
            def run(task, goal, expected):
                sid = api("start", id=project, endpoint=endpoint, task=task, goal=goal)
                for _ in range(3600 if task=="simulator" else 300):
                    state = api("state", id=sid)
                    row = state["sessions"][0]
                    if row["status"] == "waiting_approval":
                        log = state["audit"][0]
                        assert log["binary"] == "paper-mac"
                        if not log["human_decision"]:
                            assert json.loads(log["args_json"]) == ["ios-run", "Example"]
                            assert log['relative_cwd'] == ""
                            api("decide", id=log["id"], allow=simulator and task=="simulator")
                    elif row["status"] != "running":
                        assert row["status"] == expected, row
                        print(task, row["status"], row["attempts"], flush=True)
                        return row
                    time.sleep(.15)
                raise AssertionError("goal timed out")

            assert run("pipeline", {"check":"false | tail -1"}, "blocked")["attempts"] == 2
            assert run("premature", {"mac": "ios-run"}, "blocked")["attempts"] == 2
            assert run("deny", {"mac": "ios-run"}, "blocked")["attempts"] == 1
            check = {"check": "grep -qx verified result"}
            assert run("recover", check, "completed")["attempts"] == 2
            review = run("manual", dict(check, review=True), "review")
            api("acceptGoal", id=review["id"])
            assert api("state")["sessions"][0]["status"] == "completed"
            if simulator:
                run("simulator", {"mac":"ios-run"}, "review")
                item = api("state")["audit"][0]
                data = api("simulatorShot", id=item["id"])
                png = base64.b64decode(data.split(",")[1])
                assert png.startswith(b"\x89PNG")
                pathlib.Path("target/simulator.png").write_bytes(png)
        finally:
            daemon.stdin.close()
            model.shutdown()
