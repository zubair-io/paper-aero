"""Bounded supervisor for direct managed sessions. Trusted operator process only."""

import argparse
import hashlib
import json
import os
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path

import maple


def snapshot(root, dest=None):
    h = hashlib.sha256()
    for part in (
        "Package.swift",
        "Sources",
        "Tests",
        "scripts",
        "PRD.md",
        maple.SAMPLE,
    ):
        item = root / part
        for p in [item, *sorted(item.rglob("*"))]:
            if p.is_symlink() or not (p.is_file() or p.is_dir()):
                raise ValueError("Unexpected input: " + str(p))
            if p.is_dir():
                continue
            data = p.read_bytes()
            rel = p.relative_to(root)
            h.update(json.dumps([str(rel), len(data)]).encode())
            h.update(data)
            if dest:
                out = dest / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(data)
    return h.hexdigest()


def rpc(engine, op, **kw):
    print(
        json.dumps({"id": 1, "body": dict(op=op, **kw)}), file=engine.stdin, flush=True
    )
    for line in engine.stdout:
        msg = json.loads(line)
        if msg.get("id") == 1:
            if msg.get("error"):
                raise RuntimeError(msg["error"])
            return msg.get("data")
    raise RuntimeError("Engine disconnected")


def review_source(api, reviewer, ident, source, work):
    # Send only source files, never fixtures, build outputs or prior verdicts.
    files = {
        str(p.relative_to(work)): p.read_text()
        for p in sorted(work.rglob("*"))
        if p.is_file() and p.suffix in {".swift", ".sh"}
    }
    return api(
        "reviewSnapshot",
        id=ident,
        endpoint=reviewer[0],
        model=reviewer[1],
        confirm=True,
        source=json.dumps(files),
        digest=source,
        checks=list(maple.CHECKS),
    )


def adjudicate(review, issues):
    # A matching check ID confirms the regression class only. Do not endorse
    # arbitrary reviewer explanations, proposed edits or commands.
    return [
        {
            "finding": item,
            "result": (
                "reproduced"
                if item["check"] in issues
                else "not reproduced"
                if item["check"] in maple.CHECKS and item["check"] != "ROTATION_"
                else "needs evidence"
            ),
        }
        for item in review["findings"]
    ]


def step(api, db, session, root, out, viewer, reference, reviewer=None):
    ident = session["id"]
    status = session["status"]
    if status == "running":
        return True
    if root.resolve().is_relative_to(out.resolve()) or out.resolve().is_relative_to(
        root.resolve()
    ):
        raise ValueError("Verifier directory must be independent of workspace")
    if status not in ("waiting_approval", "review"):
        raise RuntimeError(status + ": " + str(session["error"]))
    folder = out / ident
    folder.mkdir(exist_ok=True)
    digest = snapshot(root)
    approval = folder / (digest + ".approved")
    if folder.is_symlink() or folder.resolve().parent != out.resolve():
        raise ValueError("Expected a private verifier directory")
    if not approval.is_file() or approval.is_symlink():
        notice = folder / (digest + ".pending")
        if not notice.exists():
            notice.write_text(str(root))
            print("Review Mac inputs", ident, digest, flush=True)
        return True
    if status == "waiting_approval":
        row = db.execute(
            "select id,binary,args_json,relative_cwd from bridge_audit_logs where session_id=? and human_decision is null and verdict='ASK_HUMAN' order by rowid desc limit 1",
            (ident,),
        ).fetchone()
        if row:
            if tuple(row)[1:] != ("swift", '["test"]', ""):
                # No command outside the approved scope. Let the agent
                # recover and ask for the permitted test in this round.
                api("decide", id=row["id"], allow=False)
                print(
                    "Declined out-of-scope host operation", ident, row["id"], flush=True
                )
                return True
            api(
                "decide",
                id=row["id"],
                allow=True,
                viewer={
                    "confirm": True,
                    "executable": ".build/debug/MaplePreview",
                    "sample": maple.SAMPLE,
                    "reference": ".verification-reference.jpg",
                },
            )
        return True
    project = session["project_id"]
    source = api("manager", id=project)["digest"]
    prior = db.execute(
        "select verified_digest from review_cycles where session_id=? order by round desc limit 1",
        (ident,),
    ).fetchone()
    cycle = db.execute(
        "select coalesce(max(round),0) from review_cycles where session_id=?", (ident,)
    ).fetchone()[0]
    attempt = Path(tempfile.mkdtemp(prefix=f"round-{cycle}-", dir=folder))
    work = attempt / "work"
    if snapshot(root, work) != digest:
        raise RuntimeError("Source changed during staging")
    review = review_source(api, reviewer, ident, source, work) if reviewer else None
    if review:
        (attempt / "review.json").write_text(json.dumps(review, indent=2))
    issues = maple.verify(work, viewer, reference)
    if review:
        decisions = adjudicate(review, issues)
        (attempt / "decisions.json").write_text(json.dumps(decisions, indent=2))
        if not issues and any(x["result"] == "needs evidence" for x in decisions):
            raise RuntimeError(
                "Unmapped reviewer findings need independent evidence. Inspect decisions.json"
            )
    if snapshot(root) != digest or api("manager", id=project)["digest"] != source:
        raise RuntimeError("Verification went stale")
    (attempt / "receipt.json").write_text(
        json.dumps(
            {
                "session": ident,
                "digest": source,
                "snapshot": digest,
                "round": cycle,
                "issues": issues,
            },
            indent=2,
        )
    )
    print(ident, cycle, list(issues), flush=True)
    if not issues:
        if cycle and prior[0] != source:
            api(
                "recordRecheck",
                id=ident,
                round=cycle,
                digest=source,
                passed=True,
                evidence="Independent Mac functional checks passed. Release suite, missing fixture, preview selection, JPEG comment, outer TIFF orientation, three explicit launches and bundled launch. Cold launch and production readiness unverified.",
            )
        return False
    if cycle >= 3:
        raise RuntimeError("Repair budget exhausted")
    prompt = (
        "Repair confirmed failures for the original Mac M0 only. Keep existing public APIs and checks, include regression tests. No changes to original inputs. No network, git or delegation. Batch fixes and request only swift test at root. Operator reruns release packaging and launch. No unmeasured claims.\n"
        + "\n".join(issues.values())
    )
    api(
        "repairFindings",
        id=ident,
        project=project,
        endpoint=session["endpoint_id"],
        currentModel=session["model"],
        digest=source,
        text=prompt,
    )
    return True


