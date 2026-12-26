import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Folders } from '../src/folders.ts';
import { FolderRecord, keyIn } from '../src/record.ts';
import type { Worker } from '../src/workers.ts';
import { canShut, workshop } from '../src/workshop.ts';
import { cleanUp, folder } from './help.ts';

afterEach(cleanUp);

const put = (at: string, files: Record<string, string>) => Object.entries(files).forEach(([path, text]) => (mkdirSync(dirname(join(at, path)), { recursive: true }), writeFileSync(join(at, path), text)));
const git = (at: string, ...args: string[]) => {
  const { success, stdout, stderr } = Bun.spawnSync(['git', '-C', at, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args]);
  if (!success) throw new Error(stderr.toString());
  return stdout.toString().trim();
};
const repository = (at: string) => {
  put(at, { 'a.txt': 'hello\n' });
  git(at, 'init', '-q', '-b', 'main');
  git(at, 'add', '-A');
  git(at, 'commit', '-qm', 'Start');
  return at;
};
/** Every file with what is in it, for telling that nothing else changed. */
const everything = (at: string) => Object.fromEntries((readdirSync(at, { recursive: true }) as string[]).filter((path) => lstatSync(join(at, path)).isFile()).sort().map((path) => [path, readFileSync(join(at, path), 'latin1')]));

/** A home lab: notes, a script, a backup and keys. None of it was ever in git. */
function lab() {
  const at = realpathSync(folder());
  put(at, {
    'Read me.md': '# Lab\nThe router is at 192.0.2.1.\n',
    'scripts/restart.sh': '#!/bin/sh\necho restart\n',
    'compose.yml': 'environment:\n  TOKEN: ${TOKEN}\n  PASSWORD: changeme\n',
    'router.yml': 'user: admin\npassword: fake-Pass-1234\n',
    '.env': 'KEY=fake-secret-1234\n',
    'certs/lab.pem': 'fake\n',
    'server-backup/etc/shadow': 'root:fake\n',
    'server-backup/notes.txt': 'old\n',
    '.gitignore': 'logs/\n',
    'logs/today.log': 'noise\n',
  });
  chmodSync(join(at, 'scripts/restart.sh'), 0o755);
  return at;
}

