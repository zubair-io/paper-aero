import type { Ask, Capability } from './capability.ts';
import type { Levels } from './levels.ts';

/** How much a worker may do: only look, act after a yes each time, or whatever is set for each thing it uses. */
export type Role = 'look' | 'ask' | 'set';

/** The strictest first. */
export const ROLES: Role[] = ['look', 'ask', 'set'];
const ROLE = 'role';

export const isRole = (value: unknown): value is Role => ROLES.some((role) => role === value);
const asRole = (value: string | null): Role => (isRole(value) ? value : 'set');
export const stricter = (a: Role, b: Role): Role => (ROLES.indexOf(a) < ROLES.indexOf(b) ? a : b);

/** What was picked for this project, or for everything. */
export const roleIn = (levels: Levels, project: string | null): Role => asRole(levels.nearest(project, ROLE));

/** A piece of work can be held to less than its project allows, and never gets more. */
export const roleOf = (levels: Levels, { id, project }: { id: string; project: string | null }): Role => stricter(roleIn(levels, project), asRole(levels.own(id, ROLE)));

export const hasOwnRole = (levels: Levels, place: string): boolean => levels.own(place, ROLE) !== null;
export const pickRole = (levels: Levels, place: string | null, role: Role | null): void => levels.pick(place, ROLE, role);

export const ABOUT_ROLE: Record<Role, string> = {
  look: 'You may only look in this work: the person allows no changes. Nothing you have changes anything. If the task asks for a change, find out all you can and say plainly that it wasn’t made because this work may only look. Never write as if it was.',
  ask: 'In this work the person is asked before anything you do takes effect. Make the call as usual: they are asked by the program, not by you, and you are told what came of it.',
  set: '',
};

const ONLY_LOOKS = 'Nothing was done. The person only allows looking in this work.';
const NEEDS_YES = 'That needs the person’s yes, so nothing was done.';

/**
 * What is left of something under this role, or null when nothing is. The role is looked up again at every call, because
 * the person can make it stricter while the work goes on.
 */
export function heldTo(each: Capability, role: Role, now: () => Role): Capability | null {
  const { acts = [], looks = [], handsOn } = each;
  const onlyLooks = (tool: string) => (handsOn ? looks.includes(tool) : !acts.includes(tool));
  if (!handsOn && !acts.length) return each;
  const held: Capability = {
    ...each,
    needsYes: async (tool, input, worker) => {
      const own = (await each.needsYes?.(tool, input, worker)) ?? null;
      return own || each.knowsRoles || now() !== 'ask' || !acts.includes(tool) ? own : (each.askFirst?.(tool, input, worker) ?? askingFor(each, tool, input));
    },
    use: async (tool, input, context) => {
      const role = now();
      if (role === 'look' && !onlyLooks(tool)) return ONLY_LOOKS;
      if (role === 'ask' && acts.includes(tool) && !context.approved && !each.knowsRoles) return NEEDS_YES;
      return each.use(tool, input, context);
    },
  };
  if (role !== 'look') return held;
  if (handsOn && !each.aboutLooking) return null;
  const tools = each.tools.filter((tool) => onlyLooks(tool.function.name));
  if (!tools.length) return null;
  // Without hands it reads and reports like any other worker. What was made before it was held back can still be offered.
  const { check: _check, house: _house, harness: _harness, receipt: _receipt, inWords: _inWords, fromWords: _fromWords, acts: _acts, ...rest } = held;
  return { ...rest, tools, about: each.aboutLooking ?? each.about, ...(handsOn && { handsOn: false }), onlyLooks: true };
}

function askingFor({ name, label = name }: Capability, tool: string, input: Record<string, unknown>): Ask {
  return {
    question: `May I use ${label} to do “${tool.replace(/_+/g, ' ')}”?`,
    detail: `${label}: ${tool}\n\n${JSON.stringify(input, null, 2)}`,
    mind: [],
    yes: 'Yes, do it',
    no: 'Not now',
    input,
  };
}
