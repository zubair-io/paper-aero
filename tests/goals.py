"""Exercise the real offline VM with a scripted model and a private database."""

import base64
import http.server
import sys
import json
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import threading
import time


class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        messages = json.loads(self.rfile.read(int(self.headers["Content-Length"])))[
            "messages"
        ]
        task = messages[1]["content"]
        assert "persistent goal" in messages[0]["content"]
        delta = {"content": "Done. I wrote a prep document."}
        if task == "missing-capability" and len(messages) == 2:
            command = "paper-mac request fixture-capability"
        elif task == "build-turn":
            if "Build attempt overdue" in str(messages[-1].get("content")):
                command = "paper-mac ios-static sample main.m"
            elif any(
                "Build attempt overdue" in str(m.get("content")) for m in messages
            ):
                command = ""
            else:
                command = "pwd"
        elif task == "feedback" and len(messages) == 2:
            command = 'test "$CARGO_NET_OFFLINE" = true && (echo "cargo offline mode"; exit 17) | tail -1'
        elif (
            task == "feedback"
            and "exit 17" in messages[-1]["content"]
            and "paper-mac list" in messages[-1]["content"]
        ):
            command = "touch feedback-received"
        elif task == "inspect":
            command = (
                ""
                if any("Build checkpoint." in str(m.get("content")) for m in messages)
                else "pwd"
            )
        elif task == "budget":
            command = "true"
        elif ("expire" in task or task == "deny") and len(messages) == 2:
            command = "paper-mac ios-run Example 2>&1 | grep error; echo DONE"
        elif task == "diagnostic" and "Milestone 2 of 2" in messages[0]["content"]:
            command = (
                ""
                if any("Runner diagnostic" in str(m.get("content")) for m in messages)
                else "pwd"
            )
        elif task in ("static", "short", "diagnostic") and len(messages) == 2:
            command = "paper-mac ios-static sample main.m photos"
        elif task == "public" and len(messages) == 2:
            command = "paper-mac source Glass-HQ/gpui 650aab59d54f4f6f85d42c965831935568ac1162"
        elif task in ("deny", "simulator", "expire", "cancel") and len(messages) == 2:
            command = "paper-mac ios-run Example"
        elif "recover" in task and "Verification attempt" in messages[-1]["content"]:
            command = "paper-mac list && echo verified > result"
        else:
            command = ""
        if command:
            delta = {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "a",
                        "function": {
                            "name": "bash",
                            "arguments": json.dumps(
                                {"command": command, "timeout_sec": 600}
                            ),
                        },
                    }
                ]
            }
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(
            (
                "data: "
                + json.dumps({"choices": [{"delta": delta}]})
                + "\n\ndata: [DONE]\n\n"
            ).encode()
        )


