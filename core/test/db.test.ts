import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/db.ts';
import { cleanUp, folder } from './help.ts';

afterEach(cleanUp);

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
  older.exec(`ALTER TABLE messages DROP COLUMN cards; ALTER TABLE messages DROP COLUMN in_front; DROP TABLE plugin_versions; ALTER TABLE plugins DROP COLUMN version; DROP TABLE choices; ALTER TABLE workers DROP COLUMN project; DROP TABLE arrivals; DROP TABLE laters; DROP TABLE unanswered; DROP TABLE mind; ALTER TABLE messages DROP COLUMN answers; ALTER TABLE notes DROP COLUMN aside; DROP TABLE worker_places; DROP TABLE project_places; DROP TABLE computers; DROP TABLE projects; CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, remote TEXT, folder TEXT NOT NULL UNIQUE, listed INTEGER NOT NULL, at INTEGER NOT NULL); INSERT INTO projects VALUES ('p', 'app', NULL, '/app', 1, 0); PRAGMA user_version = ${newest - 7}`);
  older.exec(`INSERT INTO settings (name, value) VALUES ('kept', 'yes'), ('harness p', 'pi'), ('minutes p', '30'), ('packages p', 'yes'), ('then reader', '{"title":"Fix it","can":["project:app"]}')`);
  older.close();
  openDatabase(path).close();

  const now = new Database(path, { readonly: true });
  expect(now.query('SELECT computer, folder, project, listed FROM project_places').all()).toEqual([{ computer: 'home', folder: '/app', project: 'p', listed: 1 }]);
  expect(now.query('SELECT place, name, value FROM choices ORDER BY name').all()).toEqual([{ place: 'p', name: 'harness', value: 'pi' }, { place: 'p', name: 'minutes', value: '30' }]);
  expect(now.query('SELECT name FROM settings ORDER BY name').all()).toEqual([{ name: 'kept' }, { name: 'packages p' }, { name: 'then reader' }]);
  expect(now.query('SELECT id, project FROM workers ORDER BY number').all()).toEqual([{ id: 'maker', project: 'p' }, { id: 'reader', project: 'p' }, { id: 'other', project: null }]);
  now.close();
  const before = `${path}.before-${newest - 7}`;
  expect([versionOf(path), versionOf(before)]).toEqual([newest, newest - 7]);
  expect(statSync(before).mode & 0o777).toBe(0o600);
  const copy = new Database(before, { readonly: true });
  expect(copy.query("SELECT value FROM settings WHERE name = 'kept'").get()).toEqual({ value: 'yes' });
  copy.close();
});

test('refuses a database made by a newer one', () => {
  const path = join(folder(), 'paper-aero.sqlite');
  const db = openDatabase(path);
  db.exec('PRAGMA user_version = 999');
  db.close();
  expect(() => openDatabase(path)).toThrow('newer Paper Aero');
});
