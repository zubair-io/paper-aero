import type { Role } from './types';

/** How much a worker may do, the least first. Each reads on from "may". */
export const ROLES: { id: Role; may: string }[] = [
  { id: 'look', may: 'only look' },
  { id: 'ask', may: 'act with your yes each time' },
  { id: 'set', may: 'act as each plug-in is set' },
];

export const mayOf = (role: Role): string => ROLES.find(({ id }) => id === role)!.may;

/** A piece of work can be held to less than is set for it, never get more. */
export const upTo = (most: Role): typeof ROLES =>
  ROLES.slice(0, ROLES.findIndex(({ id }) => id === most) + 1);
