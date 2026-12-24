import { randomUUID } from 'node:crypto';
import { readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { CrewLinkError, requireOwner } from '../packages/runtime/shared.mjs';
import { PROFILE_ID, profileSpaces } from '../packages/runtime/profile-spaces.mjs';
import { readBackup, writeBackup } from '../packages/runtime/profile-backup.mjs';
import { restoreSnapshot } from '../packages/runtime/profile-snapshot.mjs';

export { resolveActiveDirectory } from '../packages/runtime/profile-spaces.mjs';

const object = properties => ({ type: 'object', properties });
const passphrase = { type: 'string', minLength: 8, maxLength: 256, validate: value => value.trim().length >= 8 };
const name = { type: 'string', minLength: 1, maxLength: 120, validate: value => !!value.trim() && !/[\x00-\x1f\x7f]/.test(value) };
export const PROFILE_SCHEMAS = Object.freeze({
  'profile:list': object({}),
  'profile:create': object({ name }),
  'profile:rename': object({ id: { type: 'string', maxLength: 36, pattern: PROFILE_ID }, name }),
  'profile:switch': object({ id: { type: 'string', maxLength: 36, pattern: PROFILE_ID } }),
  'profile:export': object({ passphrase }),
  'profile:restore': {
    ...object({ passphrase, name: { ...name, optional: true }, ticket: { type: 'string', optional: true, minLength: 36, maxLength: 36, pattern: PROFILE_ID } }),
    validate: input => Object.hasOwn(input, 'ticket') === Object.hasOwn(input, 'name'),
  },
});

export function profileHandlers({ dataDir, rootDir = dataDir, runtime, actor, pickSavePath, pickBackupPath, restartForProfile, isBusy, redact, readPreferences }) {
  requireOwner(actor);
  const spaces = profileSpaces({ rootDir, dataDir, runtime, actor });
  let busy = false, preview;
  const idle = () => { if (isBusy?.()) throw new CrewLinkError('profile/busy'); };
  const exclusive = operation => async input => {
    if (busy) throw new CrewLinkError('profile/busy');
    busy = true;
    try { return await operation(input); }
    catch (error) {
      if (error instanceof CrewLinkError && error.code.startsWith('profile/')) throw error;
      throw new CrewLinkError('profile/unavailable');
    } finally { busy = false; }
  };
  return {
    'profile:list': () => {
      // Count this space's databases and journals only, never traverse project folders.
      let databaseBytes = 0;
      for (const name of readdirSync(dataDir)) {
        if (!/\.sqlite(?:-wal|-shm|-journal)?$/.test(name)) continue;
        const stat = lstatSync(join(dataDir, name), { throwIfNoEntry: false });
        if (stat?.isFile()) databaseBytes += stat.size;
      }
      return spaces.list().map(item => item.current
        ? { ...item, databaseBytes, lastBackupAt: runtime.workspaceStore.getLastBackupAt() } : item);
    },
    'profile:create': exclusive(({ name }) => spaces.create(name)),
    'profile:rename': exclusive(({ id, name }) => spaces.rename(id, name)),
    'profile:switch': exclusive(({ id }) => { idle(); return spaces.switchTo(id, restartForProfile); }),
    'profile:export': exclusive(async ({ passphrase }) => {
      idle();
      const filename = await pickSavePath({ defaultName: 'CrewLink-' + new Date().toISOString().slice(0,10) + '.crewlink-backup', extension: 'crewlink-backup' });
      if (!filename) return { canceled: true };
      idle();
      const summary = await writeBackup({ filename, passphrase, dataDir, actor, redact, runtime, preferences:readPreferences?.() });
      runtime.workspaceStore.recordBackup(summary.createdAt, actor);
      return { summary };
    }),
    'profile:restore': exclusive(async ({ passphrase, name, ticket }) => {
      // Preview keeps only a native file reference, expiry and digest. Confirmation
      // reauthenticates exactly that file without caching plaintext or a password.
      if (ticket === undefined) {
        preview = undefined;
        const filename = await pickBackupPath();
        if (!filename) return { canceled: true };
        const { digest, summary } = await readBackup({ filename, passphrase, actor });
        preview = { filename, digest, ticket: randomUUID(), expires: Date.now() + 5 * 60 * 1000 };
        return { ticket: preview.ticket, summary };
      }
      if (!preview || preview.ticket !== ticket || preview.expires < Date.now()) throw new CrewLinkError('profile/changed');
      const { filename, digest } = preview;
      const { rows } = await readBackup({ filename, passphrase, actor, expectedDigest: digest });
      const result = spaces.create(name, path => restoreSnapshot(path, rows, actor));
      preview = undefined;
      return result;
    }),
  };
}
