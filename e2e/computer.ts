// Another computer that lends one folder to the home at HOME_AT.
import { lend } from '../core/src/index.ts';

const {
  HOME_AT: origin,
  COOKIE: cookie,
  FOLDER: folder,
  COPIES: copies,
} = process.env as Record<string, string>;
lend({
  call: (path, init) =>
    fetch(`${origin}/api${path}`, { ...init, headers: { origin: origin!, cookie: cookie! } }),
  folders: () => [folder!],
  copies: copies!,
  name: 'Study',
  tell: (state, why) => console.log(state, why ?? ''),
});
