"""Exercise all CLI adapters with fixture clients, real MCP proxy and Apple Container."""

import json, os, pathlib, subprocess, tempfile, time

fixture = r"""#!/usr/bin/env python3
import os,sys,json,subprocess
kind=os.path.basename(sys.argv[0])
args=sys.argv
def reply(req,result):
 print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":result}),flush=True)
if kind=="codex":
 def setting(k):return json.loads(next(a.split("=",1)[1] for a in args if a.startswith("mcp_servers.paper."+k+"=")))
 cmd=[setting("command"),*setting("args")]
elif kind=="claude":
 cfg=json.loads(args[args.index("--mcp-config")+1])["mcpServers"]["paper"]
 cmd=[cfg["command"],*cfg["args"]]
elif kind=="opencode":
 cmd=json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])["mcp"]["paper"]["command"]
else:
 reply(json.loads(input()),{"protocolVersion":1})
 req=json.loads(input())
 cfg=req["params"]["mcpServers"][0]
 cmd=[cfg["command"],*cfg["args"]]
 reply(req,{"sessionId":"test"})
 req=json.loads(input())
prompt=req["params"]["prompt"][0]["text"] if kind=="acp" else sys.stdin.read()
if "--model" in args:
 assert "original_task" in prompt and "conversation" in prompt
 assert ("unverified completion" in prompt or "echo waiting" in prompt)
 if "follow up here" in prompt:
  assert "fixture complete" in prompt and "wc -l" in prompt
if "plain reply" in prompt:
 assert "follow up here" in prompt
 print("chat received")
 sys.exit(0)
if "no tool fixture" in prompt and "--model" not in args:
 print("unverified completion")
 sys.exit(0)
assert ("fixture coding" in prompt or "--model" in args) and "/folders/Reference" in prompt
for p,mode in [("project/source","r"),("project/escape","w"),("Reference/source","r"),("state/state.db","r"),("sibling","r")]:
 try:
  open(os.path.join(os.environ["HOME"],p),mode)
  raise AssertionError(p)
 except PermissionError: pass
with subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proxy:
 def call(method,**params):
  print(json.dumps({"jsonrpc":"2.0","id":1,"method":method,"params":params}),file=proxy.stdin,flush=True)
  return json.loads(proxy.stdout.readline())
 call("initialize",protocolVersion="2025-06-18")
 assert call("tools/list")["result"]["tools"][0]["name"]=="bash"
 assert "error" in call("tools/call",name="host")
 def run(command):
  return call("tools/call",name="bash",arguments={"command":command})["result"]
 if "stop fixture" in prompt and "--model" not in args:
  run("echo waiting")
  run("sleep 30")
 assert run("false")["isError"]
 assert not run("test $(pwd) = /workspace && cat source /folders/Reference/source > "+kind+" && ! touch /folders/Reference/escape")["isError"]
 assert "passed" in run("test $(wc -l < "+kind+") = 2 && echo passed")["content"][0]["text"]
 proxy.stdin.close()
out="fixture complete"
if kind=="acp":
 print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":out}}}}),flush=True)
 reply(req,{"stopReason":"end_turn"})
elif kind=="opencode":print(json.dumps({"type":"text","part":{"text":out}}))
else:print(out)
"""
with tempfile.TemporaryDirectory() as tmp:
    home = pathlib.Path(tmp).resolve()
    directory = home / ".local/bin"
    directory.mkdir(parents=True)
    project = home / "project"
    (project / "sub").mkdir(parents=True)
    ref = home / "Reference"
    ref.mkdir()
    (project / "source").write_text("one\n")
    (ref / "source").write_text("two\n")
    (home / "sibling").write_text("private")
    kinds = ["codex", "claude", "opencode", "acp"]
    for kind in kinds:
        path = directory / kind
        path.write_text(fixture)
        path.chmod(0o700)
    with subprocess.Popen(
        ["target/debug/paperaerod", "--stdio"],
        env=dict(
            os.environ,
            HOME=str(home),
            PAPER_HOME=str(home / "state"),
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
            pid = call("project", path=str(project), folders=[dict(path=str(ref))])
            for kind in kinds:
                ep = call(
                    "endpoint", kind=kind, name=kind, model="default", prices=[0, 0, 0]
                )
                if kind == "codex":
                    codex = ep
                if kind == "claude":
                    claude = ep
                params = dict(id=pid, endpoint=ep, task="fixture coding", cwd="sub")
                call("start", True, **params)
                call("start", True, confirmCode=True, confirmReview=True, **params)
                sid = call("start", confirmCode=True, **params)
                for _ in range(240):
                    result = call("state", id=sid)
                    s = result["sessions"][0]
                    if s["status"] != "running":
                        break
                    time.sleep(0.1)
                assert s["status"] == "completed", (s, result["messages"][-1])
                assert (project / kind).read_text() == "one\ntwo\n"
                assert (
                    not (project / "escape").exists() and not (ref / "escape").exists()
                )
                assert result["messages"][-1]["content"].strip() == "fixture complete"
                print(kind, "passed", flush=True)
                if kind == "codex":
                    for task in ("no tool fixture", "fixture coding stop fixture"):
                        sid = call(
                            "start", confirmCode=True, **{**params, "task": task}
                        )
                        for _ in range(150):
                            result = call("state", id=sid)
                            s = result["sessions"][0]
                            if s["status"] != "running" or any(
                                m["role"] == "tool" for m in result["messages"]
                            ):
                                break
                            time.sleep(0.1)
                        if task.startswith("no tool"):
                            assert (
                                s["status"] == "failed" and "did not use" in s["error"]
                            ), s
                        else:
                            assert any(m["role"] == "tool" for m in result["messages"])
                            call("stop", id=sid)
                            assert call("state")["sessions"][0]["status"] == "killed"
                            stopped = s["container_name"]
                            for _ in range(50):
                                if subprocess.run(
                                    ["container", "inspect", stopped],
                                    capture_output=True,
                                ).returncode:
                                    break
                                time.sleep(0.1)
                            else:
                                raise AssertionError("VM still running after Stop")
            for task in ["no tool fixture", "fixture coding stop fixture"]:
                old = call("start", id=pid, endpoint=codex, confirmCode=True, task=task)
                for _ in range(150):
                    state = call("state", id=old)
                    if state["sessions"][0]["status"] == "failed" or any(
                        m["role"] == "tool" for m in state["messages"]
                    ):
                        break
                    time.sleep(0.1)
                assert state["sessions"][0]["status"] == (
                    "failed" if task.startswith("no") else "running"
                )
                call("restart", True, id=old, endpoint=claude)
                assert (
                    call(
                        "restart",
                        id=old,
                        endpoint=claude,
                        model="fixture-model",
                        confirmCode=True,
                    )
                    == old
                )
                for _ in range(150):
                    state = call("state", id=old)
                    row = state["sessions"][0]
                    if row["status"] != "running":
                        break
                    time.sleep(0.1)
                assert (
                    row["status"] == "completed"
                    and row["endpoint_id"] == claude
                    and row["model_choice"] == "fixture-model"
                ), row
                assert len([m for m in state["messages"] if m["role"] == "user"]) == 1
                assert any(m["role"] == "system" for m in state["messages"])
                print("same-session switch passed", task, flush=True)
                assert (
                    call(
                        "chat",
                        id=old,
                        project=pid,
                        currentModel=row["model"],
                        endpoint=claude,
                        text="follow up here",
                    )
                    == old
                )
                for _ in range(200):
                    state = call("state", id=old)
                    if state["sessions"][0]["status"] != "running":
                        break
                    time.sleep(0.1)
                assert state["sessions"][0]["status"] == "completed", state["sessions"][
                    0
                ]
                assert (
                    sum(
                        m["content"].strip() == "fixture complete"
                        for m in state["messages"]
                    )
                    == 2
                )
            assert (
                call(
                    "chat",
                    id=old,
                    project=pid,
                    currentModel=row["model"],
                    endpoint=claude,
                    text="plain reply",
                )
                == old
            )
            for _ in range(200):
                state = call("state", id=old)
                if state["sessions"][0]["status"] != "running":
                    break
                time.sleep(0.1)
            assert state["sessions"][0]["status"] == "completed"
            assert state["messages"][-2]["content"].strip() == "chat received"
            assert "No project commands" in state["messages"][-1]["content"]
        finally:
            d.stdin.close()
