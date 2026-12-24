import { transaction } from './database.mjs';
import { randomUUID } from 'node:crypto';
import { check, cursor, expiry, hash, key, page, plain, secret, text } from './validation.mjs';

function snapshot({ headers, rows, formula = '' }, previous) {
  check(Array.isArray(headers) && headers.length && headers.length <= 100);
  headers = headers.map(h => text(h, 100));
  if (previous) check(JSON.stringify(headers) === JSON.stringify(previous.headers), 'conflict');
  check(Array.isArray(rows));
  for (const row of rows) {
    check(Array.isArray(row) && row.length === headers.length);
    for (const cell of row) check(cell === null || Number.isFinite(cell) || (typeof cell === 'string' && cell.length <= 4000));
  }
  return { headers, rows, formula: text(formula, 1000, true) };
}

function definition(b) {
  const data = {
    title: text(b.title, 200), access: b.access, reporter: text(b.reporter),
    description: text(b.description ?? '', b.access === 'comment' ? 100000 : 1000, true),
  };
  if (b.access === 'view') return { ...data, ...snapshot(b) };
  if (b.access === 'comment') {
    check(data.description);
    return data;
  }
  check(['base', 'event'].includes(b.access) && Array.isArray(b.fields) && b.fields.length > 0 && b.fields.length <= 100);
  const seen = new Set();
  data.code = text(b.code ?? '', 4000, true);
  data.fields = b.fields.map(f => {
    check(plain(f) && typeof f.key === 'string' && !seen.has(f.key) &&
      (b.access === 'base' ? /^(code|title|group|plan|actual|stage|x[a-z0-9]{1,32})$/ : /^(code|receipt|actual)$/).test(f.key));
    seen.add(f.key);
    return { key: f.key, label: text(f.label, 100), number: ['plan', 'actual'].includes(f.key),
      required: ['code', 'receipt'].includes(f.key) || f.required === true };
  });
  check(seen.has('code') && (b.access !== 'event' || seen.has('receipt')));
  return data;
}

function submission(data, values) {
  check(plain(values));
  if (data.access === 'comment') {
    check(Object.keys(values).every(k => ['text', 'anchor'].includes(k)));
    const anchor = text(values.anchor ?? '', 200, true);
    check(data.description.includes(anchor));
    return { text: text(values.text, 2000), anchor };
  }
  check(Object.keys(values).every(k => data.fields.some(f => f.key === k)));
  const result = {};
  for (const f of data.fields) {
    const value = text(values[f.key] ?? '', 4000, !f.required);
    if (f.number && value) check(/^\d{1,15}$/.test(value));
    result[f.key] = value;
  }
  check(!data.code || data.code === result.code, 'denied');
  return result;
}

export class Publications {
  constructor(db, siteId) {
    this.db = db;
    this.siteId = siteId;
    db.exec(`CREATE TABLE IF NOT EXISTS view_pages (
      link TEXT REFERENCES links(id), part INTEGER, body TEXT, PRIMARY KEY(link,part));
      CREATE TEMP TABLE IF NOT EXISTS staged_views (
      owner TEXT, project TEXT, upload TEXT, part INTEGER, headers TEXT, body TEXT, count INTEGER, expires INTEGER,
      PRIMARY KEY(owner,project,upload,part))`);
  }

  stage(b, owner) {
    const { headers, rows } = snapshot(b);
    check(rows.length);
    this.db.prepare('DELETE FROM staged_views WHERE expires<=?').run(Date.now());
    this.db.prepare('INSERT OR REPLACE INTO staged_views VALUES(?,?,?,?,?,?,?,?)').run(
      owner, b.projectId, key(b.upload), cursor(b.part), JSON.stringify(headers),
      JSON.stringify(rows), rows.length, Date.now() + 3600000);
    return { count:rows.length };
  }

  // A failed upload never changes an existing link. Only fully staged pages
  // with matching headers, project, owner and contiguous indices are swapped.
  commitPages(b, owner, project, link, data) {
    this.db.prepare('DELETE FROM view_pages WHERE link=?').run(link);
    if (!b.upload) return;
    check(data.access === 'view' && !data.rows.length);
    const args = [owner, project, key(b.upload)];
    const stats = this.db.prepare(`SELECT count(*) n,max(part) last,sum(count) total FROM staged_views
      WHERE owner=? AND project=? AND upload=? AND headers=? AND expires>?`).get(...args, JSON.stringify(data.headers), Date.now());
    check(stats.n && stats.n === stats.last + 1 && stats.n === b.pages && stats.total === b.total, 'conflict');
    this.db.prepare(`INSERT INTO view_pages SELECT ?,part,body FROM staged_views
      WHERE owner=? AND project=? AND upload=? AND part<?`).run(link, ...args, stats.n);
    this.db.prepare('DELETE FROM staged_views WHERE owner=? AND project=? AND upload=?').run(...args);
    Object.assign(data, { pages:stats.n, total:stats.total, revision:randomUUID() });
    this.db.prepare('UPDATE links SET data=? WHERE id=?').run(JSON.stringify(data), link);
  }

  list(ownerId) {
    return this.db.prepare(`SELECT id,projectId,appId,version,title,access,reporter,expiresAt,updatedAt,userId
      FROM links WHERE ownerId=? AND revoked=0 AND expiresAt>? ORDER BY updatedAt DESC`).all(ownerId, Date.now());
  }

