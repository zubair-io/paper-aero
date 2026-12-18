import sqlite3, json

src = open("src/agent.rs").read()

# Extract stall SQL fragments exactly as shipped.
i = src.index("// Repeated identical writes")
turns_end = src.index("as turns,", i)
marker = "(select c||char(30)||n from ("
text_start = src.index(marker, turns_end)
text_end = src.index(")) as repeat_text", text_start) + 2
text_frag = src[text_start:text_end]
cmd_start = src.index(marker, text_end)
cmd_end = src.index(")) as repeat_command", cmd_start) + 2
cmd_frag = src[cmd_start:cmd_end]
turns_frag = "(select count(*) from messages where session_id=?1 and role in ('assistant','tool')) as turns"
STALL_SQL = (
    f"select {turns_frag}, {text_frag} as repeat_text, {cmd_frag} as repeat_command"
)

Q = chr(39)
marker = "select count(*) as n from messages where session_id"
cstart = src.index(marker)
cend_needle = "role in (" + Q + "assistant" + Q + "," + Q + "tool" + Q + ")" + ')"'
cend = src.index(')"', cstart) + 1
CUTOFF_SQL = src[cstart:cend]

db = sqlite3.connect(":memory:")
db.executescript("""
create table messages(id integer primary key autoincrement, session_id text, role text, content text, tool_calls_json text);
create table sessions(id text primary key, status text, error text, context integer default 0);
""")
DEDUP = "select 1 from messages where session_id=? and role='system' and instr(content,?)>0 limit 1"


def stall(k):
    turns, rt, rc = db.execute(STALL_SQL, (k,)).fetchone()
    if turns < 5:
        return None
    if rc is not None:
        v = rc.split("\x1e")[0]
        return ("command", v.split("\x1f")[0][:160])
    if rt is not None:
        v = rt.split("\x1e")[0]
        return ("text", v.split("\x1f")[0][:160].replace("\n", " "))
    return None


def warn(k, hit):
    sig = f"{hit[0]}:{hit[1]}"
    if db.execute(DEDUP, (k, sig)).fetchone():
        return False
    db.execute(
        "insert into messages(session_id,role,content) values(?,'system',?)",
        (k, f"Progress warning [{sig}]: five turns have passed ..."),
    )
    return True


results = []
for i in range(3):
    db.execute(
        "insert into messages(session_id,role,content,tool_calls_json) values('s1','assistant',?,?)",
        (f"reply {i}", "[]"),
    )
assert stall("s1") is None
results.append("silent below five turns")

for i in range(5):
    db.execute(
        "insert into messages(session_id,role,content,tool_calls_json) values('s2','assistant',?,?)",
        ("same diagnosis text", "[]"),
    )
hit = stall("s2")
assert hit == ("text", "same diagnosis text"), hit
results.append("identical diagnoses detected")
assert warn("s2", hit)
assert not warn("s2", hit)
results.append("warned once per signature")

for i in range(5):
    db.execute(
        "insert into messages(session_id,role,content,tool_calls_json) values('s3','tool',?,?)",
        ("written", json.dumps({"command": "cat > gen.py <<EOF"})),
    )
hit = stall("s3")
assert hit[0] == "command" and "gen.py" in hit[1], hit
results.append("repeated identical writes detected")

for i in range(6):
    db.execute(
        "insert into messages(session_id,role,content,tool_calls_json) values('s4','assistant',?,?)",
        (f"unique {i}", "[]"),
    )
assert stall("s4") is None
results.append("distinct turns stay silent")

for content in ["work a", "work b", "write generator", "work c", "work d"]:
    db.execute(
        "insert into messages(session_id,role,content,tool_calls_json) values('s5','assistant',?,?)",
        (content, "[]"),
    )
assert stall("s5") is None, stall("s5")
results.append("A B B C D mixed window stays silent (needs five identical)")

for i in range(5):
    db.execute(
        "insert into messages(session_id,role,content,tool_calls_json) values('s6','tool',?,?)",
        ("ok", None),
    )
assert stall("s6") is None
results.append("null tool JSON ignored, no false stall")

db.execute(
    "insert into sessions(id,status,error,context) values('g1','paused',null,130762)"
)
db.execute(
    "insert into messages(session_id,role,content) values('g1','user','original request')"
)
db.execute(
    "insert into messages(session_id,role,content) values('g1','assistant','partial output')"
)
db.execute(
    "insert into messages(session_id,role,content) values('g1','system','Response cutoff. Provider cut the response short (finish reason: length). Context reached about 130762 tokens.')"
)
assert db.execute(CUTOFF_SQL, ("g1", "g1")).fetchone()[0] == 1
results.append("cutoff notice marks resume for same-model recovery")
db.execute(
    "insert into messages(session_id,role,content) values('g1','assistant','more work')"
)
assert db.execute(CUTOFF_SQL, ("g1", "g1")).fetchone()[0] == 0
results.append("stale cutoff notice ignored after later work")
assert db.execute(CUTOFF_SQL, ("s1", "s1")).fetchone()[0] == 0
results.append("sessions without cutoff get no resume notice")

print("PASSED:")
for r in results:
    print("  -", r)
