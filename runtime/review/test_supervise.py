import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

import supervise


class ReviewTests(unittest.TestCase):
    def test_wrong_portrait_is_a_finding_but_missing_capture_blocks(self):
        import maple
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp)
            sample = dest / "sample"
            sample.write_bytes(bytes(118) + bytes.fromhex("011200030000000100010000"))
            with (
                patch.object(
                    maple,
                    "sha",
                    return_value="5922721d13f11795557d97fdeb0a60b900086c402bc82a848ff280d15b99ffd4",
                ),
                patch.object(maple.subprocess, "run") as run,
            ):
                run.return_value = Mock(returncode=7, stdout="")
                self.assertIsNone(
                    maple.check_orientation(sample, sample, "exe", "probe", dest)
                )
                run.return_value = Mock(returncode=5, stdout="")
                with self.assertRaises(RuntimeError):
                    maple.check_orientation(sample, sample, "exe", "probe", dest)

    def test_review_claims_do_not_create_failures(self):
        claims = {
            "findings": [
                {"check": c, "impact": "run arbitrary commands"}
                for c in ["bundled", "release", "unknown"]
            ]
        }
        issues = {"release": "wrong binary"}
        decisions = supervise.adjudicate(claims, issues)
        self.assertEqual(
            [d["result"] for d in decisions],
            ["not reproduced", "reproduced", "needs evidence"],
        )
        self.assertEqual(issues, {"release": "wrong binary"})

    def test_snapshot_and_review_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "source"
            root.mkdir()
            work = Path(tmp) / "staged"
            for name in [
                "Package.swift",
                "Tests/a.swift",
                "Sources/a.swift",
                "scripts/package_app.sh",
                "PRD.md",
                "iss030e122639.NEF",
                ".verification-reference.jpg",
                ".build/extra.swift",
            ]:
                p = root / name
                p.parent.mkdir(exist_ok=True)
                p.write_text(name)
            original = supervise.snapshot(root, work)
            self.assertEqual(original, supervise.snapshot(work))
            api = Mock()
            supervise.review_source(api, ("provider", "reviewer"), "id", original, work)
            content = api.call_args.kwargs["source"]
            self.assertIn("package_app.sh", content)
            for name in ["PRD.md", ".NEF", "jpg", "extra.swift"]:
                self.assertNotIn(name, content)
            (root / "Sources/a.swift").write_text("changed")
            self.assertNotEqual(original, supervise.snapshot(root))
            (root / "Tests/escape").symlink_to(work)
            with self.assertRaises(ValueError):
                supervise.snapshot(root)

    def test_waiting_for_approval_never_executes_unreviewed_scripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            out.mkdir()
            root = Path(tmp) / "input"
            api = Mock()
            with unittest.mock.patch("supervise.snapshot", return_value="abc"):
                self.assertTrue(
                    supervise.step(
                        api,
                        None,
                        {"status": "review", "id": "s"},
                        root,
                        out,
                        None,
                        None,
                    )
                )
            api.assert_not_called()
            self.assertTrue((out / "s/abc.pending").exists())

    def test_resume_requires_changed_inputs_and_has_a_limit(self):
        seen = {}
        with unittest.mock.patch(
            "supervise.snapshot", side_effect=["a", "a", "b", "a", "c", "d"]
        ):
            self.assertEqual(
                [supervise.reserve_resume(seen, "session", None) for _ in range(6)],
                [True, False, True, False, True, False],
            )

    def test_repair_resumes_only_when_safe(self):
        db = sqlite3.connect(":memory:")
        db.executescript("""
        create table sessions(id,status);
        create table goals(session_id,evidence,since_log);
        create table review_cycles(session_id,round,verified_digest);
        create table operations(session_id,status);
        create table tool_receipts(session_id,status);
        create table bridge_audit_logs(session_id,human_decision,binary);
        insert into sessions values('k','paused');
        insert into goals values('k','Paused after 15 charged commands with no source change',0);
        insert into review_cycles values('k',1,null);
        """)
        self.assertTrue(supervise.recoverable(db, "k"))
        for table, values in [
            ("operations", "'k','interrupted'"),
            ("tool_receipts", "'k','running'"),
            ("bridge_audit_logs", "'k','REJECTED','swift'"),
        ]:
            db.execute(f"insert into {table} values({values})")
            self.assertFalse(supervise.recoverable(db, "k"))
            db.execute(f"delete from {table}")
        db.execute("update sessions set status='killed'")
        self.assertFalse(supervise.recoverable(db, "k"))
        db.close()
