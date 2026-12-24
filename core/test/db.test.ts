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
  older.exec(`DROP TABLE arrivals; DROP TABLE laters; DROP TABLE unanswered; DROP TABLE mind; ALTER TABLE messages DROP COLUMN answers; ALTER TABLE notes DROP COLUMN aside; DROP TABLE worker_places; DROP TABLE project_places; DROP TABLE computers; DROP TABLE projects; CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, remote TEXT, folder TEXT NOT NULL UNIQUE, listed INTEGER NOT NULL, at INTEGER NOT NULL); INSERT INTO projects VALUES ('p', 'app', NULL, '/app', 1, 0); PRAGMA user_version = ${newest - 4}`);
  older.exec("INSERT INTO settings (name, value) VALUES ('kept', 'yes')");
  older.close();
  openDatabase(path).close();

  const now = new Database(path, { readonly: true });
  expect(now.query('SELECT computer, folder, project, listed FROM project_places').all()).toEqual([{ computer: 'home', folder: '/app', project: 'p', listed: 1 }]);
  now.close();
  const before = `${path}.before-${newest - 3}`;
  expect([versionOf(path), versionOf(before)]).toEqual([newest, newest - 3]);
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
