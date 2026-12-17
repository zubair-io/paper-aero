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
        assert "/folders/Reference files" in msgs[0]["content"]
        assert "/folders/Editable" in msgs[0]["content"]
        assert str(reference) not in msgs[0]["content"]
        if "resume question" in msgs[1]["content"] and len(msgs) == 2:
            for expected in [
                "fixture response",
                "child done",
                "passed",
                "resume question",
                "git --version",
            ]:
                assert expected in msgs[1]["content"], expected
            if "steer now" in msgs[1]["content"]:
                assert "steering received" in msgs[1]["content"]
                delta = {"content": "model switched"}
            else:
                time.sleep(1.2)
                delta = {"content": "history received"}
        elif msgs[-1]["content"] == "steer now":
            assert msgs[-2]["role"] == "assistant"
            delta = {"content": "steering received"}
        elif msgs[1]["content"] == "child":
            if msgs[-1]["role"] == "tool":
                assert "fixture" in msgs[-1]["content"] and "managed" not in msgs[-1]["content"]
                delta = {"content": "child done"}
            else:
                delta = {"tool_calls": [{"index": 0, "id": "child-list", "function": {
                    "name": "bash", "arguments": json.dumps({"command": "mcp list"})
                }}]}
        elif msgs[-1]["role"] == "tool":
            result = msgs[-1]["content"]
            print(result[:800], flush=True)
            delta = {
                "content": "passed"
                if all(
                    x in result
                    for x in [
                        "child done",
                        "reference-visible",
                        "read-only-enforced",
                        "sibling-hidden",
                        "/workspace\n",
                        "uid=501",
                        "blocked",
                        "[meter:",
                        "git version",
                        "gh version",
                        "inputSchema",
                        "fixture response",
                    ]
                )
                else "bad result"
            }
        else:
            command = (
                """cat '/folders/Reference files/nested/file'
touch '/folders/Reference files/unwanted' || echo read-only-enforced
echo editable > /folders/Editable/proof
test ! -e /folders/Unshared && echo sibling-hidden
"""
                + f"id; pwd; git --version; echo ok > proof; gh auth token; gh --version; mcp list; mcp tools managed; mcp call managed echo '{{}}'; mcp call managed restricted '{{}}'; mcp-call fixture echo '{{}}'; subagent spawn --model {ep}/test --task child"
            )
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

    reference = pathlib.Path(tmp) / "Reference files"
    (reference / "nested").mkdir(parents=True)
    (reference / "nested/file").write_text("reference-visible\n")
    editable = pathlib.Path(tmp) / "Editable"
    editable.mkdir()
    (pathlib.Path(tmp) / "Unshared").mkdir()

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
    (root / "removed").write_text("old")
    git("add", "file", "removed")
    git("commit", "-qm", "test")
    # A nested linked worktree has an absolute host-only .git pointer.
    nested = ".worktrees/nested"
    git("worktree", "add", "-q", "--detach", nested, "HEAD")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root).decode().strip()
    git("update-index", "--add", "--cacheinfo", f"160000,{head},{nested}")
    (root / nested / "file").write_text("nested edits")
    (root / "file").write_text("staged")
    git("add", "file")
    (root / "file").write_text("dirty")
    (root / "removed").unlink()
    (root / "untracked").write_text("private")
    index_before = (root / ".git/index").read_bytes()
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
            extras = [
                {"path": str(reference)},
                {"path": str(editable), "writable": True},
            ]
            subprocess.run(["git", "init", "-q", str(editable)], check=True)
            (editable / "file").write_text("editable-only")
            p = api("project", path=str(root), folders=extras)
            report = api("folder", id=p)
            repos = {row["mount"]: row for row in report["repositories"]}
            assert set(repos) == {"/workspace", "/folders/Editable"}
            assert "Modified  file" in repos["/workspace"]["status"]
            assert "Untracked  file" in repos["/folders/Editable"]["status"]
            assert report["checkpoint"]

            def reject(folders):
                try:
                    api("saveFolders", id=p, folders=folders)
                except urllib.error.HTTPError as e:
                    assert e.code == 400
                else:
                    raise AssertionError("Expected access change to fail")

            for invalid in [
                root,
                root / "api",
                pathlib.Path(tmp),
                reference / "nested",
                pathlib.Path(tmp) / "db",
            ]:
                reject(extras + [{"path": str(invalid)}])
            assert len(api("state")["folders"]) == 2
            def managed(scope):
                args = dict(scope=scope, name="managed")
                row = api("mcp", action="add", command=sys.executable,
                          args=[str(pathlib.Path("tests/mcp.py").resolve())], **args)[0]
                row = api("mcp", action="discover", revision=row["revision"], **args)[0]
                assert row["tools"] == ["echo", "restricted"]
                api("mcp", action="permissions", main=True, children=False,
                    tools=["echo"] if scope else ["restricted"], revision=row["revision"], **args)

            managed("")
            managed(p)
            ep = api(
                "endpoint",
                name="fixture",
                model="test",
                url="http://127.0.0.1:%d/v1" % server.server_port,
                prices=[2, 1, 5],
            )
            api("policy", id=p, mode="strict", checker=ep)
            k = api("start", id=p, endpoint=ep, cwd="api", task="run")
            reject([])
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
                            in [["fixture", "echo", "{}"], ["managed", "echo", "{}"]]
                        )
                        api("decide", id=log["id"], allow=True)
                if s["status"] not in ("running", "waiting_approval"):
                    break
                time.sleep(0.2)
            print(s, state["audit"])
            assert (
                s["status"] == "completed" and s["checkpoint"] and s["tokens_in"] == 200
            )
            decisions = {tuple(json.loads(log["args_json"])):log["verdict"]
                         for log in state["audit"] if log["binary"]=="mcp-call"}
            assert decisions[("managed","echo","{}")] == "ASK_HUMAN"
            assert decisions[("managed","restricted","{}")] == "DENY"
            checkpoint = s["checkpoint"]
            assert (root / ".git/index").read_bytes() == index_before
            assert (root / nested / "file").read_text() == "nested edits"

            def snapshot(*args):
                return subprocess.check_output(["git", *args], cwd=root).decode().strip()

            assert snapshot("show", checkpoint + ":file") == "dirty"
            assert snapshot("show", checkpoint + "^2:file") == "staged"
            assert snapshot("rev-parse", checkpoint + "^1") == head
            assert snapshot("rev-parse", checkpoint + ":" + nested) == head
            assert not snapshot("ls-tree", checkpoint, "removed", "untracked")
            assert (root / "proof").read_text() == "ok\n" and (
                root / "file"
            ).read_text() == "dirty"
            assert state["messages"][-1]["content"] == "passed"
            assert (editable / "proof").read_text() == "editable\n"
            assert not (reference / "unwanted").exists()

            def await_answer(text):
                for _ in range(180):
                    st = api("state", id=k)
                    row = next(t for t in st["sessions"] if t["id"] == k)
                    if row["status"] != "running":
                        assert row["status"] == "completed", row
                        assert st["messages"][-1]["content"] == text, st["messages"][-1]
                        return
                    time.sleep(0.1)
                raise AssertionError("chat timed out")

            args = dict(id=k, endpoint=ep, currentModel="test", project=p)
            for invalid in [
                dict(project="another"),
                dict(currentModel="wrong"),
                dict(text=" "),
            ]:
                try:
                    api("chat", **{**args, "text": "ignore", **invalid})
                    raise AssertionError("Invalid message accepted")
                except urllib.error.HTTPError as exc:
                    assert exc.code == 400
            assert api("chat", text="resume question", **args) == k
            for _ in range(150):
                if any(
                    m["content"] == "resume question" and m["role"] == "user"
                    for m in api("state", id=k)["messages"]
                ):
                    break
                time.sleep(0.05)
            assert api("chat", text="steer now", **args) == k
            await_answer("steering received")
            previous=api("spend",id=p,days=7)["rows"]
            assert previous and all(r["model"]=="test" and abs(r["usd"]-0.00025)<1e-10 for r in previous)
            api("setRates",id=ep,model="other",prices=[4,2,10])
            assert api("restart", id=k, endpoint=ep, model="other") == k
            await_answer("model switched")
            measured=api("spend",id=p,days=7)["rows"]
            assert measured[:len(previous)]==previous
            assert measured[-1]["model"]=="other" and abs(measured[-1]["usd"]-0.0005)<1e-10
            assert api("spend",id="missing",days=7)["rows"]==[]
            print("Active steering, follow-up and model history passed")
            api("saveFolders", id=p, folders=[{"path": str(editable)}])
            saved = api("state")["folders"]
            assert len(saved) == 1 and saved[0]["writable"] == 0
            api("saveFolders", id=p, folders=[])
            assert not api("state")["folders"]
            assert len(api("folder", id=p)["repositories"]) == 1
            assert (
                len(state["sessions"]) == 2 and state["audit"][-1]["exit_code"] == 126
            )
        finally:
            daemon.terminate()