with tempfile.TemporaryDirectory() as folder:
    root = pathlib.Path(folder) / "project"
    root.mkdir()
    simulator = "--simulator" in sys.argv
    if simulator:
        (root / "App.swift").write_text("""import SwiftUI
    @main struct Example: App { var body: some Scene { WindowGroup { Text("Paper Aero Simulator test").font(.title) } } }
    """)
        subprocess.run(
            [
                "ruby",
                "-rxcodeproj",
                "-e",
                """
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
    """,
            ],
            cwd=root,
            check=True,
        )
    else:
        (root / "Example.xcodeproj").mkdir()
    if "--static" in sys.argv:
        (root / "derived").mkdir()
        (root / "derived/Cargo.toml").write_text(
            '[package]\nname="derived"\nversion="0.1.0"\nedition="2021"\n[lib]\npath="lib.rs"\ncrate-type=["staticlib"]\n[dependencies]\nsample={path=".."}\n'
        )
        (root / "derived/lib.rs").write_text("pub fn answer()->i32{sample::value()}")
        (root / "photos").mkdir()
        (root / "photos" / "probe.dng").write_bytes(b"fixture-marker")
        (root / "photos" / "private.txt").write_bytes(b"excluded")
        (root / "Cargo.toml").write_text(
            '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n[lib]\npath="lib.rs"\ncrate-type=["staticlib","rlib"]\n[workspace]\nmembers=["derived"]\n'
        )
        (root / "lib.rs").write_text(
            '#[no_mangle] pub extern "C" fn value()->i32 { 42 }'
        )
        (root / "main.m").write_text("""#import <UIKit/UIKit.h>
extern int value(void);
@interface Delegate : UIResponder <UIApplicationDelegate>
@property (strong,nonatomic) UIWindow* window;
@end
@implementation Delegate
- (BOOL)application:(UIApplication*)app didFinishLaunchingWithOptions:(NSDictionary*)opts {
 self.window=[[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
 UIViewController *vc=[UIViewController new];
 UILabel *label=[[UILabel alloc] initWithFrame:self.window.bounds];
 NSString *docs=NSSearchPathForDirectoriesInDomains(NSDocumentDirectory,NSUserDomainMask,YES).firstObject;
 NSData *probe=[NSData dataWithContentsOfFile:[docs stringByAppendingPathComponent:@"probe.dng"]];
 if (![probe isEqualToData:[@"fixture-marker" dataUsingEncoding:NSUTF8StringEncoding]] ||
     [[NSFileManager defaultManager] fileExistsAtPath:[docs stringByAppendingPathComponent:@"private.txt"]]) abort();
 label.text=[NSString stringWithFormat:@"Rust result %d, fixture verified",value()];
 label.textAlignment=NSTextAlignmentCenter;
 vc.view.backgroundColor=UIColor.whiteColor;
 [vc.view addSubview:label];self.window.rootViewController=vc;
 [self.window makeKeyAndVisible];return YES;
}
@end
int main(int argc,char**argv){@autoreleasepool{return UIApplicationMain(argc,argv,nil,@"Delegate");}}
""")
    model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    with subprocess.Popen(
        ["target/debug/paperaerod", "--stdio"],
        env=dict(os.environ, PAPER_HOME=folder + "/db"),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as daemon:

        def api(op, **body):
            print(
                json.dumps({"id": 1, "body": dict(op=op, **body)}),
                file=daemon.stdin,
                flush=True,
            )
            for line in daemon.stdout:
                reply = json.loads(line)
                if "id" in reply:
                    assert "error" not in reply, reply
                    return reply["data"]
            raise RuntimeError("daemon closed")

        try:
            project = api("project", path=str(root), folders=[])
            endpoint = api(
                "endpoint",
                name="Goal model",
                url=f"http://127.0.0.1:{model.server_port}/v1",
                model="fixture",
                prices=[0, 0, 0],
            )

            def run(task, goal, expected):
                sid = api("start", id=project, endpoint=endpoint, task=task, goal=goal)
                for _ in range(
                    3600
                    if task
                    in (
                        "simulator",
                        "static",
                        "short",
                        "diagnostic",
                        "public",
                        "expire",
                    )
                    else 300
                ):
                    state = api("state", id=sid)
                    row = state["sessions"][0]
                    if row["status"] == "waiting_approval":
                        log = state["audit"][0]
                        assert log["binary"] == "paper-mac"
                        if task == "expire":
                            time.sleep(0.25)
                            continue
                        if task == "cancel":
                            api("stop", id=sid)
                            time.sleep(0.25)
                            continue
                        if not log["human_decision"]:
                            expected_args = {
                                "diagnostic": ["ios-compile", "derived"]
                                if row["stage"] == 1
                                else ["ios-static", "sample", "main.m", "photos"],
                                "static": ["ios-static", "sample", "main.m", "photos"],
                                "build-turn": ["ios-static", "sample", "main.m"],
                                "public": [
                                    "source",
                                    "Glass-HQ/gpui",
                                    "650aab59d54f4f6f85d42c965831935568ac1162",
                                ],
                            }.get(
                                "static" if task == "short" else task,
                                ["ios-run", "Example"],
                            )
                            assert json.loads(log["args_json"]) == expected_args
                            assert log["relative_cwd"] == ""
                            api(
                                "decide",
                                id=log["id"],
                                allow=task
                                in ("static", "short", "diagnostic", "public")
                                or (simulator and task == "simulator"),
                            )
                    elif row["status"] != "running":
                        if row["status"] != expected:
                            print(
                                [
                                    m["content"][-1000:]
                                    for m in state["messages"]
                                    if m["role"] == "tool"
                                ],
                                flush=True,
                            )
                        assert row["status"] == expected, row
                        if task in ("expire", "deny"):
                            result = next(m["content"] for m in state["messages"] if m["role"] == "tool")
                            assert "DONE" in result and "exit 0" in result, result
                            assert "Runner: Mac operation" in result, result
                            assert ("expired." if task == "expire" else "declined.") in result, result
                        print(task, row["status"], row["attempts"], flush=True)
                        return row
                    time.sleep(0.15)
                raise AssertionError("goal timed out")

            assert (
                run("pipeline", {"check": "false | tail -1"}, "blocked")["attempts"]
                == 2
            )
            assert run("premature", {"mac": "ios-run"}, "blocked")["attempts"] == 2
            assert run("deny", {"mac": "ios-run"}, "blocked")["attempts"] == 1
            check = {"check": "grep -qx verified result"}
            assert run("recover", check, "completed")["attempts"] == 2
            review = run("manual", dict(check, review=True), "review")
            changed = root / "changed"
            changed.write_text("changed after verification")
            try:
                api("acceptGoal", id=review["id"])
            except AssertionError as error:
                assert "Project changed" in str(error), error
            else:
                raise AssertionError("Accepted stale evidence")
            changed.unlink()
            api("acceptGoal", id=review["id"])
            assert api("state")["sessions"][0]["status"] == "completed"
            # A previous passing file check cannot prove a follow-up deployment.
            api("chat", id=review["id"], text="deploy to my phone", project=project,
                endpoint=endpoint, currentModel=review["model"])
            for _ in range(200):
                next_turn = api("state", id=review["id"])["sessions"][0]
                if next_turn["status"] != "running":
                    break
                time.sleep(0.1)
            assert next_turn["status"] == "blocked", next_turn
            assert next_turn["required_mac"] == "xcode-open" and not next_turn["check_cmd"]
            assert "Sandbox check exited 0" not in next_turn["evidence"]
            missing = run("missing-capability", dict(check="true"), "blocked")
            assert "fixture-capability" in missing["evidence"]
            sequence = run(
                "sequence",
                dict(
                    stages=[
                        dict(title="first", check="true"),
                        dict(title="next", check="test -f result"),
                    ]
                ),
                "completed",
            )
            assert sequence["stage"] == 1 and len(api("checks", id=sequence["id"])) == 2
            assert (
                run("feedback", dict(check="test -f feedback-received"), "completed")[
                    "steps"
                ]
                == 2
            )
            inspected = run("inspect", dict(mac="ios-run", commands=24), "blocked")
            assert inspected["steps"] == 12, inspected
            budget = run("budget", dict(check="false", commands=1), "paused")
            assert budget["spent_ms"] > 0
            db = sqlite3.connect(folder + '/db/state.db')
            try:
                rows = db.execute(
                    "SELECT COUNT(*) FROM tool_receipts "
                    "WHERE session_id = ? AND status = 'running'",
                    (budget["id"],),
                ).fetchone()
                assert rows[0] == 0, rows
            finally:
                db.close()
            api("extendGoal", id=budget["id"])
            after = api("state")["sessions"][0]
            assert after["allowance"] == 61 and after["spent_ms"] == budget["spent_ms"]
            assert after["time_limit_ms"] == budget["time_limit_ms"] == 3600000
            try:
                api("extendGoal", id=budget["id"])
            except AssertionError as error:
                assert "exhausted budgets" in str(error)
            else:
                raise AssertionError("Duplicate budget grant")
            cancelled = run("cancel", dict(mac="ios-run"), "killed")
            assert api("operations", id=cancelled["id"])[0]["status"] == "cancelled"
            if "--expiry" in sys.argv:
                paused = run("expire", dict(mac="ios-run"), "paused")
                assert api("operations", id=paused["id"])[0]["status"] == "expired"
                assert paused["attempts"] == 0
                old = api("operations", id=paused["id"])[0]["id"]
                api("restart", id=paused["id"], endpoint=endpoint)
                for _ in range(120):
                    now = api("state", id=paused["id"])
                    if now["sessions"][0]["status"] == "waiting_approval":
                        fresh = now["audit"][0]
                        assert fresh["id"] != old and not fresh["human_decision"]
                        api("decide", id=fresh["id"], allow=False)
                        try:
                            api("decide", id=fresh["id"], allow=True)
                        except AssertionError as error:
                            assert "Already resolved" in str(error)
                        else:
                            raise AssertionError("Accepted duplicate decision")
                        break
                    time.sleep(0.2)
                else:
                    raise AssertionError("No fresh approval on resume")
                for _ in range(120):
                    if (
                        api("state", id=paused["id"])["sessions"][0]["status"]
                        == "blocked"
                    ):
                        break
                    time.sleep(0.2)
                else:
                    raise AssertionError("Refusal did not block")
                print(
                    "Resume requested fresh permission and rejected duplicate decision",
                    flush=True,
                )
            if "--public" in sys.argv:
                run(
                    "public",
                    dict(
                        mac="source",
                        check="test -f /sources/650aab59d54f4f6f85d42c965831935568ac1162/Cargo.toml && ! touch /sources/forbidden",
                    ),
                    "completed",
                )
            if "--static" in sys.argv:
                denied = run(
                    "build-turn", dict(mac="ios-static", commands=35), "blocked"
                )
                assert (
                    denied["steps"] == 25
                    and api("operations", id=denied["id"])[0]["status"] == "declined"
                )
                row = run(
                    "static",
                    dict(
                        stages=[
                            dict(title="Verify delivery", mac="ios-static", rawFiles=1)
                        ]
                    ),
                    "review",
                )
                receipt = api("operations", id=row["id"])[0]
                assert (
                    receipt["file_count"] == 1
                    and receipt["byte_count"] == 14
                    and len(receipt["fixture_digest"]) == 64
                )
                item = api("state")["audit"][0]
                data = api("simulatorShot", id=item["id"])
                pathlib.Path("target/rust-sim.png").write_bytes(
                    base64.b64decode(data.split(",")[1])
                )
                diagnostic = run(
                    "diagnostic",
                    dict(
                        stages=[
                            dict(title="Launch sample", mac="ios-static"),
                            dict(title="Launch derived", mac="ios-static"),
                        ]
                    ),
                    "blocked",
                )
                op = api("operations", id=diagnostic["id"])[0]
                assert op["status"] == "succeeded" and json.loads(op["args_json"]) == [
                    "ios-compile",
                    "derived",
                ], op
                short = run(
                    "short",
                    dict(
                        stages=[
                            dict(title="Wrong workload", mac="ios-static", rawFiles=200)
                        ]
                    ),
                    "blocked",
                )
                assert "exactly 200" in short["evidence"]
                assert api("operations", id=short["id"])[0]["status"] == "succeeded"
            if simulator:
                run("simulator", {"mac": "ios-run"}, "review")
                item = api("state")["audit"][0]
                data = api("simulatorShot", id=item["id"])
                png = base64.b64decode(data.split(",")[1])
                assert png.startswith(b"\x89PNG")
                pathlib.Path("target/simulator.png").write_bytes(png)
        finally:
            daemon.stdin.close()
            model.shutdown()
