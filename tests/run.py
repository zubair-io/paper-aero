import sys, json, os, pathlib, subprocess, tempfile, threading, time, urllib.request, http.server


class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == "/v1/chat/completions"
        self.send_response(200)
        if "response_format" in payload:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {
                        "choices": [
                            {
                                "message": {
                                    "content": '{"verdict":"ASK_HUMAN","reason":"test"}'
                                }
                            }
                        ]
                    }
                ).encode()
            )
            return
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(**x):
            self.wfile.write(("data: " + json.dumps(x) + "\n\n").encode())

        msgs = payload["messages"]
        if msgs[1]["content"] == "child":
            delta = {"content": "child done"}
        elif msgs[-1]["role"] == "tool":
            result = msgs[-1]["content"]
            print(result[:800], flush=True)
            delta = {
                "content": "passed"
                if all(
                    x in result
                    for x in [
                        "child done",
                        "/workspace/api",
                        "uid=501",
                        "blocked",
                        "[meter:",
                        "git version",
                        "gh version",
                        "fixture response",
                    ]
                )
                else "bad result"
            }
        else:
            command = f"id; pwd; git --version; echo ok > proof; gh auth token; gh --version; mcp-call fixture echo '{{}}'; subagent spawn --model {ep}/test --cwd api --task child"
            send(
                choices=[
                    {
                        "delta": {
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "xyz",
                                    "function": {
                                        "name": "bash",
                                        "arguments": '{"command":',
                                    },
                                }
                            ]
                        }
                    }
                ]
            )
            delta = {
                "tool_calls": [
                    {"index": 0, "function": {"arguments": json.dumps(command) + "}"}}
                ]
            }
        send(choices=[{"delta": delta}])
        send(
            choices=[],
            usage={
                "prompt_tokens": 100,
                "completion_tokens": 20,
                "prompt_tokens_details": {"cached_tokens": 50},
            },
        )
        self.wfile.write(b"data: [DONE]\n\n")


with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp) / "project"
    (root / "api").mkdir(parents=True)

    def git(*args):
        subprocess.run(
            [
                "git",
                "-c",
                "user.email=test@example.org",
                "-c",
                "user.name=Tester",
                *args,
            ],
            cwd=root,
            check=True,
        )

    git("init", "-q")
    (root / "file").write_text("initial")
    git("add", "file")
    git("commit", "-qm", "test")
    (root / "file").write_text("dirty")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with subprocess.Popen(
        ["target/debug/paperaerod"],
        env=dict(os.environ, PAPER_HOME=tmp + "/db"),
        stdout=subprocess.PIPE,
        text=True,
    ) as daemon:
        try:
            url, token = daemon.stdout.readline().strip().split("#")

            def api(op, **params):
                req = urllib.request.Request(
                    url + "api",
                    json.dumps(dict(op=op, **params)).encode(),
                    {
                        "Content-Type": "application/json",
                        "Authorization": "Bearer " + token,
                    },
                )
                return json.load(urllib.request.urlopen(req, timeout=10))

            (pathlib.Path(tmp) / "db/mcp.json").write_text(
                json.dumps(
                    {
                        "fixture": {
                            "command": sys.executable,
                            "args": [str(pathlib.Path("tests/mcp.py").resolve())],
                            "tools": ["echo"],
                        }
                    }
                )
            )
            p = api("project", path=str(root))
            ep = api(
                "endpoint",
                name="fixture",
                model="test",
                url="http://127.0.0.1:%d/v1" % server.server_port,
                prices=[2, 1, 5],
            )
            api("policy", id=p, mode="strict", checker=ep)
            k = api("start", id=p, endpoint=ep, cwd="api", task="run")
            for i in range(300):
                state = api("state", id=k)
                s = state["sessions"][-1]
                for log in state["audit"]:
                    if log["verdict"] == "ASK_HUMAN" and not log["human_decision"]:
                        assert (
                            json.loads(log["args_json"]) == ["--version"]
                            and log["binary"] == "gh"
                        ) or (
                            log["binary"] == "mcp-call"
                            and json.loads(log["args_json"])
                            == ["fixture", "echo", "{}"]
                        )
                        api("decide", id=log["id"], allow=True)
                if s["status"] not in ("running", "waiting_approval"):
                    break
                time.sleep(0.2)
            print(s, state["audit"])
            assert (
                s["status"] == "completed" and s["checkpoint"] and s["tokens_in"] == 200
            )
            assert (root / "api/proof").read_text() == "ok\n" and (
                root / "file"
            ).read_text() == "dirty"
            assert state["messages"][-1]["content"] == "passed"
            assert (
                len(state["sessions"]) == 2 and state["audit"][-1]["exit_code"] == 126
            )
        finally:
            daemon.terminate()
