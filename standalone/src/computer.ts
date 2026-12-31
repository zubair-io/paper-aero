import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FolderProblem, Folders, lend, nameHere, offeredFrom, RECORDS } from '../../core/src/index.ts';
import { callerFor, leave, Lending, LendingProblem, pairWith } from './lending.ts';

const HOW = `Lets a Paper Aero on another computer work on projects on this one.

  connect <link>   connect to the Paper Aero that made the link, under Devices. With - it reads the link from what is typed in.
                   The folders from last time are back when it's the same one
  disconnect       end that
  look <folder>    show what workers would get of a folder, and what is left out because it looks like a key or a backup
                   (--json: as JSON)
  add <folder>     let it work on this folder: a git repository, or any other folder
  remove <folder>  stop that. The folder stays as it is
  list             which folders those are (--json: with the home, and what is wrong with a folder)
  start            stay connected (--json: say how it stands as lines of JSON, and end when the input is closed)

With --bring, look and add read from what is typed in, one on each line, what to give workers although it's left out.

Its commands are shut in to a copy. A change becomes a pull request, opened with your sign-in on this computer, or is
saved in the folder with your yes, given at home.`;

const lending = new Lending(resolve(process.env['DATA'] ?? join(homedir(), '.paper-aero-computer')));
const name = process.env['COMPUTER_NAME'] || nameHere();
const copies = join(lending.folder, 'copies');
const known = new Folders(join(copies, RECORDS));
const FLAGS = new Set(['--json', '--bring']);
const sizeOf = (bytes: number) => (bytes < 1_000_000 ? `${Math.ceil(bytes / 1_000)} KB` : `${Math.round(bytes / 1_000_000)} MB`);

async function main([what, ...rest]: string[]): Promise<void> {
  const given = rest.filter((each) => !FLAGS.has(each)).join(' ');
  const bring = async () => (rest.includes('--bring') ? (await Bun.stdin.text()).split('\n').filter(Boolean) : []);
  switch (what) {
    case 'connect':
      lending.key = await pairWith(given === '-' ? await Bun.stdin.text() : given, `${name}, for projects`);
      lending.bringBack();
      return console.log(`Connected to ${lending.key!.origin}. Now start it. If ${name} asks for your yes there, give it under Connections.`);
    case 'disconnect': {
      if (!lending.key) throw new LendingProblem('This computer isn’t connected to a Paper Aero.');
      const { origin } = lending.key;
      const wasTold = await leave(lending);
      lending.folders.forEach((folder) => known.remove(folder));
      lending.forget();
      return console.log(`This computer is disconnected.${wasTold ? '' : ` ${origin} couldn’t be told, so remove it there too, under Devices.`}${existsSync(copies) ? ` The copies workers made are still in ${copies}.` : ''}`);
    }
    case 'look': {
      if (!given) throw new LendingProblem('Say which folder.');
      const look = await known.look(resolve(given), await bring());
      if (rest.includes('--json')) return console.log(JSON.stringify(look));
      const { folder, repository, files, bytes, leftOut, more, inside } = look;
      const lines = repository
        ? [`${folder} is a git repository. Workers get its last commit${repository.branch && `, on ${repository.branch}`}.`, ...(repository.behind ? [`It lacks ${repository.behind} ${repository.behind === 1 ? 'commit' : 'commits'} that ${repository.than} has.`] : [])]
        : [
            `Workers get ${files} ${files === 1 ? 'file' : 'files'} of ${folder}, ${sizeOf(bytes)}.`,
            ...(leftOut.length ? ['Left out:', ...leftOut.map(({ path, why }) => `  ${path}  ${why}`), ...(more ? [`  and ${more} more`] : [])] : []),
            ...(inside.length ? ['Projects in it, to add by themselves:', ...inside.map((each) => `  ${each.folder}`)] : []),
          ];
      return console.log(lines.join('\n'));
    }
    case 'add': {
      if (!given) throw new LendingProblem('Say which folder.');
      const project = await known.add(resolve(given), await bring());
      lending.folders = [...lending.folders, project.path];
      return console.log(`${project.name} can be worked on from now on.${project.record ? ' It isn’t in git, so its files as they are now are what workers get. Use look to see which ones.' : ''}`);
    }
    case 'remove': {
      const path = known.at(resolve(given))?.path ?? resolve(given);
      if (!lending.folders.includes(path)) throw new LendingProblem('That folder wasn’t added.');
      lending.folders = lending.folders.filter((each) => each !== path);
      known.remove(path);
      return console.log('It’s taken away. The folder itself is as it was.');
    }
    case 'list':
      if (!rest.includes('--json')) return console.log(lending.folders.join('\n') || 'None yet.');
      return console.log(JSON.stringify({ home: lending.key?.origin ?? null, folders: offeredFrom(lending.folders, known).map(({ folder, name, why }) => ({ folder, name, why })) }));
    case 'start':
      return start(rest.includes('--json'));
    default:
      console.log(HOW);
  }
}

async function start(asJson: boolean): Promise<void> {
  if (!lending.key) throw new LendingProblem('This computer isn’t connected to a Paper Aero yet. Use connect first.');
  const { origin } = lending.key;
  const words = { asking: `Waiting for your yes to ${name} at ${origin}, under Connections.`, in: `${origin} can use this computer.`, away: `${origin} can’t be reached. Trying again.`, ended: 'It’s over.' };
  let before = '';
  const lent = lend({
    call: callerFor(lending),
    folders: () => lending.folders,
    copies,
    name,
    tell: (state, why, computer) => {
      if (state === before) return;
      before = state;
      console.log(asJson ? JSON.stringify({ state, why: why ?? null, computer: computer ?? null }) : state === 'ended' ? `${words.ended} ${why ?? ''}` : words[state]);
    },
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, lent.close);
  // Whoever started it holds the other end, so it doesn't go on without them.
  if (asJson) void Bun.stdin.text().then(lent.close, lent.close);
  await lent.done;
  // A command that is still being stopped doesn't hold this up.
  process.exit(before === 'ended' ? 1 : 0);
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  if (!(error instanceof LendingProblem || error instanceof FolderProblem)) throw error;
  console.error(error.message);
  process.exit(1);
});
