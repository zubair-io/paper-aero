import { Database } from 'bun:sqlite';

const MIGRATIONS = [
  `
  CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT INTO counters VALUES ('rev', 0), ('ord', 0);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    ord INTEGER NOT NULL UNIQUE,
    rev INTEGER NOT NULL,
    at INTEGER NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('me', 'chat')),
    text TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('answering', 'answered', 'writing', 'done', 'stopped', 'failed', 'replaced')),
    reply_to TEXT REFERENCES messages(id),
    subject TEXT,
    error TEXT
  );
  CREATE INDEX messages_rev ON messages(rev);

  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    message TEXT REFERENCES messages(id),
    position INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('document', 'photo')),
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    pages INTEGER,
    text TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL
  );
  CREATE INDEX files_message ON files(message);

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    question TEXT NOT NULL REFERENCES messages(id),
    answer TEXT REFERENCES messages(id),
    state TEXT NOT NULL CHECK (state IN ('working', 'done', 'stopped', 'failed', 'replaced')),
    tz TEXT NOT NULL,
    model TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    started INTEGER NOT NULL,
    ended INTEGER
  );
  CREATE INDEX runs_state ON runs(state);

  CREATE TABLE draft (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    text TEXT NOT NULL,
    files TEXT NOT NULL,
    rev INTEGER NOT NULL
  );
  INSERT INTO draft VALUES (1, '', '[]', 0);

  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL,
    transports TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    at INTEGER NOT NULL,
    seen INTEGER NOT NULL
  );

  CREATE VIRTUAL TABLE found USING fts5(kind UNINDEXED, id UNINDEXED, text, tokenize = 'porter unicode61');
  `,
];

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.query('PRAGMA user_version').get() as { user_version: number };
  if (version > MIGRATIONS.length) {
    throw new Error(`This database was made by a newer Paper Aero (version ${version}).`);
  }
  MIGRATIONS.slice(version).forEach((sql, i) => {
    db.transaction(() => {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${version + i + 1}`);
    })();
  });
  return db;
}
