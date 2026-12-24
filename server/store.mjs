import { randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { openDatabase, transaction } from './database.mjs';
import { Publications } from './publications.mjs';
import { check, cursor, expiry, hash, key, page, secret, text } from './validation.mjs';

const derive = promisify(scrypt);
const rights = ['view', 'collaborate', 'download'];
const account = user => ({ id: user.id, name: user.name, admin: Boolean(user.admin) });
function password(value) {
  check(typeof value === 'string' && value.trim().length >= 10 && value.length <= 128);
  return value;
}

export class TeamStore {
  constructor(directory) {
    this.db = openDatabase(directory);
    this.siteId = this.db.prepare('SELECT siteId FROM site').get().siteId;
    this.publications = new Publications(this.db, this.siteId);
    this.db.exec(`CREATE TABLE IF NOT EXISTS attachment_parts (
      attachment TEXT REFERENCES attachments(id), part INTEGER, data BLOB, PRIMARY KEY(attachment,part));
      CREATE TEMP TABLE IF NOT EXISTS staged_files (
      project TEXT, user TEXT, upload TEXT, part INTEGER, data BLOB, expires INTEGER,
      PRIMARY KEY(project,user,upload,part))`);
  }
  close() { this.db.close(); }

  async init(name, pass) {
    if (this.db.prepare('SELECT 1 FROM users LIMIT 1').get()) return false;
    const salt = secret(), digest = await derive(password(pass), salt, 64);
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM users LIMIT 1').get()) return false;
      this.db.prepare('INSERT INTO users(id,name,salt,password,admin) VALUES(?,?,?,?,1)').run(randomUUID(), text(name), salt, digest);
      return true;
    });
  }

  async login(b) {
    const label = text(b.device, 80), name = text(b.name), deviceId = randomUUID(), token = secret();
    const login = this.db.prepare('SELECT * FROM users WHERE name=? AND active=1');
    const existing = login.get(name), salt = existing?.salt || secret();
    const digest = await derive(password(b.password), salt, 64);
    return transaction(this.db, () => {
      const now = Date.now();
      if (b.invite) {
        check(this.db.prepare('DELETE FROM invites WHERE digest=? AND expiresAt>?').run(hash(text(b.invite, 64)), now).changes, 'denied');
        check(!this.db.prepare('SELECT id FROM users WHERE name=?').get(name), 'conflict');
        this.db.prepare('INSERT INTO users(id,name,salt,password,admin) VALUES(?,?,?,?,0)').run(randomUUID(), name, salt, digest);
      } else check(existing && timingSafeEqual(existing.password, digest), 'denied');
      const user = login.get(name);
      check(user && (b.invite || user.id === existing.id), 'denied');
      this.db.prepare('DELETE FROM devices WHERE expiresAt<=?').run(now);
      this.db.prepare('INSERT INTO devices VALUES(?,?,?,?,?,?)').run(deviceId, user.id, label, hash(token), now, now + 30 * 86400000);
      return { token, deviceId, user: account(user), siteId: this.siteId };
    });
  }

  authenticate(token) {
    check(typeof token === 'string' && token.length === 43, 'session');
    const now = Date.now();
    const user = this.db.prepare(`SELECT u.id,u.name,u.admin,d.id AS deviceId,d.lastSeen FROM devices d
      JOIN users u ON u.id=d.userId WHERE d.digest=? AND d.expiresAt>? AND u.active=1`).get(hash(token), now);
    check(user, 'session');
    if (now - user.lastSeen >= 20000) this.db.prepare('UPDATE devices SET lastSeen=? WHERE id=?').run(now, user.deviceId);
    return user;
  }

  projects(userId, id = null) {
    return this.db.prepare(`SELECT p.*,g.rights FROM projects p JOIN users u ON p.ownerId=u.id
      LEFT JOIN grants g ON g.projectId=p.id AND g.userId=?
      WHERE u.active=1 AND (p.ownerId=? OR g.userId IS NOT NULL) AND (? IS NULL OR p.id=?) ORDER BY p.rowid DESC`)
      .all(userId, userId, id, id).map(p => ({ ...p, rights: p.ownerId === userId ? rights : JSON.parse(p.rights) }));
  }

  state(user) {
    const pending = this.db.prepare(`SELECT count(*) AS total FROM deliveries d JOIN links l ON l.id=d.linkId
      WHERE l.ownerId=? AND l.access IN ('base','event') AND d.processedAt IS NULL`).get(user.id).total;
    return { siteId: this.siteId, user: account(user), deviceId: user.deviceId, projects: this.projects(user.id),
      members: this.db.prepare('SELECT id,name FROM users WHERE active=1 ORDER BY name').all(),
      links: this.publications.list(user.id), pending };
  }

  manage(action, b, user) {
    const db = this.db, now = Date.now();
    if (action === 'removeDevice') {
      check(db.prepare('DELETE FROM devices WHERE id=? AND (userId=? OR ?=1)').run(key(b.id), user.id, user.admin).changes, 'denied');
      return { id: b.id };
    }
    if (action === 'removeMember' || action === 'leave') {
      const id = action === 'leave' ? user.id : key(b.id);
      check(action === 'leave' || user.admin, 'denied');
      return transaction(db, () => {
        check(db.prepare('UPDATE users SET active=0 WHERE id=? AND admin=0 AND active=1').run(id).changes, 'denied');
        db.prepare('DELETE FROM devices WHERE userId=?').run(id);
        db.prepare('DELETE FROM grants WHERE userId=? OR projectId IN (SELECT id FROM projects WHERE ownerId=?)').run(id, id);
        db.prepare('UPDATE links SET revoked=1 WHERE ownerId=? OR userId=?').run(id, id);
        return { id };
      });
    }
    check(user.admin, 'denied');
    if (action === 'invite') {
      const id = randomUUID(), invite = secret(), expiresAt = expiry(b.expiresAt);
      db.prepare('INSERT INTO invites VALUES(?,?,?)').run(id, hash(invite), expiresAt);
      return { id, invite, expiresAt };
    }
    if (action === 'revokeInvite') {
      check(db.prepare('DELETE FROM invites WHERE id=?').run(key(b.id)).changes, 'denied');
      return { id: b.id };
    }
    check(action === 'admin');
    return {
      devices: db.prepare(`SELECT d.id,d.userId,u.name,d.label,d.lastSeen,d.expiresAt FROM devices d JOIN users u
        ON u.id=d.userId WHERE d.expiresAt>? ORDER BY d.lastSeen DESC`).all(now),
      invites: db.prepare('SELECT id,expiresAt FROM invites WHERE expiresAt>? ORDER BY expiresAt').all(now),
      published: db.prepare('SELECT count(*) AS n FROM links WHERE revoked=0 AND expiresAt>?').get(now).n,
      pending: db.prepare(`SELECT count(*) AS n FROM deliveries d JOIN links l ON l.id=d.linkId
        WHERE d.processedAt IS NULL AND l.access IN ('base','event')`).get().n,
      bytes: db.prepare('SELECT page_size * page_count AS n FROM pragma_page_size(), pragma_page_count()').get().n,
    };
  }

  dispatch(action, b, token, origin) {
    if (action === 'login') return this.login(b);
    if (['open', 'submit', 'receipt'].includes(action)) return this.publications.guest(action, b, () => this.authenticate(token));
    const user = this.authenticate(token), db = this.db, userId = user.id;
    if (action === 'logout') return this.manage('removeDevice', { id: user.deviceId }, user);
    if (action === 'state') return this.state(user);
    if (['admin','invite','revokeInvite','removeDevice','removeMember','leave'].includes(action)) return this.manage(action, b, user);
    if (['inbox','ack','revoke','comments','refresh'].includes(action)) return this.publications[action](b, userId);
    if (action === 'createProject') {
      const project = { id: randomUUID(), name: text(b.name, 100), ownerId: userId };
      db.prepare('INSERT INTO projects VALUES(?,?,?)').run(project.id, project.name, userId);
      return project;
    }
    const project = this.projects(userId, key(b.projectId))[0];
    check(project && project.rights.includes('view'), 'denied');
    const projectId = project.id;
    if (action === 'messages') {
      if (b.before !== undefined) {
        check(b.after === undefined);
        const rows = db.prepare(`SELECT m.*,u.name AS author FROM messages m JOIN users u ON u.id=m.userId
          WHERE m.projectId=? AND m.seq<? ORDER BY m.seq DESC LIMIT 101`);
        const result = page('messages', rows.iterate(projectId, cursor(b.before)));
        result.messages.reverse();
        return { ...result, newestFirst: true };
      }
      const rows = db.prepare(`SELECT m.*,u.name AS author FROM messages m JOIN users u ON u.id=m.userId
        WHERE m.projectId=? AND m.seq>? ORDER BY m.seq LIMIT 101`);
      return page('messages', rows.iterate(projectId, cursor(b.after)));
    }
    if (action === 'send') {
      check(project.rights.includes('collaborate'), 'denied');
      const message = text(b.text, 4000000), deliveryId = key(b.deliveryId);
      db.prepare(`INSERT INTO messages(projectId,userId,deliveryId,text,createdAt) VALUES(?,?,?,?,?)
        ON CONFLICT(projectId,userId,deliveryId) DO NOTHING`).run(projectId, userId, deliveryId, message, Date.now());
      const row = db.prepare('SELECT * FROM messages WHERE projectId=? AND userId=? AND deliveryId=?').get(projectId, userId, deliveryId);
      check(row.text === message, 'conflict');
      return { ...row, author: user.name };
    }
    if (action === 'upload') {
      check(project.rights.includes('collaborate'), 'denied');
      const name = text(b.name, 160), id = randomUUID();
      check(!/[\\/\r\n]/.test(name) && typeof b.data === 'string' && b.data.length <= 5592408);
      const data = Buffer.from(b.data, 'base64');
      check(data.length > 0 && data.length <= 4194304 && data.toString('base64') === b.data);
      if (b.upload!==undefined) {
        const args=[projectId,userId,key(b.upload)], part=cursor(b.part);
        check(typeof b.final==='boolean');
        db.prepare('DELETE FROM staged_files WHERE expires<=?').run(Date.now());
        db.prepare('INSERT OR REPLACE INTO staged_files VALUES(?,?,?,?,?,?)').run(...args,part,data,Date.now()+3600000);
        if (!b.final) return {part};
        transaction(db,()=>{
          const stats=db.prepare(`SELECT count(*) n,max(part) last,sum(length(data)) size FROM staged_files
            WHERE project=? AND user=? AND upload=?`).get(...args);
          check(stats.last===part && stats.n===part+1 && stats.size===b.size,'conflict');
          db.prepare("INSERT INTO attachments VALUES(?,?,?,?,x'',?)").run(id,projectId,userId,name,Date.now());
          db.prepare(`INSERT INTO attachment_parts SELECT ?,part,data FROM staged_files
            WHERE project=? AND user=? AND upload=?`).run(id,...args);
          db.prepare('DELETE FROM staged_files WHERE project=? AND user=? AND upload=?').run(...args);
        });
      } else db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?)').run(id, projectId, userId, name, data, Date.now());
      return { id, name };
    }
    if (action === 'files') {
      const rows = db.prepare(`SELECT rowid AS seq,id,name,createdAt,
        CASE WHEN length(data)>0 THEN length(data) ELSE
        (SELECT sum(length(data)) FROM attachment_parts WHERE attachment=attachments.id) END AS size FROM attachments
        WHERE projectId=? AND rowid<? ORDER BY rowid DESC LIMIT 101`);
      return page('files', rows.iterate(projectId, cursor(b.before ?? Number.MAX_SAFE_INTEGER)));
    }
    if (action === 'download') {
      check(project.rights.includes('download'), 'denied');
      const row = db.prepare('SELECT name,data FROM attachments WHERE id=? AND projectId=?').get(key(b.id), projectId);
      check(row, 'denied');
      const part=cursor(b.part);
      if (row.data.length) {
        check(!part);
        return { name: row.name, data: Buffer.from(row.data).toString('base64') };
      }
      // Older clients cannot concatenate chunks. Refuse instead of providing a partial file.
      check(b.part!==undefined,'version');
      const piece=db.prepare('SELECT data FROM attachment_parts WHERE attachment=? AND part=?').get(b.id,part);
      check(piece,'conflict');
      const more=!!db.prepare('SELECT 1 FROM attachment_parts WHERE attachment=? AND part=?').get(b.id,part+1);
      return {name:row.name,data:Buffer.from(piece.data).toString('base64'),more};
    }
    check(project.ownerId === userId, 'denied');
    if (action === 'stageView') return this.publications.stage(b, userId);
    if (action === 'publish') return this.publications.publish(b, userId, origin);
    if (action === 'grants') {
      const rows = db.prepare('SELECT userId,rights FROM grants WHERE projectId=?').all(projectId);
      return { grants: rows.map(r => ({ ...r, rights: JSON.parse(r.rights) })) };
    }
    check(action === 'grant');
    const peer = key(b.userId);
    check(peer !== userId && db.prepare('SELECT id FROM users WHERE id=? AND active=1').get(peer), 'denied');
    check(Array.isArray(b.rights) && b.rights.every(right => rights.includes(right)));
    const list = b.rights.length ? [...new Set(['view', ...b.rights])] : [];
    if (list.length) db.prepare('INSERT OR REPLACE INTO grants VALUES(?,?,?)').run(projectId, peer, JSON.stringify(list));
    else transaction(db, () => {
      db.prepare('DELETE FROM grants WHERE projectId=? AND userId=?').run(projectId, peer);
      db.prepare('UPDATE links SET revoked=1 WHERE projectId=? AND userId=?').run(projectId, peer);
    });
    return { projectId, userId: peer, rights: list };
  }
}
