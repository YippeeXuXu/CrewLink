import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { check } from './validation.mjs';

export const schemaVersion = 1;

export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function verify(db) {
  check(db.prepare('PRAGMA user_version').get().user_version === schemaVersion, 'version');
  check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' && !db.prepare('PRAGMA foreign_key_check').get(), 'damaged');
  const site = db.prepare('SELECT siteId FROM site').get();
  check(site?.siteId, 'damaged');
  return { ...site, schemaVersion };
}

export function openDatabase(directory) {
  check(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'team.sqlite'));
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    check(version === 0 || version === schemaVersion, 'version');
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    if (!version) transaction(db, () => {
      db.exec(`
        CREATE TABLE site(siteId TEXT PRIMARY KEY);
        CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, salt TEXT NOT NULL,
          password BLOB NOT NULL, admin INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE devices(id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users, label TEXT NOT NULL,
          digest TEXT UNIQUE NOT NULL, lastSeen INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
        CREATE TABLE invites(id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, expiresAt INTEGER NOT NULL);
        CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, ownerId TEXT NOT NULL REFERENCES users);
        CREATE TABLE grants(projectId TEXT NOT NULL REFERENCES projects, userId TEXT NOT NULL REFERENCES users,
          rights TEXT NOT NULL, PRIMARY KEY(projectId,userId));
        CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL REFERENCES projects,
          userId TEXT NOT NULL REFERENCES users, deliveryId TEXT NOT NULL, text TEXT NOT NULL, createdAt INTEGER NOT NULL,
          UNIQUE(projectId,userId,deliveryId));
        CREATE INDEX timeline ON messages(projectId,seq);
        CREATE TABLE attachments(id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects,
          userId TEXT NOT NULL REFERENCES users, name TEXT NOT NULL, data BLOB NOT NULL, createdAt INTEGER NOT NULL);
        CREATE TABLE links(id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, projectId TEXT NOT NULL REFERENCES projects,
          ownerId TEXT NOT NULL REFERENCES users, appId TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL,
          access TEXT NOT NULL, reporter TEXT NOT NULL, expiresAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
          data TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, userId TEXT REFERENCES users);
        CREATE TABLE deliveries(seq INTEGER PRIMARY KEY AUTOINCREMENT, linkId TEXT NOT NULL REFERENCES links,
          deliveryId TEXT NOT NULL, payload TEXT NOT NULL, createdAt INTEGER NOT NULL, processedAt INTEGER,
          UNIQUE(linkId,deliveryId));
        CREATE INDEX unprocessed ON deliveries(seq) WHERE processedAt IS NULL;
        PRAGMA user_version = 1;
      `);
      db.prepare('INSERT INTO site VALUES(?)').run(randomUUID());
    });
    verify(db);
    return db;
  } catch (error) { db.close(); throw error; }
}
