import { backup, DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TeamStore } from './store.mjs';
import { check } from './validation.mjs';
import { verify } from './database.mjs';

export function inspectFile(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const info = verify(db);
    check(db.prepare('SELECT 1 FROM users WHERE admin=1 AND active=1').get(), 'uninitialized');
    for (const table of ['users', 'projects', 'grants', 'links', 'attachments', 'messages', 'deliveries']) {
      info[table] = db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
    }
    return info;
  } finally { db.close(); }
}

// The backup API includes committed WAL pages and never copies a changing database file directly.
export async function snapshot(source, destination, replace = false) {
  source = resolve(source); destination = resolve(destination);
  check(source !== destination && (replace || !existsSync(destination)), 'conflict');
  const info = inspectFile(source);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const temp = destination + '.' + randomUUID();
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, temp);
    chmodSync(temp, 0o600);
    const verified = inspectFile(temp);
    check(verified.siteId === info.siteId, 'damaged');
    if (replace && existsSync(destination)) {
      const old = new DatabaseSync(destination);
      try {
        check(old.prepare('SELECT siteId FROM site').get().siteId === info.siteId, 'conflict');
        check(old.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy === 0, 'busy');
      } finally { old.close(); }
    }
    check(!existsSync(destination + '-wal') && !existsSync(destination + '-shm'), 'busy');
    renameSync(temp, destination);
    return verified;
  } finally {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(temp + suffix, { force: true });
  }
}

async function admin() {
  const [command, arg, flag] = process.argv.slice(2);
  const directory = process.env.CREWLINK_DATA_DIR;
  check(directory);
  const file = join(directory, 'team.sqlite');
  if (command === 'init') {
    const store = new TeamStore(directory);
    try {
      if (store.db.prepare('SELECT 1 FROM users LIMIT 1').get()) return '已有管理员，保留原配置。';
      let input = '';
      for await (const chunk of process.stdin) { input += chunk; check(input.length <= 1024); }
      await store.init(arg, input.replace(/\r?\n$/, ''));
      return '管理员已创建。';
    } finally { store.close(); }
  }
  if (command === 'verify') return inspectFile(arg || file);
  if (command === 'backup') return snapshot(file, arg);
  if (command === 'restore') {
    check(flag === '--confirm', 'confirm');
    return snapshot(arg, file, true);
  }
  check(false);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  admin().then(result => console.log(result)).catch(error => {
    console.error('管理操作失败，请检查版本、存储目录、备份和参数。', error.reason || error.code || '');
    process.exitCode = 1;
  });
}
