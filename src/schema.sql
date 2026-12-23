CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL UNIQUE,
    safety_mode TEXT NOT NULL DEFAULT 'balanced', -- 'strict' | 'balanced' | 'trusted'
    validator_endpoint_id TEXT,
    validator_model TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS endpoints (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,           -- e.g., https://api.openai.com/v1, http://localhost:11434/v1
    keychain_service TEXT,            -- macOS Keychain lookup key (nullable for local Ollama)
    default_model TEXT NOT NULL,
    models_json TEXT NOT NULL,        -- JSON array of available model IDs + pricing metadata
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    parent_session_id TEXT REFERENCES sessions(id),
    depth INTEGER NOT NULL DEFAULT 0,
    subfolder_cwd TEXT NOT NULL DEFAULT '',
    endpoint_id TEXT NOT NULL REFERENCES endpoints(id),
    model TEXT NOT NULL,
    container_name TEXT NOT NULL,
    task TEXT NOT NULL, checkpoint TEXT, error TEXT, context INTEGER DEFAULT 0,
    status TEXT NOT NULL,             -- 'running' | 'waiting_approval' | 'completed' | 'failed' | 'killed'
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    tokens_cached INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    role TEXT NOT NULL,               -- 'system' | 'user' | 'assistant' | 'tool'
    content TEXT,
    tool_calls_json TEXT,
    meter_json TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bridge_audit_logs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    binary TEXT NOT NULL,
    args_json TEXT NOT NULL,
    relative_cwd TEXT NOT NULL,
    tier TEXT NOT NULL,               -- 'tier1_fast' | 'tier2_validator' | 'tier3_human'
    validator_model TEXT,
    verdict TEXT NOT NULL,            -- 'ALLOW' | 'DENY' | 'ASK_HUMAN'
    reason TEXT NOT NULL,
    human_decision TEXT,              -- 'APPROVED' | 'REJECTED' | NULL
    exit_code INTEGER,
    duration_ms INTEGER,
    created_at INTEGER NOT NULL
);


