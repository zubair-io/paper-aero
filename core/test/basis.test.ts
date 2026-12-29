import { afterEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/capability.ts';
import { call, cleanUp, folder, has, openWith, scripted } from './help.ts';

afterEach(cleanUp);

const calendar = (more: Partial<Capability> = {}): Capability => ({
  name: 'calendar',
  label: 'Calendar',
  summary: 'see the calendar',
  about: 'Look in the calendar.',
  isPrivate: true,
  readsOutside: false,
  tools: [{ type: 'function', function: { name: 'look', description: '', parameters: {} } }],
  doing: () => 'Looking',
  use: async () => 'Tea at 4.',
  ...more,
});

async function basisWith(capability: Capability, looks: boolean) {
  const model = scripted(async (turns, write, _signal, tools) => {
    if (has(tools, 'hand_off')) return turns.at(-1)!.role === 'tool' ? write('On it.') : call('hand_off', { title: 'Week', task: 'Write about the week', difficulty: 3, needs: ['calendar'] });
    if (has(tools, 'plan')) return call('plan', { parts: ['All'] });
    if (looks && has(tools, 'look') && turns.at(-1)!.role !== 'tool') return call('look', {});
    write('Tea is at 4 on Monday.');
  });
  const home = openWith(model, folder(), { slots: 1, capabilities: [capability] });
  home.say('Write me an overview of my week.');
  await home.idle();
  const { approval, id } = home.workers.byNumber(1)!;
  if (approval) {
    home.workers.decide(id, approval.id, true);
    await home.idle();
  }
  const { state, basis } = home.workers.byNumber(1)!;
  expect(state).toBe('done');
  return basis;
}

describe('what finished work says it rests on', () => {
  test('a source that keeps no record of its use is named', async () => {
    expect(await basisWith(calendar(), true)).toStartWith('Made with Calendar. Anything it didn’t give comes from what the model remembers');
  });

  test('a source without a label goes by its name', async () => {
    expect(await basisWith(calendar({ label: undefined }), true)).toStartWith('Made with calendar. ');
  });

  test('a source it had and never used isn’t named', async () => {
    expect(await basisWith(calendar(), false)).toStartWith('Nothing here was looked up.');
  });

  test('one that changes something is named once they said yes, and not when it changed nothing', async () => {
    const changes = { acts: ['look'], knowsRoles: true };
    const ask = { question: 'May I?', detail: '', mind: [], yes: 'Yes', no: 'No', input: {} };
    expect(await basisWith(calendar({ ...changes, needsYes: async () => ask }), true)).toStartWith('Made with Calendar. ');
    expect(await basisWith(calendar({ ...changes, needsYes: async () => null }), true)).toStartWith('Nothing here was looked up.');
  });

  test('a source with its own record is believed', async () => {
    expect(await basisWith(calendar({ used: () => 'look, twice' }), true)).toStartWith('Made with Calendar (look, twice). ');
    expect(await basisWith(calendar({ used: () => '' }), true)).toStartWith('Nothing here was looked up.');
  });
});
