import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/db.ts';
import { Pictures, picturesUnder } from '../src/pictures.ts';
import { Store } from '../src/store.ts';
import { cleanUp, folder } from './help.ts';

afterEach(cleanUp);

/** Each takes back one step, for a database from before it. The newest is first. */
const WITHOUT_CARDS = 'ALTER TABLE messages DROP COLUMN cards; ALTER TABLE messages DROP COLUMN in_front;';
const WITHOUT_TELLS = 'ALTER TABLE messages DROP COLUMN tells; ALTER TABLE messages DROP COLUMN settled; ALTER TABLE messages DROP COLUMN because; ALTER TABLE workers DROP COLUMN review;';

const versionOf = (path: string) => {
  const db = new Database(path, { readonly: true });
  const { user_version: version } = db.query('PRAGMA user_version').get() as { user_version: number };
  db.close();
  return version;
};

test('keeps the database as it was before it steps up, and a new one leaves nothing behind', () => {
  const path = join(folder(), 'paper-aero.sqlite');
  openDatabase(path).close();
  const newest = versionOf(path);
  expect(existsSync(`${path}.before-0`)).toBe(false);

  const older = new Database(path);
  const work = older.query(`INSERT INTO workers (id, number, rev, title, task, question, state, doing, difficulty, model, why, can, tz, at, checked) VALUES (?1, ?2, 1, 'Fix it', 'Fix it', '', 'done', '', 1, NULL, '', ?3, 'UTC', 0, 0)`);
  work.run('maker', 1, '["project:app"]');
  work.run('reader', 2, '["tracker"]');
  work.run('other', 3, '["web"]');
  older.exec(`${WITHOUT_CARDS} ${WITHOUT_TELLS} DROP TABLE meanings; DROP INDEX messages_by_told; ALTER TABLE messages DROP COLUMN told; DROP TABLE message_pictures; DROP TABLE pictures; DROP TABLE plugin_versions; ALTER TABLE plugins DROP COLUMN version; DROP TABLE choices; ALTER TABLE workers DROP COLUMN project; DROP TABLE arrivals; DROP TABLE laters; DROP TABLE unanswered; DROP TABLE mind; ALTER TABLE messages DROP COLUMN answers; ALTER TABLE notes DROP COLUMN aside; DROP TABLE worker_places; DROP TABLE project_places; DROP TABLE computers; DROP TABLE projects; CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, remote TEXT, folder TEXT NOT NULL UNIQUE, listed INTEGER NOT NULL, at INTEGER NOT NULL); INSERT INTO projects VALUES ('p', 'app', NULL, '/app', 1, 0); PRAGMA user_version = ${newest - 13}`);
  older.exec(`INSERT INTO settings (name, value) VALUES ('kept', 'yes'), ('harness p', 'pi'), ('minutes p', '30'), ('packages p', 'yes'), ('then reader', '{"title":"Fix it","can":["project:app"]}')`);
  older.close();
  openDatabase(path).close();

  const now = new Database(path, { readonly: true });
  expect(now.query('SELECT computer, folder, project, listed FROM project_places').all()).toEqual([{ computer: 'home', folder: '/app', project: 'p', listed: 1 }]);
  expect(now.query('SELECT place, name, value FROM choices ORDER BY name').all()).toEqual([{ place: 'p', name: 'harness', value: 'pi' }, { place: 'p', name: 'minutes', value: '30' }]);
  expect(now.query('SELECT name FROM settings ORDER BY name').all()).toEqual([{ name: 'kept' }, { name: 'packages p' }, { name: 'then reader' }]);
  expect(now.query('SELECT id, project FROM workers ORDER BY number').all()).toEqual([{ id: 'maker', project: 'p' }, { id: 'reader', project: 'p' }, { id: 'other', project: null }]);
  now.close();
  const before = `${path}.before-${newest - 13}`;
  expect([versionOf(path), versionOf(before)]).toEqual([newest, newest - 13]);
  expect(statSync(before).mode & 0o777).toBe(0o600);
  const copy = new Database(before, { readonly: true });
  expect(copy.query("SELECT value FROM settings WHERE name = 'kept'").get()).toEqual({ value: 'yes' });
  copy.close();
});

