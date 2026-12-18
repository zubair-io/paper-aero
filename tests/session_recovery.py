"""Black-box M0 exercise. Run in the repo root with PAPER_TEST_BIN set."""

import http.server, json, os, subprocess, tempfile, threading, time
from pathlib import Path
from collections import deque

work = deque()
requests = []


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        m = body["messages"]
        requests.append((body["model"], m))
        print(
            "request",
            len(requests),
            body["model"],
            len(json.dumps(m, ensure_ascii=False, separators=(",", ":")).encode()),
            len(m),
            flush=True,
        )
        step = work.popleft() if work else "unexpected"
        if step == "invalid":
            self.send_response(400)
            self.end_headers()
            self.wfile.write(
                b'{"error":{"code":"invalid_model","message":"sentinel-private"}}'
            )
            return
        if step == "reject":
            self.send_response(400)
            self.end_headers()
            self.wfile.write(
                b'{"error":{"code":"context_length_exceeded","message":"maximum context length exceeded"}}'
            )
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(delta, reason=None):
            e = dict(
                choices=[dict(delta=delta, finish_reason=reason)],
                usage=dict(prompt_tokens=30, completion_tokens=8),
            )
            self.wfile.write(("data: " + json.dumps(e) + "\n\n").encode())

        if step == "disconnect":
            event({"content": "interrupted-marker"})
            return
        if step == "end":
            event({"content": "finished"}, "stop")
        elif step == "cutoff":
            event(
                {
                    "content": "partial-marker",
                    "tool_calls": [
                        dict(
                            index=0,
                            id="never-run",
                            function=dict(
                                name="bash",
                                arguments=json.dumps(dict(command="touch bad")),
                            ),
                        )
                    ],
                },
                "length",
            )
        elif step == "unexpected":
            event({"content": "unexpected"}, "stop")
        else:
            n, command = step
            event(
                {
                    "tool_calls": [
                        dict(
                            index=0,
                            id="task-" + str(n),
                            function=dict(
                                name="bash", arguments=json.dumps(dict(command=command))
                            ),
                        )
                    ]
                },
                "tool_calls",
            )
        self.wfile.write(b"data: [DONE]\n\n")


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

        objective = "Keep the canary-728 objective and never delete files"
        for n in range(12):
            work.append(
                (
                    n,
                    f"echo {n} >> actions; echo step-{n}; head -c 59500 /dev/zero | tr '\\0' z; echo end-{n}",
                )
            )
        duplicate = ("new-provider", work[-1][1])
        work.append("disconnect")
        sid = api("start", id=pid, endpoint=endpoint, task=objective)

        def inspect():
            row = wait(sid)
            ms = api("state", id=sid)["messages"]
            resets = sum(
                "context reset" in str(m["content"]).lower()
                for m in ms
                if m["role"] == "system"
            )
            print(
                row["status"],
                str(row["error"])[:180],
                len(ms),
                "resets",
                resets,
                flush=True,
            )
            return row, ms, resets

        r, ms, n = inspect()
        assert n >= 5 and r["status"] == "failed" and not work
        assert all(objective in str(m) for _, m in requests)
        for i, (_, m) in enumerate(requests[1:13]):
            assert "end-" + str(i) in str(m), i
        stop()
        daemon = launch()
        work.append("cutoff")
        api("restart", id=sid, endpoint=endpoint)
        r, ms, n = inspect()
        assert (
            r["status"] == "failed"
            and "partial-marker" in str(ms)
            and not (root / "bad").exists()
        )
        assert "interrupted-marker" in str(ms)
        work.extend(["reject", duplicate, "end"])
        api("restart", id=sid, endpoint=endpoint, model="beta")
        r, ms, n = inspect()
        assert r["status"] == "completed" and not work
        assert requests[-1][0] == "beta" and objective in str(requests[-1][1])
        assert "partial-marker" in str(requests[-1][1])
        assert not (root / "bad").exists()
        assert (root / "actions").read_text().splitlines() == list(map(str, range(12)))
        assert all(
            len(json.dumps(m, ensure_ascii=False, separators=(",", ":")).encode())
            <= 100000
            for _, m in requests
        )
        assert len(str(requests[-2][1])) < len(str(requests[-3][1])), (
            "retry must shrink"
        )
        for scenario in [["invalid"], ["reject", "reject"]]:
            before = len(requests)
            work.extend(scenario)
            api("restart", id=sid, endpoint=endpoint, model="beta")
            r, ms, n = inspect()
            assert len(requests) - before == len(scenario) and not work
            assert r["status"] == "failed" and "sentinel-private" not in str(ms) + str(
                r
            )
        assert all("step-" + str(i) in str(ms) for i in range(12))
        # A process exits after a real write but before its success was recorded.
        work.append(("abrupt", "echo once >> uncertain; sleep 30"))
        lost = api("start", id=pid, endpoint=endpoint, task="Interrupted write")
        for _ in range(150):
            if (root / "uncertain").exists():
                break
            time.sleep(0.1)
        assert (root / "uncertain").read_text() == "once\n"
        daemon.kill()
        daemon.wait()
        daemon = launch()
        work.extend([("switch", "echo once >> uncertain; sleep 30"), "end"])
        api("restart", id=lost, endpoint=endpoint, model="beta")
        interrupted = wait(lost)
        print("interrupted", interrupted["status"], str(interrupted["error"])[:180])
        assert interrupted["status"] in ("paused", "failed", "blocked")
        assert (root / "uncertain").read_text() == "once\n"
        assert (
            "interrupted" in str(interrupted["error"]).lower()
            or "acknowledge" in str(interrupted["error"]).lower()
        )
        assert len(work) >= 1
        print(
            "PASS five resets, broken provider, helper restart, cutoff, same-session switch, context 400, no replay"
        )
    finally:
        stop()
        if "lost" in globals():
            subprocess.run(
                ["container", "delete", "--force", "paper-" + lost], capture_output=True
            )
        server.shutdown()