  publish(b, ownerId, origin) {
    const data = definition(b), id = randomUUID(), token = secret(), now = Date.now();
    check(Number.isSafeInteger(b.version) && b.version > 0 && b.version <= 100000000);
    if (b.userId) check(this.db.prepare('SELECT 1 FROM users WHERE id=? AND active=1').get(key(b.userId)), 'denied');
    transaction(this.db, () => {
      this.db.prepare(`INSERT INTO links(id,digest,projectId,ownerId,appId,version,title,access,reporter,expiresAt,updatedAt,data,userId)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, hash(token), b.projectId, ownerId, key(b.appId), b.version, data.title,
        data.access, data.reporter, expiry(b.expiresAt), now, JSON.stringify(data), b.userId || null);
      if (b.upload) this.commitPages(b, ownerId, b.projectId, id, data);
    });
    return { id, url: origin + '/#' + token };
  }

  revoke(b, ownerId) {
    check(this.db.prepare('UPDATE links SET revoked=1 WHERE id=? AND ownerId=?').run(key(b.id), ownerId).changes, 'denied');
    return { id: b.id };
  }

  refresh(b, ownerId) {
    const link = this.db.prepare("SELECT * FROM links WHERE id=? AND ownerId=? AND access='view' AND revoked=0 AND expiresAt>?")
      .get(key(b.id), ownerId, Date.now());
    check(link, 'denied');
    const data = JSON.parse(link.data), updatedAt = Date.now();
    const next = { ...data, ...snapshot(b, data) };
    delete next.pages;
    delete next.total;
    delete next.revision;
    transaction(this.db, () => {
      this.db.prepare('UPDATE links SET data=?,updatedAt=? WHERE id=?').run(JSON.stringify(next), updatedAt, link.id);
      this.commitPages(b, ownerId, link.projectId, link.id, next);
    });
    return { updatedAt };
  }

  guest(action, b, authenticate) {
    const link = this.db.prepare(`SELECT l.* FROM links l JOIN users u ON u.id=l.ownerId
      WHERE digest=? AND revoked=0 AND expiresAt>? AND u.active=1`).get(hash(text(b.token, 64)), Date.now());
    check(link, 'denied');
    if (link.userId) check(authenticate().id === link.userId, 'denied');
    const data = JSON.parse(link.data);
    if (action === 'open' && (data.pages || b.revision)) {
      const part = cursor(b.part);
      check(part < data.pages && (!part || b.revision === data.revision), 'conflict');
      data.rows = JSON.parse(this.db.prepare('SELECT body FROM view_pages WHERE link=? AND part=?').get(link.id,part).body);
    }
    if (action === 'open') return { ...data, updatedAt: link.updatedAt, expiresAt: link.expiresAt };
    check(link.access !== 'view', 'denied');
    const deliveryId = key(b.deliveryId);
    const previous = this.db.prepare('SELECT * FROM deliveries WHERE linkId=? AND deliveryId=?').get(link.id, deliveryId);
    let row = previous;
    if (action === 'submit') {
      const payload = JSON.stringify(submission(data, b.values));
      if (previous) check(previous.payload === payload, 'conflict');
      else {
        row = this.db.prepare(`INSERT INTO deliveries(linkId,deliveryId,payload,createdAt)
          VALUES(?,?,?,?) RETURNING createdAt,processedAt`).get(link.id, deliveryId, payload, Date.now());
      }
    }
    check(row, 'denied');
    return { deliveryId, status: row.processedAt ? 'processed' : 'received', createdAt: row.createdAt, processedAt: row.processedAt };
  }

  // Revocation stops new submissions immediately but never discards an existing receipt.
  inbox(b, ownerId) {
    const rows = this.db.prepare(`SELECT d.*,l.projectId,l.appId,l.version,l.access,l.reporter,json_extract(l.data,'$.code') AS code
      FROM deliveries d JOIN links l ON l.id=d.linkId
      WHERE l.ownerId=? AND d.processedAt IS NULL AND l.access IN ('base','event') AND d.seq>? ORDER BY d.seq LIMIT 101`);
    return page('items', rows.iterate(ownerId, cursor(b.after)), r => ({
      seq: r.seq, projectId: r.projectId, linkId: r.linkId, createdAt: r.createdAt,
      input: { id: r.appId, version: r.version, kind: r.access, values: JSON.parse(r.payload), deliveryId: r.deliveryId },
      grant: { sourceId: this.siteId + ':' + r.linkId, reporter: r.reporter, code: r.code || '' },
    }));
  }

  comments(b, ownerId) {
    const link = this.db.prepare("SELECT reporter FROM links WHERE id=? AND ownerId=? AND access='comment'").get(key(b.id), ownerId);
    check(link, 'denied');
    const rows = this.db.prepare('SELECT seq,payload,createdAt FROM deliveries WHERE linkId=? AND seq>? ORDER BY seq LIMIT 101');
    return page('comments', rows.iterate(b.id, cursor(b.after)), ({ seq, payload, createdAt }) =>
      ({ seq, ...JSON.parse(payload), reporter: link.reporter, createdAt }));
  }

  ack(b, ownerId) {
    const row = this.db.prepare(`UPDATE deliveries SET processedAt=coalesce(processedAt,?)
      WHERE seq=? AND linkId IN (SELECT id FROM links WHERE ownerId=? AND access IN ('base','event')) RETURNING processedAt`)
      .get(Date.now(), cursor(b.seq), ownerId);
    check(row, 'denied');
    return { seq: b.seq, ...row };
  }
}
