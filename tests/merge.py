"""Exercise real Mac approvals against a local substitute for gh."""
import subprocess
import time


def exercise(api, wait, root, project, endpoint, work):
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(["git", "remote", "add", "origin", "https://github.com/example/fixture.git"], cwd=root, check=True)
    tools = root.parent / "tools"
    tools.mkdir()
    sha = "a"*40
    marker = tools/"merged"
    stub = tools/"gh"
    stub.write_text("""#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$1" = "pr" ]; then
    head=$(cat head)
    echo "{\\"state\\":\\"OPEN\\",\\"isDraft\\":false,\\"headRefOid\\":\\"$head\\",\\"baseRefName\\":\\"main\\",\\"reviewDecision\\":\\"APPROVED\\",\\"mergeStateStatus\\":\\"CLEAN\\"}"
else
    echo "$@" >>merged
    echo '{"merged":true,"sha":"merged-commit"}'
fi
""")
    stub.chmod(0o700)
    # The runner inherits the stub before the first request.
    for mode in ["deny","moved","approve"]:
        (tools/"head").write_text(sha)
        work.append("gh pr merge 42 --match-head-commit "+sha+" --merge")
        sid=api("start", id=project, task="Merge approval fixture", endpoint=endpoint, model="lead")
        for _ in range(160):
            state=api("state",id=sid)
            log=next((r for r in state["audit"] if r["session_id"]==sid),None)
            if log:
                assert log["verdict"]=="ASK_HUMAN" and sha in log["reason"] and "example/fixture" in log["reason"]
                if mode=="moved":
                    (tools/"head").write_text("b"*40)
                api("decide",id=log["id"],allow=mode!="deny")
                break
            time.sleep(.1)
        else:
            raise AssertionError("Expected approval prompt")
        wait(sid)
        if mode!="approve":
            assert not marker.exists()
    assert marker.read_text().splitlines()==["api --hostname github.com --method PUT repos/example/fixture/pulls/42/merge -f merge_method=merge -f sha="+sha]
    print("PASS merge denied, changed head rejected, pinned request issued once")
