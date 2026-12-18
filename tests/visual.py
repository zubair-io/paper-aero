"""Run this block from manager.py with the same isolated model and project."""

def exercise(api, wait, root, pid, peer, endpoint, new, goal):
    def start(body):
        (root / "preview.html").write_text(body)
        return api("start", id=pid, task=new["objective"], endpoint=endpoint,
                   goal=dict(goal, managerVersion=2, visual=dict(path="preview.html",expected="Inspect changes")))
    def board():
        return api("manager",id=pid)
    api("start",id=pid,task=new["objective"],endpoint=endpoint, reject=True,
        goal=dict(goal,managerVersion=2,visual=dict(path="../escape.html", expected="no")))
    broken=start('<style>button{width:650px}</style><button>Inspect changes</button>')
    assert wait(broken)["status"]=="blocked" and not board()["verified"]
    report=board()["runs"][0]["visual"]
    assert "phone:" in report["summary"] and "desktop:" not in report["summary"],report
    api("acceptGoal",id=broken,reject=True)
    api("visualShot",id=broken,project=peer,size="phone",reject=True)
    blank=start('<style>body{color:white;background:white}</style>Inspect changes')
    assert wait(blank)["status"]=="blocked" and "blank screenshot" in board()["runs"][0]["visual"]["summary"]
    missing=start("<button>Different label</button>")
    assert wait(missing)["status"]=="blocked" and "missing expected" in board()["runs"][0]["visual"]["summary"]
    hidden=start('<button>Different label</button><span style="opacity:0">Inspect changes</span>')
    assert wait(hidden)["status"]=="blocked" and "missing expected" in board()["runs"][0]["visual"]["summary"]
    fixed=start('<button>Inspect changes</button><script>document.body.remove()</script>')
    result=wait(fixed)
    assert result["status"]=="review" and board()["verified"],result
    for size in ["phone","desktop"]:
        shot=api("visualShot",id=fixed,project=pid,size=size)
        assert shot.startswith("data:image/png;base64,iVBOR") and len(shot)>1000
    (root/"preview.html").write_text("changed")
    assert not board()["verified"]
    api("acceptGoal",id=fixed,reject=True)
    print("PASS visual gate, clipped phone, blank pixels, missing text, no scripts, scope, fresh evidence")