describe('a folder without git', () => {
  test('shows what workers would get, and what looks like a key or a backup stays out until it’s picked', async () => {
    const at = lab();
    const before = everything(at);
    const folders = new Folders(folder());
    const look = await folders.look(at);
    expect(look).toMatchObject({ folder: at, repository: null, files: 4, inside: [], more: 0 });
    expect(look.leftOut).toEqual([
      { path: '.env', why: 'looks like a key', may: true },
      { path: 'certs/lab.pem', why: 'looks like a key', may: true },
      { path: 'router.yml', why: 'has what looks like a password in it', may: true },
      { path: 'server-backup/', why: 'looks like a backup', may: true },
    ]);
    // A backup that is picked can still hold keys, and those are asked about by themselves.
    const more = await folders.look(at, ['server-backup/', 'router.yml']);
    expect(more.files).toBe(6);
    expect(more.leftOut.map(({ path }) => path)).toEqual(['.env', 'certs/lab.pem', 'server-backup/etc/shadow']);
    expect(folders.at(at)).toBeNull();
    expect(everything(at)).toEqual(before);
  });

  test('a part of a repository means the repository, and a folder of projects names them', async () => {
    const top = realpathSync(folder());
    repository(join(top, 'garden'));
    repository(join(top, 'deep/kitchen'));
    put(top, { 'plan.md': 'Grow things.\n', 'garden/docs/b.md': 'b\n' });
    git(join(top, 'garden'), 'update-ref', 'refs/remotes/origin/main', git(join(top, 'garden'), 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Next'));
    const folders = new Folders(folder());
    expect(await folders.look(join(top, 'garden/docs'))).toMatchObject({ folder: join(top, 'garden'), name: 'garden', repository: { branch: 'main', behind: 1, than: 'main' } });
    expect((await folders.add(join(top, 'garden/docs'))).path).toBe(join(top, 'garden'));
    const look = await folders.look(top);
    expect(look).toMatchObject({ repository: null, files: 1, inside: [{ name: 'garden' }, { name: 'kitchen' }] });
    expect(look.leftOut.map(({ path, may }) => [path, may])).toEqual([['deep/kitchen/', false], ['garden/', false]]);
  });

  test('a whole home, or where Paper Aero keeps its own things, can’t be picked', async () => {
    const own = folder();
    const folders = new Folders(join(own, 'records'));
    mkdirSync(join(own, 'records'));
    await expect(folders.look(homedir())).rejects.toThrow('whole home');
    await expect(folders.look('/')).rejects.toThrow('whole home');
    await expect(folders.add(own)).rejects.toThrow('its own things');
    await expect(folders.look(join(own, 'nothing'))).rejects.toThrow('no such folder');
  });

  test('its own things can’t be picked the first time either, and odd names and two-byte notes are read', async () => {
    const own = folder();
    put(own, { 'data/n.md': 'x\n', 'odd/:!x': 'x\n', 'odd/.gitignore': 'made.txt\n', 'odd/made.txt': 'x\n', 'odd/secrets/db': 'fake-bare\n', 'odd/forgot-password/page.ts': 'x\n' });
    writeFileSync(join(own, 'odd/from windows.txt'), Buffer.from('\uFEFFpassword: fake-Pass-1\n', 'utf16le'));
    const folders = new Folders(join(own, 'data/copies/.records'));
    await expect(folders.look(join(own, 'data'))).rejects.toThrow('its own things');
    const look = await folders.look(join(own, 'odd'));
    expect(look.files).toBe(3);
    expect(look.leftOut.map(({ path }) => path).sort()).toEqual(['from windows.txt', 'secrets/']);
  });

  test('keys are told from words', () => {
    const plain = ['token: string', 'password = getPassword()', 'const token = tokens.primary9;', '- token: --color-1a2b3c', 'token: #D94E3B', 'Type your password: then press enter', 'password: ${PASSWORD_1}', 'password: !secret wifi_2'];
    for (const each of plain) expect([each, keyIn(each)]).toEqual([each, null]);
    const keys = ['wifi password: fake-Pass-1', '| Password | fake1234 |', 'DB_PASSWORD="fake99fake"', '-----BEGIN OPENSSH PRIVATE KEY-----', 'postgres://ada:fake-secret@db/app', `ghp_${'fake0'.repeat(7)}`];
    for (const each of keys) expect([each, keyIn(each) !== null]).toEqual([each, true]);
  });
});

describe.skipIf(!canShut())('working in a folder without git', () => {
  const open = async (at = lab(), bring: string[] = []) => {
    const copies = folder();
    const folders = new Folders(join(copies, '.records'));
    const project = await folders.add(at, bring);
    const shop = workshop({ folder: copies, project })!;
    const job = (number: number, title = 'Tidy') => {
      const worker = { id: `w${number}`, number, title, summary: 'Tidied.' } as Worker;
      const context = { worker, signal: new AbortController().signal };
      return {
        use: (tool: string, input: Record<string, unknown>) => shop.use(tool, input, context),
        now: () => shop.now!(worker),
        ask: () => shop.whenDone!(worker),
        yes: (input: Record<string, unknown>) => shop.afterYes!(input, context),
        place: join(realpathSync(copies), `${number}-${title.toLowerCase()}`),
      };
    };
    return { at, copies, folders, project, job };
  };

  test('a worker gets the files without the keys, and its change goes in only with a yes, touching nothing else', async () => {
    const { at, job } = await open();
    const before = everything(at);
    const one = job(1);
    const now = await one.now();
    expect(now).toContain('Never make files with these names: .env, certs/lab.pem, router.yml, server-backup/');
    expect(Object.keys(everything(one.place)).sort()).toEqual(['.gitignore', 'Read me.md', 'compose.yml', 'scripts/restart.sh']);
    await one.use('change_file', { path: 'Read me.md', old: '192.0.2.1', new: '192.0.2.9' });
    await one.use('run', { command: 'rm compose.yml && mkdir -p new/deep && printf "#!/bin/sh\\n" > new/deep/go.sh && chmod +x new/deep/go.sh' });
    const ask = await one.ask();
    expect(ask!.detail).toContain('+The router is at 192.0.2.9.');
    expect(everything(at)).toEqual(before);

    // What they change elsewhere meanwhile is kept, and doesn't get in the way.
    put(at, { 'mine.md': 'I wrote this meanwhile.\n' });
    expect(await one.yes(ask!.input)).toEqual({ said: `Saved in ${at.split('/').at(-1)}.` });
    const { 'compose.yml': _, ...rest } = before;
    expect(everything(at)).toEqual({ ...rest, 'mine.md': 'I wrote this meanwhile.\n', 'Read me.md': '# Lab\nThe router is at 192.0.2.9.\n', 'new/deep/go.sh': '#!/bin/sh\n' });
    expect(lstatSync(join(at, 'new/deep/go.sh')).mode & 0o111).toBeTruthy();
    expect(lstatSync(join(at, 'scripts/restart.sh')).mode & 0o777).toBe(0o755);
    // The same yes again changes nothing.
    put(at, { 'Read me.md': 'Mine again.\n' });
    await one.yes(ask!.input);
    expect(readFileSync(join(at, 'Read me.md'), 'utf8')).toBe('Mine again.\n');
    // The next one starts from what is there now.
    const two = job(2);
    await two.now();
    expect(readFileSync(join(two.place, 'Read me.md'), 'utf8')).toBe('Mine again.\n');
    expect(existsSync(join(two.place, 'mine.md'))).toBe(true);
  });

  test('a file they changed themselves is never written over: the worker gets it and asks again', async () => {
    const { at, job } = await open();
    const one = job(1);
    await one.now();
    await one.use('change_file', { path: 'Read me.md', old: '# Lab', new: '# My lab' });
    const ask = await one.ask();
    put(at, { 'Read me.md': '# Lab\nThe router is at 192.0.2.1.\n\n\n\n\nMy own line.\n' });
    const after = await one.yes(ask!.input);
    expect(after.task).toContain('Nothing clashed');
    expect(readFileSync(join(at, 'Read me.md'), 'utf8')).toStartWith('# Lab\n');
    const again = await one.ask();
    await one.yes(again!.input);
    expect(readFileSync(join(at, 'Read me.md'), 'utf8')).toBe('# My lab\nThe router is at 192.0.2.1.\n\n\n\n\nMy own line.\n');
  });

  test('something workers aren’t shown is never written over, and nor is what a link leads to', async () => {
    const { at, job } = await open();
    const outside = realpathSync(folder());
    const one = job(1);
    await one.now();
    await one.use('write_file', { path: '.env', text: 'KEY=none\n' });
    await one.use('write_file', { path: 'extra/a.md', text: 'a\n' });
    const ask = await one.ask();
    expect(await one.yes(ask!.input)).toEqual({ said: expect.stringContaining('.env is there already'), blocked: true });
    expect(readFileSync(join(at, '.env'), 'utf8')).toBe('KEY=fake-secret-1234\n');
    expect(existsSync(join(at, 'extra'))).toBe(false);
    rmSync(join(at, '.env'));
    symlinkSync(outside, join(at, 'extra'));
    expect(await one.yes(ask!.input)).toEqual({ said: expect.stringContaining('extra is there already'), blocked: true });
    expect(readdirSync(outside)).toEqual([]);
    rmSync(join(at, 'extra'));
    expect((await one.yes(ask!.input)).blocked).toBeUndefined();
    expect(readFileSync(join(at, 'extra/a.md'), 'utf8')).toBe('a\n');
  });

  test('what was cut off halfway is finished by the same yes', async () => {
    const { at, job } = await open();
    const one = job(1);
    await one.now();
    await one.use('change_file', { path: 'Read me.md', old: '# Lab', new: '# My lab' });
    await one.use('write_file', { path: 'b.md', text: 'b\n' });
    const ask = await one.ask();
    put(at, { 'b.md': 'b\n' });
    expect((await one.yes(ask!.input)).said).toStartWith('Saved in');
    expect(readFileSync(join(at, 'Read me.md'), 'utf8')).toStartWith('# My lab');
  });

  // For root, every folder can be written to.
  test.skipIf(process.getuid?.() === 0)('all of a change goes in or nothing, also when it stops halfway', async () => {
    const { at, job } = await open();
    put(at, { 'old/a.md': 'a\n', 'z/b.md': 'b\n' });
    chmodSync(join(at, 'old'), 0o700);
    const one = job(1);
    await one.now();
    await one.use('run', { command: 'rm -r old && echo new > "Read me.md" && mkdir m && echo new > m/c.md && echo new > z/b.md' });
    const ask = await one.ask();
    const before = everything(at);
    chmodSync(join(at, 'z'), 0o555);
    const { said, blocked } = await one.yes(ask!.input);
    chmodSync(join(at, 'z'), 0o755);
    expect([said, blocked]).toEqual([expect.stringContaining('may not be changed'), true]);
    expect(everything(at)).toEqual(before);
    expect(existsSync(join(at, 'm'))).toBe(false);
    expect(lstatSync(join(at, 'old')).mode & 0o777).toBe(0o700);
    expect((await one.yes(ask!.input)).blocked).toBeUndefined();
    expect(readFileSync(join(at, 'm/c.md'), 'utf8')).toBe('new\n');
    expect(existsSync(join(at, 'old'))).toBe(false);
  });

  test('what they went on with meanwhile stays, and they hear where the version before it is', async () => {
    const { at, copies, job } = await open();
    put(at, { 'b.md': 'b\n' });
    const one = job(1);
    await one.now();
    await one.use('run', { command: 'echo new > "Read me.md" && echo new > b.md' });
    const ask = await one.ask();
    // They write in the first file right after the change came into it, and in the second one too.
    const sent = FolderRecord.prototype as unknown as { isReached(path: string): boolean };
    const { isReached } = sent;
    sent.isReached = function (path) {
      if (path === 'b.md') put(at, { 'Read me.md': 'Mine.\n', 'b.md': 'Mine too.\n' });
      return isReached.call(this, path);
    };
    const { said, blocked } = await one.yes(ask!.input);
    sent.isReached = isReached;
    expect(blocked).toBe(true);
    expect(said).toContain('look at them before you go on: Read me.md.');
    expect(said).not.toContain('Nothing was changed');
    expect([readFileSync(join(at, 'Read me.md'), 'utf8'), readFileSync(join(at, 'b.md'), 'utf8')]).toEqual(['Mine.\n', 'Mine too.\n']);
    const kept = /in ([^ ]+)\.$/.exec(said)![1]!.replace('~', homedir());
    expect(realpathSync(kept)).toStartWith(realpathSync(copies));
    expect(readFileSync(join(kept, 'Read me.md'), 'utf8')).toStartWith('# Lab');
  });

  test('a file can take the place of a folder, but not of what workers aren’t shown in it', async () => {
    const { at, job } = await open();
    put(at, { 'notes/a.md': 'a\n' });
    const one = job(1);
    await one.now();
    await one.use('run', { command: 'rm -r notes && echo one > notes' });
    const ask = await one.ask();
    put(at, { 'notes/.env': 'KEY=fake-secret-1234\n' });
    expect((await one.yes(ask!.input)).blocked).toBe(true);
    expect(readFileSync(join(at, 'notes/a.md'), 'utf8')).toBe('a\n');
    rmSync(join(at, 'notes/.env'));
    expect((await one.yes(ask!.input)).blocked).toBeUndefined();
    expect(readFileSync(join(at, 'notes'), 'utf8')).toBe('one\n');
  });

  test('what was picked goes along, it stays that way after a restart, and taking it off ends it', async () => {
    const at = lab();
    const { copies, job } = await open(at, ['router.yml']);
    const one = job(1);
    await one.now();
    expect(existsSync(join(one.place, 'router.yml'))).toBe(true);
    const later = new Folders(join(copies, '.records'));
    expect(later.at(at)!.record!.bring).toEqual(['router.yml']);
    later.remove(at);
    expect(later.at(at)).toBeNull();
    // A key that comes later isn't shown either.
    put(at, { 'wifi.md': 'wifi password: fake-Pass-1\n' });
    const again = await later.add(at);
    const shop = workshop({ folder: copies, project: again })!;
    const next = { id: 'w9', number: 9, title: 'Later' } as Worker;
    expect(await shop.now!(next)).toContain('wifi.md');
    expect(existsSync(join(copies, '9-later/wifi.md'))).toBe(false);
  });

  test('an empty folder works too', async () => {
    const { at, job } = await open(realpathSync(folder()));
    const one = job(1);
    await one.now();
    await one.use('write_file', { path: 'a.md', text: 'first\n' });
    const ask = await one.ask();
    await one.yes(ask!.input);
    expect(everything(at)).toEqual({ 'a.md': 'first\n' });
  });
});
