import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { lend, nameHere, projectAt } from '../../core/src/index.ts';
import { callerFor, Lending, LendingProblem, pairWith } from './lending.ts';

const HOW = `Lets a Paper Aero on another computer work on projects on this one.

  connect <link>   connect to the Paper Aero that made the link, under Devices
  add <folder>     let it work on the git repository in this folder
  remove <folder>  stop that
  list             which folders those are
  start            stay connected (--json: say how it stands as lines of JSON)

Its commands are shut in to a copy, and a change goes in only with your yes, given at home.`;

const lending = new Lending(resolve(process.env['DATA'] ?? join(homedir(), '.paper-aero-computer')));
const name = process.env['COMPUTER_NAME'] || nameHere();

async function main([what, ...rest]: string[]): Promise<void> {
  const given = rest.filter((each) => each !== '--json').join(' ');
  switch (what) {
    case 'connect':
      lending.key = await pairWith(given, `${name}, for projects`);
      return console.log(`Connected to ${lending.key!.origin}. Now start it, and say yes to ${name} there, under Connections.`);
    case 'add': {
      const project = given ? projectAt(resolve(given)) : null;
      if (!project) throw new LendingProblem('That isn’t the top folder of a git repository with a commit in it.');
      lending.folders = [...lending.folders, project.path];
      return console.log(`${project.name} can be worked on from now on.`);
    }
    case 'remove': {
      const path = projectAt(resolve(given))?.path ?? resolve(given);
      if (!lending.folders.includes(path)) throw new LendingProblem('That folder wasn’t added.');
      lending.folders = lending.folders.filter((each) => each !== path);
      return console.log('It’s taken away. The folder itself is as it was.');
    }
    case 'list':
      return console.log(lending.folders.join('\n') || 'None yet.');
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
    copies: join(lending.folder, 'copies'),
    name,
    tell: (state, why) => {
      if (state === before) return;
      before = state;
      console.log(asJson ? JSON.stringify({ state, why: why ?? null }) : state === 'ended' ? `${words.ended} ${why ?? ''}` : words[state]);
    },
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, lent.close);
  await lent.done;
  // A command that is still being stopped doesn't hold this up.
  process.exit(before === 'ended' ? 1 : 0);
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  if (!(error instanceof LendingProblem)) throw error;
  console.error(error.message);
  process.exit(1);
});