def recoverable(db, sid):
    # An inconclusive check is never evidence that an operation is safe
    # to replay. Only resume after the audited safe stops below.
    return (
        db.execute(
            """
        select 1 from sessions s join goals g on g.session_id=s.id
        join review_cycles c on c.session_id=s.id
        where s.id=? and s.status in ('paused','blocked')
          and c.round=(select max(round) from review_cycles where session_id=s.id)
          and c.verified_digest is null
          and not exists(select 1 from operations where session_id=s.id and status='interrupted')
          and not exists(select 1 from tool_receipts where session_id=s.id and status='running')
          and not exists(select 1 from bridge_audit_logs b where b.session_id=s.id
                         and b.rowid>g.since_log and b.human_decision='REJECTED')
          and (g.evidence like 'Paused after % charged commands%'
               or g.evidence='Additional Mac capability requested: --help. This request grants no command execution. Resolve the missing access and resume.'
               or (g.evidence like 'No change in verification results.%'
                   and g.evidence like '%Missing approved %swift test%')
               or (select human_decision='EXPIRED' and binary='swift'
                   from bridge_audit_logs where session_id=s.id order by rowid desc limit 1))
        """,
            (sid,),
        ).fetchone()
        is not None
    )


def reserve_resume(resumed, sid, root):
    # A repaired fixture can merit another attempt. Repeated stalls on the
    # same inputs require human investigation. This never grants approval.
    seen = resumed.setdefault(sid, set())
    digest = snapshot(root)
    if digest in seen or len(seen) >= 3:
        return False
    seen.add(digest)
    return True


def main():
    parser = argparse.ArgumentParser()
    for arg in ("engine", "output", "reference"):
        parser.add_argument("--" + arg, type=Path, required=True)
    parser.add_argument(
        "--reviewer",
        nargs=2,
        metavar=("ENDPOINT_ID", "MODEL"),
        help="Authorize sending source and objective to this independent reviewer",
    )
    parser.add_argument(
        "--resume-repair",
        action="store_true",
        help="Resume safe stops once per input snapshot, up to three times per session per invocation, without granting approval",
    )
    parser.add_argument("sessions", nargs="+")
    opt = parser.parse_args()
    db = sqlite3.connect(
        (Path(os.environ["PAPER_HOME"]) / "state.db").resolve().as_uri() + "?mode=ro",
        uri=True,
    )
    db.row_factory = sqlite3.Row
    running = set(opt.sessions)
    opt.output.mkdir(parents=True, exist_ok=True)
    failed = False
    with subprocess.Popen(
        [opt.engine, "--stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as engine:

        def api(op, **kw):
            return rpc(engine, op, **kw)

        try:
            api("state")
            resumed = {}
            while running:
                for sid in sorted(running, reverse=True):
                    try:
                        s = db.execute(
                            "select s.*,p.root_path from sessions s join projects p on p.id=s.project_id where s.id=?",
                            (sid,),
                        ).fetchone()
                        if not s:
                            raise ValueError("Unknown session")
                        if (
                            opt.resume_repair
                            and s["status"] in ("paused", "blocked")
                            and recoverable(db, sid)
                            and reserve_resume(resumed, sid, Path(s["root_path"]))
                        ):
                            api(
                                "restart",
                                id=sid,
                                endpoint=s["endpoint_id"],
                                model=s["model_choice"],
                            )
                            print("Resumed repair", sid, flush=True)
                            continue
                        if not step(
                            api,
                            db,
                            s,
                            Path(s["root_path"]),
                            opt.output,
                            opt.engine.with_name("paper-viewer"),
                            opt.reference,
                            opt.reviewer,
                        ):
                            running.remove(sid)
                    except (
                        OSError,
                        RuntimeError,
                        ValueError,
                        sqlite3.Error,
                        subprocess.SubprocessError,
                    ) as exc:
                        print("Blocked", sid, repr(exc), flush=True)
                        failed = True
                        running.remove(sid)
                if running:
                    time.sleep(1)
        finally:
            engine.stdin.close()
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
