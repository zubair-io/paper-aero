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
