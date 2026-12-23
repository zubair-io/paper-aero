import type { Database } from 'bun:sqlite';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const LOCKED = 'locked:1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FEWEST = 32;

/** Keeps keys unreadable in the database and in every copy of it. The secret stays with the app around this one. */
export class Lock {
  private readonly key: Buffer | null;

  constructor(secret?: string) {
    if (secret !== undefined && secret.length < FEWEST) throw new Error(`The secret that locks keys needs at least ${FEWEST} characters.`);
    this.key = secret === undefined ? null : Buffer.from(hkdfSync('sha256', secret, 'paper-aero', 'keys at rest', 32));
  }

  /** `place` says where it is kept, so it can't be opened from anywhere else. Kept as it is when there is no secret. */
  close(value: string, place: string): string {
    if (!this.key) return value;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(place));
    const hidden = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return `${LOCKED}${Buffer.concat([iv, cipher.getAuthTag(), hidden]).toString('base64')}`;
  }

  /** Null when it was locked with another secret. */
  open(value: string, place: string): string | null {
    if (!value.startsWith(LOCKED)) return value;
    if (!this.key) return null;
    const all = Buffer.from(value.slice(LOCKED.length), 'base64');
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, all.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(place)).setAuthTag(all.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(all.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  /** Locks what was saved before there was a secret, and wipes the readable words from the file. */
  closeAll(db: Database): void {
    if (!this.key) return;
    const places = [
      { table: 'plugins', column: 'url' },
      { table: 'plugins', column: 'key' },
      { table: 'connections', column: 'key' },
    ];
    const open = places.flatMap(({ table, column }) =>
      (db.query(`SELECT id, ${column} AS value FROM ${table} WHERE ${column} <> '' AND ${column} NOT LIKE '${LOCKED}%'`).all() as { id: string; value: string }[]).map((row) => ({ ...row, table, column })),
    );
    if (!open.length) return;
    db.transaction(() => open.forEach(({ id, value, table, column }) => db.query(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(this.close(value, `${table}.${column}.${id}`), id)))();
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
}