CREATE TABLE IF NOT EXISTS chatgpt (
 slot INTEGER PRIMARY KEY CHECK(slot=1),
 host TEXT NOT NULL,
 client TEXT,
 subject TEXT,
 active INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS project_folders (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    mount TEXT NOT NULL,
    writable INTEGER NOT NULL CHECK (writable IN (0,1)),
    identity TEXT NOT NULL,
    PRIMARY KEY (project_id,path),
    UNIQUE (project_id,mount)
);

-- Empty scope denotes all projects. Imported definitions stay in their source files.
CREATE TABLE IF NOT EXISTS mcp_servers (
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    definition TEXT NOT NULL,
    catalog TEXT NOT NULL DEFAULT '[]',
    permissions TEXT NOT NULL DEFAULT '{"main":true,"children":false,"tools":[]}',
    revision TEXT NOT NULL,
    PRIMARY KEY (scope, name)
);

-- Only operators can define acceptance checks. No model-controlled completion API.
CREATE TABLE IF NOT EXISTS goals (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    check_cmd TEXT NOT NULL,
    required_mac TEXT NOT NULL,
    review INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0,
    since_log INTEGER NOT NULL DEFAULT 0,
    result TEXT NOT NULL DEFAULT 'running',
    evidence TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS goal_plans (
 session_id TEXT PRIMARY KEY REFERENCES goals(session_id),
 version INTEGER NOT NULL DEFAULT 1,
 stages TEXT NOT NULL,
 stage INTEGER NOT NULL DEFAULT 0,
 spent_ms INTEGER NOT NULL DEFAULT 0,
 time_limit_ms INTEGER NOT NULL DEFAULT 3600000,
 wait_ms INTEGER NOT NULL DEFAULT 0,
 allowance INTEGER NOT NULL DEFAULT 60,
 updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS goal_checks (
 id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES goals(session_id),
 version INTEGER NOT NULL, stage INTEGER NOT NULL, result TEXT NOT NULL,
 digest TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS operations (
 id TEXT PRIMARY KEY REFERENCES bridge_audit_logs(id),
 session_id TEXT NOT NULL, stage INTEGER NOT NULL,
 input TEXT NOT NULL, status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '',
 updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS operations_session ON operations(session_id,stage);
CREATE TABLE IF NOT EXISTS fixture_receipts (
 operation_id TEXT PRIMARY KEY REFERENCES operations(id),
 file_count INTEGER NOT NULL CHECK(file_count BETWEEN 1 AND 200),
 byte_count INTEGER NOT NULL,
 digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_receipts (
 id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
 command TEXT NOT NULL, stage INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('running','done','acknowledged')),
 result TEXT NOT NULL DEFAULT '',
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS tool_receipts_session ON tool_receipts(session_id,status);
CREATE TABLE IF NOT EXISTS goal_progress (
 session_id TEXT NOT NULL REFERENCES goal_plans(session_id),
 stage INTEGER NOT NULL, steps INTEGER NOT NULL,
 digest TEXT NOT NULL, operation_id TEXT NOT NULL,
 PRIMARY KEY(session_id,stage)
);
CREATE TABLE IF NOT EXISTS build_prompts (
 session_id TEXT NOT NULL REFERENCES goal_plans(session_id),
 stage INTEGER NOT NULL, steps INTEGER NOT NULL,
 PRIMARY KEY(session_id,stage)
);

CREATE TABLE IF NOT EXISTS model_rates (
 endpoint_id TEXT NOT NULL REFERENCES endpoints(id), model TEXT NOT NULL,
 rates TEXT NOT NULL, PRIMARY KEY(endpoint_id,model)
);
CREATE TABLE IF NOT EXISTS model_usage (
 id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
 endpoint_id TEXT NOT NULL REFERENCES endpoints(id), model TEXT NOT NULL,
 input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL,
 ms INTEGER NOT NULL, usd REAL, outcome TEXT NOT NULL DEFAULT 'unknown',
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS usage_by_session ON model_usage(session_id,id);

CREATE TABLE IF NOT EXISTS project_models (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 endpoint_id TEXT NOT NULL REFERENCES endpoints(id), model TEXT NOT NULL,
 PRIMARY KEY(project_id,endpoint_id,model)
);

-- Immutable project manager versions. Appended only when objective or ordered stages change.
CREATE TABLE IF NOT EXISTS manager_versions (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    objective TEXT NOT NULL,
    stages TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (project_id, version)
);
-- Sessions explicitly started with goal.managerVersion bind to one manager version.
CREATE TABLE IF NOT EXISTS manager_runs (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    objective TEXT NOT NULL,
    stages TEXT NOT NULL,
    task TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    coder TEXT NOT NULL DEFAULT '',
    reviewer TEXT NOT NULL DEFAULT '',
    plan_version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS manager_runs_project ON manager_runs(project_id);
-- Evidence attributed at goal_check insertion. Unattributed checks never pass.
CREATE TABLE IF NOT EXISTS manager_evidence (
    goal_check_id TEXT PRIMARY KEY REFERENCES goal_checks(id),
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    plan_version INTEGER NOT NULL,
    objective TEXT NOT NULL,
    task TEXT NOT NULL,
    stage INTEGER NOT NULL,
    title TEXT NOT NULL,
    check_cmd TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    digest TEXT NOT NULL,
    result TEXT NOT NULL,
    evidence TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS manager_evidence_session ON manager_evidence(session_id);

-- Capture attribution in the same transaction as the check, even after switching models.
CREATE TRIGGER IF NOT EXISTS manager_attribute AFTER INSERT ON goal_checks
WHEN EXISTS (SELECT 1 FROM manager_runs WHERE session_id=NEW.session_id)
BEGIN
 INSERT INTO manager_evidence(goal_check_id,project_id,session_id,version,plan_version,
   objective,task,stage,title,check_cmd,model,provider,digest,result,evidence,created_at)
 SELECT NEW.id,r.project_id,r.session_id,r.version,p.version,r.objective,r.task,NEW.stage,
   coalesce(json_extract(p.stages,'$['||NEW.stage||'].title'),''),
   coalesce(json_extract(p.stages,'$['||NEW.stage||'].check'),''),
   s.model,e.name,NEW.digest,NEW.result,NEW.evidence,NEW.created_at
 FROM manager_runs r JOIN sessions s ON s.id=r.session_id AND s.project_id=r.project_id
 JOIN goal_plans p ON p.session_id=r.session_id JOIN endpoints e ON e.id=s.endpoint_id
 WHERE r.session_id=NEW.session_id;
END;

-- Review input is captured before the child can run. Older unbound reviews
-- must be repeated before they can certify a managed run.
CREATE TABLE IF NOT EXISTS manager_review_inputs (
    child_id TEXT PRIMARY KEY REFERENCES sessions(id),
    digest TEXT NOT NULL
);

-- Absence means no consent. Claim once per run, including across resumes.
CREATE TABLE IF NOT EXISTS manager_repairs (
    session_id TEXT PRIMARY KEY REFERENCES manager_runs(session_id),
    blocked_review TEXT REFERENCES manager_review_inputs(child_id),
    phase TEXT NOT NULL DEFAULT 'enabled'
);

-- Per-run, opt-in visual evidence. The renderer can only consume static HTML.
CREATE TABLE IF NOT EXISTS manager_visual (
    session_id TEXT PRIMARY KEY REFERENCES manager_runs(session_id),
    path TEXT NOT NULL, expected TEXT NOT NULL,
    digest TEXT, passed INTEGER, summary TEXT, desktop TEXT, phone TEXT
);

-- Host-bridge receipts: the manager digest observed on the Mac immediately
-- before an approved `swift test` succeeded. Keyed by audit log id.
CREATE TABLE IF NOT EXISTS bridge_test_receipts (
 audit_id TEXT PRIMARY KEY REFERENCES bridge_audit_logs(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 digest TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS bridge_test_receipts_session ON bridge_test_receipts(session_id);

CREATE TABLE IF NOT EXISTS swift_retry (
    audit_id TEXT PRIMARY KEY,
    expires INTEGER NOT NULL,
    digest TEXT
);
CREATE TABLE IF NOT EXISTS viewer_grant(audit_id TEXT PRIMARY KEY,config TEXT NOT NULL,expires INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0);

-- The main conversation's own notes: what you told Paper Aero there. Goal
-- reports are read from existing rows, so only your words are stored.
CREATE TABLE IF NOT EXISTS home_messages (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 content TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS home_messages_project ON home_messages(project_id, created_at);

-- Real Git merges of finished lines into their goal's ref
-- (refs/paperaero/goal/<goal>), or the paths that conflicted.
CREATE TABLE IF NOT EXISTS line_merges (
 line_id TEXT PRIMARY KEY,
 goal_id TEXT NOT NULL,
 git_ref TEXT NOT NULL,
 commit_id TEXT,
 conflicts TEXT,
 -- 1 when the line's changes reached its parent's files, 0 when they
 -- overlapped edits made there (apply_error says why).
 applied INTEGER,
 apply_error TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS line_merges_goal ON line_merges(goal_id);
-- What you accepted, sealed at the moment you accepted it: the commit under
-- refs/paperaero/accepted/<goal>, its tree, the HEAD it was accepted on, and
-- the proof receipts (goal_checks rowids) it was accepted with. Land
-- publishes exactly this tree, never the working tree.
CREATE TABLE IF NOT EXISTS goal_candidates (
 session_id TEXT PRIMARY KEY,
 commit_id TEXT NOT NULL,
 tree_id TEXT NOT NULL,
 head_id TEXT NOT NULL,
 receipts TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
-- A landed goal: the branch pushed to GitHub and the pull request opened
-- into the target branch. Paper Aero never pushes to that branch itself.
CREATE TABLE IF NOT EXISTS goal_lands (
 session_id TEXT PRIMARY KEY,
 repo TEXT NOT NULL,
 base TEXT NOT NULL,
 branch TEXT NOT NULL,
 commit_id TEXT NOT NULL,
 pr_number INTEGER,
 pr_url TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Commitments outlive execution. A follow-up can share its parent's session.
CREATE TABLE IF NOT EXISTS work_items (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    objective TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('Build','Fix','Investigate','Change')),
    parent INTEGER REFERENCES work_items(number),
    session TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    decision TEXT,
    created INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS work_project ON work_items(project,number);
CREATE INDEX IF NOT EXISTS work_session ON work_items(session);
CREATE TABLE IF NOT EXISTS work_topics (
    note TEXT PRIMARY KEY REFERENCES home_messages(id) ON DELETE CASCADE,
    work INTEGER NOT NULL REFERENCES work_items(number) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS coordinator_replies (
    note TEXT PRIMARY KEY REFERENCES home_messages(id) ON DELETE CASCADE,
    answer TEXT NOT NULL, model TEXT NOT NULL
);
INSERT INTO work_items(project,objective,kind,session,created)
SELECT project_id,task,'Build',id,created_at FROM sessions s
WHERE parent_session_id IS NULL AND NOT EXISTS
(SELECT 1 FROM work_items w WHERE w.session=s.id)
ORDER BY created_at,rowid;

CREATE TABLE IF NOT EXISTS project_coordinator (
 project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
 endpoint TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS coordinator_failures (
 note TEXT PRIMARY KEY REFERENCES home_messages(id) ON DELETE CASCADE,
 reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS coordination (
 session TEXT PRIMARY KEY REFERENCES sessions(id),
 root TEXT NOT NULL REFERENCES sessions(id),
 phase TEXT NOT NULL,
 artifact TEXT,
 detail TEXT NOT NULL DEFAULT '',
 updated INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS coordination_root ON coordination(root);

CREATE TABLE IF NOT EXISTS review_cycles (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    round INTEGER NOT NULL,
    before_digest TEXT NOT NULL,
    findings TEXT NOT NULL,
    verified_digest TEXT,
    evidence TEXT,
    PRIMARY KEY(session_id,round)
);