test('documents that are here already are kept in pieces too', () => {
  const path = join(folder(), 'paper-aero.sqlite');
  openDatabase(path).close();
  const older = new Database(path);
  const lease = `${'Rent is due on the first. '.repeat(400)}The deposit is 900 dollars.`;
  older.exec(`
    ${WITHOUT_CARDS}
    ${WITHOUT_TELLS}
    DROP TABLE meanings;
    DROP TABLE found;
    CREATE VIRTUAL TABLE found USING fts5(kind UNINDEXED, id UNINDEXED, text, tokenize = 'porter unicode61');
    INSERT INTO messages (id, ord, rev, at, place, author, text, state) VALUES ('m', 1, 1, 0, 'main', 'me', 'My lease', 'answered');
    INSERT INTO files (id, message, position, name, kind, mime, bytes, text, at) VALUES ('f', 'm', 0, 'lease.md', 'document', 'text/markdown', 1, '${lease}', 0), ('p', 'm', 1, 'door.jpg', 'photo', 'image/jpeg', 1, '', 0);
    INSERT INTO found (kind, id, text) VALUES ('message', 'm', 'My lease'), ('file', 'f', 'lease.md\n${lease}'), ('file', 'p', 'door.jpg\n');
    PRAGMA user_version = ${versionOf(path) - 4}`);
  older.close();

  const store = new Store(openDatabase(path));
  const [hit] = store.search('deposit', 5);
  expect(hit).toMatchObject({ file: 'lease.md', message: 'm' });
  expect(lease.slice(hit!.from!)).toContain('900 dollars');
  expect(hit!.from).toBeGreaterThan(8_000);
  expect(store.search('door', 5)).toMatchObject([{ file: 'door.jpg', from: null }]);
  expect(store.search('lease', 5).map(({ file }) => file).sort()).toEqual([null, 'lease.md'].sort());
  store.db.close();
});

test('messages from before there were live cards stay as they were, and can have one from then on', () => {
  const path = join(folder(), 'paper-aero.sqlite');
  openDatabase(path).close();
  const newest = versionOf(path);
  const older = new Database(path);
  older.exec(`
    ${WITHOUT_CARDS}
    INSERT INTO messages (id, ord, rev, at, place, author, text, state, tells, settled, because) VALUES ('asked', 1, 1, 0, 'main', 'chat', 'Which one?', 'done', 'asks', 'The first', 'Mail');
    UPDATE counters SET value = 1;
    PRAGMA user_version = ${newest - 1}`);
  older.close();

  const store = new Store(openDatabase(path));
  expect(store.message('asked')).toMatchObject({ text: 'Which one?', tells: 'asks', settled: 'The first', because: 'Mail', cards: [], inFront: null });
  const card = { kind: 'chart', id: 'c1', title: 'Rain', words: 'Rain this week.' };
  expect(store.post({ place: 'main', author: 'chat', text: 'Here it is.', cards: [card] })).toMatchObject({ cards: [card], tells: null });
  store.db.close();
});

test('refuses a database made by a newer one', () => {
  const path = join(folder(), 'paper-aero.sqlite');
  const db = openDatabase(path);
  db.exec('PRAGMA user_version = 999');
  db.close();
  expect(() => openDatabase(path)).toThrow('newer Paper Aero');
});

test('photos under an answer are still there when Chat can show some itself', () => {
  const path = join(folder(), 'paper-aero.sqlite');
  openDatabase(path).close();
  const newest = versionOf(path);
  const older = new Database(path);
  older.exec(`
    ${WITHOUT_CARDS}
    ${WITHOUT_TELLS}
    DROP TABLE meanings;
    DROP INDEX messages_by_told;
    ALTER TABLE messages DROP COLUMN told;
    INSERT INTO workers (id, number, rev, title, task, question, state, doing, difficulty, model, why, can, tz, at, checked) VALUES ('finder', 1, 1, 'Find', 'Find', '', 'done', '', 1, NULL, '', '[]', 'UTC', 0, 0);
    INSERT INTO messages (id, ord, rev, at, place, author, text, state, worker) VALUES ('answer', 1, 1, 0, 'main', 'chat', 'Two.', 'done', 'finder');
    DROP TABLE message_pictures;
    DROP TABLE pictures;
    CREATE TABLE pictures (id TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES workers(id), capability TEXT NOT NULL, ref TEXT NOT NULL, taken TEXT, place TEXT, about TEXT, width INTEGER, height INTEGER, opens TEXT, part INTEGER, position INTEGER, UNIQUE (worker, capability, ref));
    CREATE TABLE message_pictures (message TEXT NOT NULL REFERENCES messages(id), position INTEGER NOT NULL, picture TEXT NOT NULL REFERENCES pictures(id), PRIMARY KEY (message, position));
    CREATE INDEX message_pictures_by_picture ON message_pictures (picture);
    INSERT INTO pictures VALUES ('a', 'finder', 'library', 'photos:1', '2026-10-08', 'Paris', 'A bridge', 640, 480, NULL, 0, 1), ('b', 'finder', 'library', 'photos:2', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0);
    INSERT INTO message_pictures VALUES ('answer', 0, 'b'), ('answer', 1, 'a');
    PRAGMA user_version = ${newest - 6}`);
  older.close();

  const db = openDatabase(path);
  expect(picturesUnder(db, 'answer').map(({ id, place }) => [id, place])).toEqual([['b', null], ['a', 'Paris']]);
  expect(new Pictures(db).shown('finder')).toEqual(['b', 'a']);
  expect(db.query('PRAGMA foreign_key_check(message_pictures)').all()).toEqual([]);
  expect(() => db.exec("INSERT INTO message_pictures VALUES ('answer', 2, 'nowhere')")).toThrow();
  db.close();
});
