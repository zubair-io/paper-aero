import { chmodSync, existsSync, renameSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { inFound } from './pieces.ts';

const MIGRATIONS: (string | ((db: Database) => void))[] = [
  `
  CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT INTO counters VALUES ('rev', 0), ('ord', 0), ('worker', 0);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    ord INTEGER NOT NULL UNIQUE,
    rev INTEGER NOT NULL,
    at INTEGER NOT NULL,
    place TEXT NOT NULL DEFAULT 'main',
    author TEXT NOT NULL CHECK (author IN ('me', 'chat', 'main')),
    text TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('answering', 'answered', 'writing', 'done', 'stopped', 'failed', 'replaced')),
    reply_to TEXT REFERENCES messages(id),
    subject TEXT,
    error TEXT,
    model TEXT,
    worker TEXT,
    notes_read INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX messages_rev ON messages(rev);
  CREATE INDEX messages_place ON messages(place, ord);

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

  CREATE TABLE drafts (
    place TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    files TEXT NOT NULL,
    rev INTEGER NOT NULL
  );

  CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    key TEXT,
    slots INTEGER NOT NULL,
    from_host INTEGER NOT NULL DEFAULT 0,
    token_limit INTEGER,
    period TEXT CHECK (period IN ('day', 'week', 'month')),
    empty_until INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE models (
    id TEXT PRIMARY KEY,
    connection TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    in_use INTEGER NOT NULL DEFAULT 0,
    rating INTEGER NOT NULL DEFAULT 3 CHECK (rating BETWEEN 1 AND 5),
    context INTEGER,
    UNIQUE (connection, name)
  );
  CREATE TABLE usage (
    at INTEGER NOT NULL,
    connection TEXT NOT NULL,
    model TEXT NOT NULL,
    purpose TEXT NOT NULL,
    tokens_in INTEGER NOT NULL,
    tokens_out INTEGER NOT NULL,
    ms INTEGER NOT NULL
  );
  CREATE INDEX usage_connection ON usage(connection, at);

  CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE thing_names (name TEXT PRIMARY KEY, thing TEXT NOT NULL REFERENCES things(id));
  CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    thing TEXT NOT NULL REFERENCES things(id),
    text TEXT NOT NULL,
    quote TEXT NOT NULL,
    message TEXT REFERENCES messages(id),
    confirms TEXT REFERENCES messages(id),
    replaces TEXT REFERENCES notes(id),
    at INTEGER NOT NULL,
    ended INTEGER
  );
  CREATE INDEX notes_current ON notes(ended, at);
  CREATE INDEX notes_message ON notes(message);

  CREATE TABLE workers (
    id TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    rev INTEGER NOT NULL,
    title TEXT NOT NULL,
    task TEXT NOT NULL,
    question TEXT NOT NULL REFERENCES messages(id),
    state TEXT NOT NULL CHECK (state IN ('queued', 'working', 'needs_you', 'done', 'failed', 'stopped')),
    doing TEXT NOT NULL DEFAULT '',
    asks TEXT,
    summary TEXT,
    error TEXT,
    difficulty INTEGER NOT NULL,
    model TEXT,
    why TEXT NOT NULL DEFAULT '',
    can TEXT NOT NULL DEFAULT '[]',
    tz TEXT NOT NULL,
    at INTEGER NOT NULL,
    ended INTEGER
  );
  CREATE TABLE parts (
    worker TEXT NOT NULL REFERENCES workers(id),
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('waiting', 'writing', 'done')),
    PRIMARY KEY (worker, position)
  );
  CREATE TABLE changes (
    message TEXT PRIMARY KEY REFERENCES messages(id),
    worker TEXT NOT NULL REFERENCES workers(id),
    at INTEGER NOT NULL,
    applied INTEGER NOT NULL DEFAULT 0
  );

  CREATE VIRTUAL TABLE found USING fts5(kind UNINDEXED, id UNINDEXED, text, tokenize = 'porter unicode61');
  `,
  `
  ALTER TABLE workers ADD COLUMN checked INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE workers ADD COLUMN basis TEXT NOT NULL DEFAULT '';
  ALTER TABLE parts ADD COLUMN fault TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE workers ADD COLUMN pages TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE workers ADD COLUMN facts TEXT;
  `,
  `
  ALTER TABLE workers ADD COLUMN replies TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE workers ADD COLUMN held TEXT;
  ALTER TABLE workers ADD COLUMN approval TEXT;
  ALTER TABLE changes ADD COLUMN asked TEXT;
  `,
  `
  CREATE TABLE plugins (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    about TEXT NOT NULL,
    url TEXT NOT NULL,
    key TEXT,
    at INTEGER NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE plugin_tools (
    plugin TEXT NOT NULL REFERENCES plugins(id),
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    schema TEXT NOT NULL,
    reads_only INTEGER NOT NULL,
    destroys INTEGER NOT NULL,
    rule TEXT NOT NULL CHECK (rule IN ('free', 'ask', 'off')),
    changed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (plugin, name)
  );
  CREATE TABLE plugin_calls (
    plugin TEXT NOT NULL REFERENCES plugins(id),
    worker TEXT NOT NULL,
    tool TEXT NOT NULL,
    approved INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('done', 'failed', 'unknown')),
    at INTEGER NOT NULL,
    told INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX plugin_calls_by_worker ON plugin_calls (worker, plugin);
  `,
  // A fingerprint of what the call was given, to notice the same one again.
  `
  ALTER TABLE plugin_calls ADD COLUMN given TEXT;
  `,
  `
  ALTER TABLE messages ADD COLUMN spoken INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN heard INTEGER;
  `,
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    remote TEXT,
    folder TEXT NOT NULL UNIQUE,
    listed INTEGER NOT NULL,
    at INTEGER NOT NULL
  );
  `,
  // A project can be in a folder on each of several computers.
  `
  CREATE TABLE computers (
    id TEXT PRIMARY KEY,
    device TEXT NOT NULL UNIQUE,
    lent TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('asking', 'in', 'out')),
    seen INTEGER NOT NULL
  );
  CREATE TABLE project_places (
    computer TEXT NOT NULL,
    folder TEXT NOT NULL,
    project TEXT NOT NULL,
    listed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (computer, folder),
    UNIQUE (project, computer)
  );
  INSERT INTO project_places (computer, folder, project, listed) SELECT 'home', folder, id, listed FROM projects;
  CREATE TABLE known_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, remote TEXT, at INTEGER NOT NULL);
  INSERT INTO known_projects SELECT id, name, remote, at FROM projects;
  DROP TABLE projects;
  ALTER TABLE known_projects RENAME TO projects;
  CREATE TABLE worker_places (worker TEXT PRIMARY KEY, computer TEXT NOT NULL, folder TEXT NOT NULL);
  `,
  // Questions that hold work back, what the newest answer was built from, and notes left out until they're mentioned.
  `
  CREATE TABLE unanswered (
    answer TEXT PRIMARY KEY REFERENCES messages(id),
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'dropped'))
  );
  ALTER TABLE messages ADD COLUMN answers TEXT REFERENCES messages(id);
  CREATE TABLE mind (
    place TEXT PRIMARY KEY,
    answer TEXT NOT NULL REFERENCES messages(id),
    used INTEGER NOT NULL,
    room INTEGER NOT NULL,
    items TEXT NOT NULL
  );
  ALTER TABLE notes ADD COLUMN aside INTEGER NOT NULL DEFAULT 0;
  `,
  // What is set to happen by itself.
  `
  CREATE TABLE laters (
    id TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'reminder', 'work')),
    what TEXT NOT NULL,
    repeat TEXT,
    due INTEGER NOT NULL,
    first INTEGER NOT NULL,
    tz TEXT NOT NULL,
    question TEXT NOT NULL REFERENCES messages(id),
    words TEXT NOT NULL,
    own TEXT NOT NULL,
    needs TEXT NOT NULL,
    difficulty INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE arrivals (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    sender TEXT NOT NULL,
    text TEXT NOT NULL,
    mark TEXT NOT NULL,
    at INTEGER NOT NULL,
    came INTEGER NOT NULL,
    thread TEXT NOT NULL,
    mine INTEGER NOT NULL,
    known INTEGER NOT NULL,
    waits INTEGER NOT NULL,
    verdict TEXT CHECK (verdict IN ('now', 'today', 'unanswered'))
  );
  CREATE INDEX arrivals_waiting ON arrivals (waits, at);
  CREATE INDEX arrivals_thread ON arrivals (thread, at);
  `,
  // What was picked for everything (no place) and for one project, and which project a piece of work is for.
  `
  CREATE TABLE choices (place TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (place, name));
  INSERT INTO choices SELECT substr(name, 9), substr(name, 1, 7), value FROM settings WHERE substr(name, 1, 8) IN ('harness ', 'minutes ');
  DELETE FROM settings WHERE substr(name, 1, 8) IN ('harness ', 'minutes ');
  ALTER TABLE workers ADD COLUMN project TEXT;
  UPDATE workers SET project = (
    SELECT id FROM projects WHERE 'project:' || name IN (
      SELECT value FROM json_each(workers.can)
      UNION ALL SELECT each.value FROM settings, json_each(settings.value, '$.can') AS each WHERE settings.name = 'then ' || workers.id
    )
  );
  `,
  // Plug-ins that were made here: each version as it was said yes to, and which one is in use.
  `
  CREATE TABLE plugin_versions (
    plugin TEXT NOT NULL REFERENCES plugins(id),
    number INTEGER NOT NULL,
    code TEXT NOT NULL,
    reach TEXT NOT NULL,
    tools TEXT NOT NULL,
    worker TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (plugin, number)
  );
  ALTER TABLE plugins ADD COLUMN version INTEGER;
  `,
  // Photos that came up in a piece of work, and which are shown under which message. Only where they are, never the photos.
  `
  CREATE TABLE pictures (
    id TEXT PRIMARY KEY,
    worker TEXT NOT NULL REFERENCES workers(id),
    capability TEXT NOT NULL,
    ref TEXT NOT NULL,
    taken TEXT,
    place TEXT,
    about TEXT,
    width INTEGER,
    height INTEGER,
    opens TEXT,
    part INTEGER,
    position INTEGER,
    UNIQUE (worker, capability, ref)
  );
  CREATE TABLE message_pictures (
    message TEXT NOT NULL REFERENCES messages(id),
    position INTEGER NOT NULL,
    picture TEXT NOT NULL REFERENCES pictures(id),
    PRIMARY KEY (message, position)
  );
  CREATE INDEX message_pictures_by_picture ON message_pictures (picture);
  `,
  // Photos also come up while Chat answers by itself, so `work` is a worker or the question that was answered.
  `
  CREATE TABLE found_pictures (
    id TEXT PRIMARY KEY,
    work TEXT NOT NULL,
    capability TEXT NOT NULL,
    ref TEXT NOT NULL,
    taken TEXT,
    place TEXT,
    about TEXT,
    width INTEGER,
    height INTEGER,
    opens TEXT,
    part INTEGER,
    position INTEGER,
    UNIQUE (work, capability, ref)
  );
  INSERT INTO found_pictures (id, work, capability, ref, taken, place, about, width, height, opens, part, position)
    SELECT id, worker, capability, ref, taken, place, about, width, height, opens, part, position FROM pictures ORDER BY rowid;
  CREATE TABLE shown_pictures (
    message TEXT NOT NULL REFERENCES messages(id),
    position INTEGER NOT NULL,
    picture TEXT NOT NULL REFERENCES found_pictures(id),
    PRIMARY KEY (message, position)
  );
  INSERT INTO shown_pictures (message, position, picture) SELECT message, position, picture FROM message_pictures;
  DROP TABLE message_pictures;
  DROP TABLE pictures;
  ALTER TABLE found_pictures RENAME TO pictures;
  ALTER TABLE shown_pictures RENAME TO message_pictures;
  CREATE INDEX message_pictures_by_picture ON message_pictures (picture);
  `,
  // What the app around Paper Aero posted itself, by the id it gave, so the same thing is never posted twice.
  `
  ALTER TABLE messages ADD COLUMN told TEXT;
  CREATE UNIQUE INDEX messages_by_told ON messages (told) WHERE told IS NOT NULL;
  `,
  // Documents are also kept in pieces, to find the right place in a long one.
  (db) => {
    db.exec(`
      CREATE VIRTUAL TABLE found_in_pieces USING fts5(kind UNINDEXED, id UNINDEXED, start UNINDEXED, text, tokenize = 'porter unicode61');
      INSERT INTO found_in_pieces (rowid, kind, id, start, text) SELECT rowid, kind, id, 0, text FROM found WHERE kind = 'message';
      DROP TABLE found;
      ALTER TABLE found_in_pieces RENAME TO found;
    `);
    const add = db.query('INSERT INTO found (kind, id, start, text) VALUES (?, ?, ?, ?)');
    const files = db.query('SELECT id FROM files WHERE message IS NOT NULL').all() as { id: string }[];
    files.forEach(({ id }) => {
      const { name, text } = db.query('SELECT name, text FROM files WHERE id = ?').get(id) as { name: string; text: string };
      inFound(name, text).forEach((row) => add.run(row.kind, id, row.start, row.text));
    });
  },
  // What each text means, as a model read it, a piece at a time. `row` is the one in `found`.
  `
  CREATE TABLE meanings (row INTEGER NOT NULL, start INTEGER NOT NULL, model TEXT NOT NULL, numbers BLOB NOT NULL, PRIMARY KEY (row, start));
  `,
  // What kind of news a worker's message is, what they said to its question, where news came from, and what waits for a review.
  `
  ALTER TABLE messages ADD COLUMN tells TEXT;
  ALTER TABLE messages ADD COLUMN settled TEXT;
  ALTER TABLE messages ADD COLUMN because TEXT;
  ALTER TABLE workers ADD COLUMN review TEXT;
  `,
  // Something live that goes with a message, and what they had open when they wrote one.
  `
  ALTER TABLE messages ADD COLUMN cards TEXT;
  ALTER TABLE messages ADD COLUMN in_front TEXT;
  `,
];

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.query('PRAGMA user_version').get() as { user_version: number };
  if (version > MIGRATIONS.length) {
    throw new Error(`This database was made by a newer Paper Aero (version ${version}).`);
  }
  if (version > 0 && version < MIGRATIONS.length) keepCopy(db, `${path}.before-${version}`);
  MIGRATIONS.slice(version).forEach((step, i) => {
    db.transaction(() => {
      if (typeof step === 'string') db.exec(step);
      else step(db);
      db.exec(`PRAGMA user_version = ${version + i + 1}`);
    })();
  });
  return db;
}

/** An older Paper Aero can't open what a newer one changed, so going back needs the database as it was. */
function keepCopy(db: Database, to: string): void {
  if (existsSync(to)) return;
  const partial = `${to}.${crypto.randomUUID()}.part`;
  db.query('VACUUM INTO ?').run(partial);
  chmodSync(partial, 0o600);
  renameSync(partial, to);
}
