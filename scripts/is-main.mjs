import { existsSync, realpathSync } from 'node:fs';

export function isMain(meta) {
  // Node 24.0 and 24.1 lack import.meta.main. The CLI path may include a symlink.
  if (meta.main !== undefined) return meta.main;
  const entry = process.argv[1];
  return Boolean(entry && existsSync(entry) && realpathSync(entry) === realpathSync(meta.filename));
}
