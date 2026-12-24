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
  older.exec(`ALTER TABLE messages DROP COLUMN heard; ALTER TABLE messages DROP COLUMN spoken; PRAGMA user_version = ${newest - 1}`);
  older.exec("INSERT INTO settings (name, value) VALUES ('kept', 'yes')");
  older.close();
  openDatabase(path).close();

  const before = `${path}.before-${newest - 1}`;
  expect([versionOf(path), versionOf(before)]).toEqual([newest, newest - 1]);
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
