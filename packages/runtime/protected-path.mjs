import { win32 } from 'node:path';
import { CrewLinkError } from '../core/contracts/actor.mjs';

import { isProtectedPath } from '../shared/protected-path.js';
export { isProtectedPath };

export function checkProjectPath(path) {
  if (isProtectedPath(path)) throw new CrewLinkError('file/protected-path');
  return path;
}

// A real path must match the requested location, even for redirects back into
// the project. Match a whole drive-path component, never a sibling prefix.
export function checkWindowsPath(root, expected, resolved) {
  const key = path => win32.normalize(path).toLowerCase().replace(/\\$/, '');
  const base = key(root), actual = key(resolved);
  if (!/^[a-z]:[\\/]/i.test(root) || actual !== key(expected)
    || (actual !== base && !actual.startsWith(base + '\\'))) throw new CrewLinkError('file/unsafe-path');
}
