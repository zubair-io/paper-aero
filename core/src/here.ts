import { hostname } from 'node:os';
import type { System } from './computers.ts';

const SYSTEMS: Partial<Record<NodeJS.Platform, System>> = { darwin: 'mac', linux: 'linux', win32: 'windows' };

export const systemHere = (): System => SYSTEMS[process.platform] ?? 'other';
export const nameHere = (): string => hostname().replace(/\.(local|lan|home)$/i, '');
