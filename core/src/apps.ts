import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { BUNDLE_ID } from './driver.ts';

export interface App {
  id: string;
  name: string;
}

const FOLDERS = ['/Applications', '/System/Applications', join(homedir(), 'Applications')];

/** They hold passwords, run commands, or change what this computer allows. Nobody can pick these. */
const NEVER = [
  /^com\.apple\.(terminal|keychainaccess|passwords|systempreferences|settings|scripteditor2|automator|shortcuts|activitymonitor|diskutility|installer|migrateassistant|console|wallet|screensharing|remotedesktop|bluetoothfileexchange)$/i,
  /^com\.googlecode\.iterm2$|^dev\.warp\.|^com\.mitchellh\.ghostty$|^net\.kovidgoyal\.kitty$|^org\.alacritty$|^co\.zeit\.hyper$|^com\.github\.wez\.wezterm$|^org\.tabby$/i,
  /^com\.apple\.dt\.|^com\.microsoft\.vscode|^com\.todesktop\.|^dev\.zed\.|^com\.exafunction\.windsurf|^com\.jetbrains\.|^com\.sublimetext\./i,
  /1password|agilebits|bitwarden|lastpass|dashlane|keepass|strongbox|enpass|protonpass|proton\.pass|nordpass|keeper/i,
  /^com\.trycua\.|paper-?aero/i,
];

export const isOffLimits = (id: string): boolean => NEVER.some((each) => each.test(id));

/** The apps on this Mac by name, with where each is. */
export function installed(folders = FOLDERS): Map<string, string> {
  const appsIn = (folder: string): string[] => {
    try {
      return readdirSync(folder)
        .filter((name) => !name.startsWith('.'))
        .map((name) => join(folder, name));
    } catch {
      // Not there, or not for this program to see.
      return [];
    }
  };
  const isApp = (path: string) => path.endsWith('.app');
  const found = folders.flatMap(appsIn).flatMap((path) => (isApp(path) ? [path] : appsIn(path).filter(isApp)));
  return new Map(found.reverse().map((path): [string, string] => [basename(path, '.app'), path]).sort(([a], [b]) => a.localeCompare(b)));
}

/** One line from what an app says about itself. */
export function aboutApp(path: string, key: 'CFBundleIdentifier' | 'CFBundleShortVersionString'): string | null {
  const file = join(path, 'Contents', 'Info.plist');
  if (!existsSync(file)) return null;
  const plain = new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(readFileSync(file, 'latin1'))?.[1];
  if (plain) return plain.trim();
  try {
    return Bun.spawnSync(['/usr/bin/plutil', '-extract', key, 'raw', '-o', '-', file]).stdout.toString().trim() || null;
  } catch {
    return null;
  }
}

export function appAt(name: string, path: string): App | null {
  const id = aboutApp(path, 'CFBundleIdentifier');
  return id && BUNDLE_ID.test(id) ? { id, name } : null;
}
