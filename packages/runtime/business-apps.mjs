import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { CrewLinkError, openDatabase, transaction, requireOwner, principalOf } from './shared.mjs';
import { businessBoard, businessEntryFields, businessTemplate, formulaText, importedProgress, TASK_STATUSES, taskSiteValues, taskLayout } from '../shared/business-board.js';
import { openBusinessLink } from './business-lan.mjs';
import { BUSINESS_REQUESTS, BUSINESS_TOOLS, matchesBusinessSchema, validateConfig } from './business-schema.mjs';
import { readBusinessTable, mappedRows } from './business-import.mjs';

const fail = code => { throw new CrewLinkError('business/' + code); };
function normalize(input, fields, tasks, source) {
  if (fields.some(({ key, required }) => required && !input[key]?.trim())) fail('required');
  if (tasks) {
    const status = input.status?.trim() || '进行中';
    if (!TASK_STATUSES.includes(status)) fail('status');
    const date = input.dueDate?.trim();
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date)) fail('date');
    input = { ...input, status };
    if (fields.some(field => field.key === 'progress')) {
      let progress = input.progress?.trim() ?? '';
      if (source.columns) progress = importedProgress(progress, source.progressUnit);
      if (progress === null || (progress && (!/^\d{1,3}$/.test(progress) || Number(progress) > 100))) fail('progress');
      input.progress = progress || (status === '已完成' ? '100' : '');
    }
  }
  if (Object.keys(input).some(key => !fields.some(x => x.key === key))) fail('field');
  const values = {};
  for (const { key, number } of fields) {
    const value = input[key]?.trim() ?? '';
    if (value.length > 4000 || /[\u0000-\u0008\u000b-\u001f]/.test(value)) fail('field');
    if (number) {
      if (value && !/^\d{1,15}$/.test(value)) fail('number');
      values[key] = value ? Number(value) : null;
    } else if (value) values[key] = value;
  }
  return values;
}
const valueKey = values => JSON.stringify(Object.keys(values).sort().map(key => [key, values[key]]));
function versionRow(row) {
  return { ...row, config: taskLayout(JSON.parse(row.config)) };
}
function entryRow({ payload, origin, ...row }) {
  return { ...row, values: JSON.parse(payload), source: JSON.parse(origin) };
}

export class BusinessApps {
  #db; #store; #worker; #staged = new Map(); #grants = new Map(); #loopbackOnly; #closed = false;
  definitions = BUSINESS_TOOLS;
  constructor({ dataDir, workspaceStore, docWorkerHost, loopbackOnly = false }) {
    this.#loopbackOnly = loopbackOnly;
    this.#store = workspaceStore;
    this.#worker = docWorkerHost;
    this.#db = openDatabase(join(dataDir, 'business.sqlite'));
    this.#db.exec('CREATE TABLE IF NOT EXISTS apps(id TEXT PRIMARY KEY, projectId TEXT, version INTEGER NOT NULL, updatedAt INTEGER NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS layouts(id TEXT, version INTEGER, config TEXT NOT NULL, createdAt INTEGER NOT NULL, restoredFrom INTEGER, PRIMARY KEY(id,version));' +
      'CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY, target TEXT, projectId TEXT, version INTEGER, config TEXT NOT NULL, createdAt INTEGER, employee TEXT);' +
      'CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY, appId TEXT, kind TEXT, key TEXT, payload TEXT NOT NULL, origin TEXT NOT NULL, version INTEGER, status TEXT, createdAt INTEGER, resolvedAt INTEGER);' +
      'CREATE UNIQUE INDEX IF NOT EXISTS active_entry ON entries(appId,kind,key) WHERE status = \'active\';' +
      'CREATE INDEX IF NOT EXISTS entry_lookup ON entries(appId,kind,key,status);' +
      "CREATE INDEX IF NOT EXISTS entry_page ON entries(appId,kind,status,key);" +
      "CREATE INDEX IF NOT EXISTS entry_code ON entries(appId,json_extract(payload,'$.code'));" +
      'CREATE TABLE IF NOT EXISTS deliveries(sourceId TEXT, deliveryId TEXT, digest TEXT, receipt TEXT, PRIMARY KEY(sourceId,deliveryId));');
  }
  close() {
    this.#closed = true;
    for (const grant of this.#grants.values()) grant.stop();
    for (const token of this.#staged.keys()) this.#discard(token);
    this.#db.close();
  }
  #discard(token) {
    const item = this.#staged.get(token);
    if (!item) return;
    this.#staged.delete(token);
    clearTimeout(item.timer);
    item.table.close();
  }
  #check(method, input, actor) {
    requireOwner(actor);
    if (!matchesBusinessSchema(input, BUSINESS_REQUESTS[method])) fail('invalid-input');
  }
  #allowed(projectId, actor) {
    if (!projectId) return true;
    const project = this.#store.getProject(projectId);
    return project?.status === 'active' && !project.joinedLinkId && project.ownerPrincipalId === principalOf(actor);
  }
  #app(id, actor, version) {
    const row = this.#db.prepare('SELECT a.*,l.config FROM apps a JOIN layouts l USING(id,version) WHERE a.id=?').get(id);
    if (!row || !this.#allowed(row.projectId, actor)) fail('unavailable');
    if (version != null && version !== row.version) fail('changed');
    return versionRow(row);
  }
  #draft(id, actor, updatedAt) {
    const draft = this.#db.prepare('SELECT * FROM drafts WHERE id=?').get(id);
    if (!draft || !this.#allowed(draft.projectId, actor)) fail('unavailable');
    if (updatedAt != null && draft.createdAt !== updatedAt) fail('changed');
    return versionRow(draft);
  }
  list(input, actor) {
    this.#check('list', input, actor);
    const rows = this.#db.prepare('SELECT a.*,json_extract(l.config,\'$.name\') AS name FROM apps a JOIN layouts l USING(id,version)').all();
    if (input.includeDrafts) rows.push(...this.#db.prepare('SELECT id,projectId,version,createdAt AS updatedAt,employee,json_extract(config,\'$.name\') AS name FROM drafts').all().map(x => ({ ...x, draft: true })));
    return rows.filter(row => (!input.projectId || input.projectId === row.projectId) && this.#allowed(row.projectId, actor)).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  read(input, actor) {
    this.#check('read', input, actor);
    const draft = this.#db.prepare('SELECT id FROM drafts WHERE id=?').get(input.id) ? this.#draft(input.id, actor) : null;
    if (draft && !draft.target) return { draft, version: 0, projectId: draft.projectId, entries: [], versions: [] };
    const app = this.#app(draft?.target ?? input.id, actor);
    const versions = this.#db.prepare('SELECT version,createdAt,config,restoredFrom FROM layouts WHERE id=? ORDER BY version DESC').all(app.id).map(versionRow);
    // Page by business key. A base row, its receipts, previous versions and
    // outstanding proposals must stay together when calculating board values.
    const size = 2_000;
    const bases = "FROM entries INDEXED BY entry_page WHERE appId=? AND kind='base' AND status='active'";
    const total = this.#db.prepare('SELECT count(*) AS n ' + bases).get(app.id).n;
    const index = Math.min(input.batch ?? 0, Math.max(0, Math.ceil(total / size) - 1));
    const batch = total > size ? {index, size, total} : null;
    const rows = batch ? this.#db.prepare(
      "SELECT * FROM entries INDEXED BY entry_code WHERE appId=? AND json_extract(payload,'$.code') IN (SELECT key " +
      bases + " ORDER BY key LIMIT ? OFFSET ?) ORDER BY rowid DESC"
    ).all(app.id, app.id, size, size * index) :
      this.#db.prepare('SELECT * FROM entries WHERE appId=? ORDER BY rowid DESC').all(app.id);
    const entries = rows.map(entryRow);
    const grants = [...this.#grants.values()].filter(g => g.id === app.id).map(({ stop, ...info }) => info);
    return { ...app, draft, versions, entries, grants, ...(batch && {batch}) };
  }
  #publish(input, actor, restoredFrom = null) {
    const { id, version, draftId, config } = input;
    validateConfig(config);
    const current = id ? this.#app(id, actor, version) : null;
    if (!current && version !== 0) fail('changed');
    if (current && current.config.mode !== config.mode) fail('mode');
    const projectId = input.projectId ?? current?.projectId ?? null;
    if (!this.#allowed(projectId, actor) || (current && current.projectId !== projectId)) fail('unavailable');
    if (draftId) {
      const draft = this.#draft(draftId, actor, input.draftUpdatedAt);
      if (draft.target !== (id ?? null) || draft.version !== version || draft.projectId !== projectId) fail('changed');
      this.#db.prepare('DELETE FROM drafts WHERE id=?').run(draftId);
    }
    const key = id ?? randomUUID(), now = Date.now();
    this.#db.prepare('INSERT INTO layouts VALUES(?,?,?,?,?)').run(key, version + 1, JSON.stringify(config), now, restoredFrom);
    this.#db.prepare('INSERT INTO apps VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,updatedAt=excluded.updatedAt').run(key, projectId, version + 1, now);
    return { id: key, version: version + 1 };
  }
  publish(input, actor) {
    this.#check('publish', input, actor);
    const result = transaction(this.#db, () => this.#publish(input, actor));
    this.#stopApp(result.id);
    return result;
  }
  restore(input, actor) {
    this.#check('restore', input, actor);
    const result = transaction(this.#db, () => {
      this.#app(input.id, actor, input.version);
      const layout = this.#db.prepare('SELECT config FROM layouts WHERE id=? AND version=?').get(input.id, input.target);
      if (!layout) fail('unavailable');
      return this.#publish({ ...input, config: JSON.parse(layout.config) }, actor, input.target);
    });
    this.#stopApp(result.id);
    return result;
  }
  copy(input, actor) {
    this.#check('copy', input, actor);
    const { config } = this.#app(input.id, actor, input.version);
    return this.publish({ version: 0, config: { ...config, name: config.name.slice(0, 74) + '（副本）' } }, actor);
  }
  dismiss(input, actor) {
    this.#check('dismiss', input, actor);
    return transaction(this.#db, () => {
      this.#draft(input.id, actor, input.draftUpdatedAt);
      this.#db.prepare('DELETE FROM drafts WHERE id=?').run(input.id);
      return { dismissed: true };
    });
  }
  #active(appId, kind, key) {
    return this.#db.prepare('SELECT * FROM entries WHERE appId=? AND kind=? AND key=? AND status=\'active\'').get(appId, kind, key);
  }
  #insert(app, kind, records, submittedBy) {
    if (kind === 'event' && app.config.mode !== 'events') fail('mode');
    let received = false;
    const fields = businessEntryFields(app.config, kind);
    const result = { id: app.id, added: 0, duplicates: 0, conflicts: 0, updatedAt: Date.now() };
    const existingCount = this.#db.prepare('SELECT count(*) AS n FROM entries WHERE appId=?').get(app.id).n;
    const insert = this.#db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?,?,?,?,NULL)');
    const proposals = this.#db.prepare('SELECT payload FROM entries WHERE appId=? AND kind=? AND key=? AND status=\'pending\'');
    const active = this.#db.prepare("SELECT * FROM entries WHERE appId=? AND kind=? AND key=? AND status='active'");
    const seen = new Map();
    for (const { values: raw, source } of records) {
      received = true;
      const values = normalize(raw, fields, app.config.mode === 'tasks', source);
      // A receipt is unique within its order line. The same invoice may span several lines.
      const key = kind === 'base' ? values.code : JSON.stringify([values.code, values.receipt]);
      if (kind === 'event' && !this.#active(app.id, 'base', values.code)) fail('missing-base');
      const current = active.get(app.id, kind, key);
      if (current) {
        const old = JSON.parse(current.payload);
        // Keep hidden fields when an owner accepts an update in a narrower layout.
        for (const k of Object.keys(old)) if ((k.startsWith('x') || k === 'progress' || k === 'category') && !fields.some(f => f.key === k)) values[k] = old[k];
        // Older forms and spreadsheets omit category. An explicitly blank field still clears it.
        if (app.config.mode === 'tasks' && old.category && !Object.hasOwn(raw, 'category')) values.category = old.category;
        // A batch can contain many revisions for one identifier. Query previous proposals once per key.
        if (!seen.has(key)) seen.set(key, new Set([valueKey(old), ...proposals.all(app.id, kind, key).map(x => valueKey(JSON.parse(x.payload)))]));
        const signature = valueKey(values);
        if (seen.get(key).has(signature)) { result.duplicates++; continue; }
        seen.get(key).add(signature);
        result.conflicts++;
      } else result.added++;
      if (existingCount + result.added + result.conflicts > 1_000_000) fail('too-large');
      insert.run(randomUUID(), app.id, kind, key, JSON.stringify(values), JSON.stringify({ ...source, submittedBy }), app.version, current ? 'pending' : 'active', result.updatedAt);
    }
    if (!received) fail('invalid-table');
    if (result.added || result.conflicts) this.#db.prepare('UPDATE apps SET updatedAt=? WHERE id=?').run(result.updatedAt, app.id);
    return result;
  }
  submit(input, actor) {
    this.#check('submit', input, actor);
    return transaction(this.#db, () => this.#insert(this.#app(input.id, actor, input.version), input.kind,
      [{ values: input.values, source: { file: '手动填报' } }], this.#store.getUserProfile().displayName));
  }
  resolve(input, actor) {
    this.#check('resolve', input, actor);
    return transaction(this.#db, () => {
      this.#app(input.id, actor);
      const row = this.#db.prepare('SELECT kind,key FROM entries WHERE appId=? AND id=? AND status=\'pending\'').get(input.id, input.entryId);
      if (!row || this.#active(input.id, row.kind, row.key)?.id !== input.currentId) fail('changed');
      const now = Date.now(), accept = input.choice === 'accept';
      const update = this.#db.prepare('UPDATE entries SET status=?,resolvedAt=? WHERE id=?');
      if (accept) update.run('replaced', now, input.currentId);
      update.run(accept ? 'active' : 'rejected', now, input.entryId);
      this.#db.prepare('UPDATE apps SET updatedAt=? WHERE id=?').run(now, input.id);
      return { id: input.id };
    });
  }
  async pick(input, actor, pickFiles) {
    this.#check('pick', input, actor);
    this.#app(input.id, actor);
    const paths = await pickFiles();
    if (!paths?.length) return { cancelled: true };
    if (paths.length !== 1) fail('file-type');
    const table = await readBusinessTable(paths[0], this.#worker);
    try {
      const { config } = this.#app(input.id, actor);
      const token = randomUUID();
      const variants = config.mode === 'tasks' && config.showProgress !== false && /\.xlsx$/i.test(table.file)
        ? { fractionToken: randomUUID() } : {};
      while (this.#staged.size >= 4) this.#discard(this.#staged.keys().next().value);
      const timer = setTimeout(() => this.#discard(token), 900_000);
      timer.unref();
      this.#staged.set(token, { id:input.id, token, ...variants, table, timer, expires:Date.now() + 900_000 });
      return { token, ...variants, file:table.file, sheets:table.sheets.map(({ name, headers, count, preview, progressUnits, previewPercentColumns }) => ({
        name, headers, count, preview, ...(variants.fractionToken && { progressUnits, previewPercentColumns }),
      })) };
    } catch (error) { table.close(); throw error; }
  }
  import(input, actor) {
    this.#check('import', input, actor);
    const staged = this.#staged.get(input.token) ?? [...this.#staged.values()].find(item => item.fractionToken === input.token);
    if (!staged || staged.id !== input.id || staged.expires < Date.now()) fail('expired');
    const app = this.#app(input.id, actor, input.version);
    const records = mappedRows(staged.table, input, businessEntryFields(app.config, input.kind), staged.fractionToken === input.token);
    const result = transaction(this.#db, () => this.#insert(app, input.kind, records, this.#store.getUserProfile().displayName));
    this.#discard(staged.token);
    return result;
  }
  // Trusted collectors pass an already verified identity and scope. Never expose this method over IPC.
  receiveDelivery(input, grant, actor) {
    requireOwner(actor);
    const { sourceId, reporter, code = '' } = grant;
    const { deliveryId, ...request } = input;
    if (![sourceId, deliveryId].every(x => typeof x === 'string' && /^[A-Za-z0-9:._-]{1,256}$/.test(x))
      || typeof reporter !== 'string' || !reporter.trim() || reporter.length > 60 ||
      !matchesBusinessSchema(request, BUSINESS_REQUESTS.submit) || (code && request.values.code?.trim() !== code)) fail('invalid-input');
    const { id, version, kind, values } = request;
    const digest = createHash('sha256').update(JSON.stringify([id, version, kind, reporter, code, Object.keys(values).sort().map(key => [key, values[key]])])).digest('hex');
    return transaction(this.#db, () => {
      const app = this.#app(id, actor);
      const existing = this.#db.prepare('SELECT * FROM deliveries WHERE sourceId=? AND deliveryId=?').get(sourceId, deliveryId);
      if (existing) {
        if (existing.digest !== digest) fail('changed');
        return JSON.parse(existing.receipt);
      }
      if (app.version !== version) fail('changed');
      const submitted = app.config.mode === 'tasks' ? (grant.site ? taskSiteValues(values, app.config) : values) : { ...values, reporter };
      const record = { values: submitted, source: { file: grant.site?'团队站点填报':'局域网填报', deliveryId,
        sourceId, ...(grant.site && {site:grant.site,projectId:grant.projectId,linkId:grant.linkId,submittedAt:grant.submittedAt,originalVersion:grant.originalVersion}) } };
      const receipt = this.#insert(app, kind, [record], reporter);
      this.#db.prepare('INSERT INTO deliveries VALUES(?,?,?,?)').run(sourceId, deliveryId, digest, JSON.stringify(receipt));
      return receipt;
    });
  }
  #stopApp(id) {
    for (const grant of this.#grants.values()) if (grant.id === id) grant.stop();
  }
  stopProject(projectId) {
    for (const grant of this.#grants.values()) if (grant.projectId === projectId) grant.stop();
  }
  revoke(input, actor) {
    this.#check('revoke', input, actor);
    const grant = this.#grants.get(input.grantId);
    if (!grant || grant.id !== input.id) fail('unavailable');
    grant.stop();
    return { id: input.id };
  }
  async share(input, actor) {
    this.#check('share', input, actor);
    const { id, version, access } = input;
    const { config, projectId } = this.#app(id, actor, version);
    const code = input.code.trim(), reporter = input.reporter.trim();
    if (!reporter || (access === 'event' && config.mode !== 'events')) fail('invalid-input');
    if (this.#grants.size >= 20) fail('grant-limit');
    const grantId = randomUUID(), expires = Date.now() + 8 * 3600000;
    const validate = () => {
      if (this.#closed || Date.now() >= expires) fail('unavailable');
      this.#app(id, actor, version);
    };
    const describe = () => {
      validate();
      const name = config.name, description = reporter + ' · ' + (code || '全部编号') + ' · ' + (access === 'view' ? '仅查看' : '仅填报');
      const tasks = config.mode === 'tasks';
      if (access !== 'view') return {
        name, description: tasks ? description + ' · 状态可填' + TASK_STATUSES.join('、') +
          (config.showProgress === false ? '' : '，进度填 0–100') + '，日期按 YYYY-MM-DD 填写。' : description,
        code, fields: businessEntryFields(config, access).filter(x => x.key !== 'reporter'),
      };
      const entries = this.#db.prepare('SELECT * FROM entries WHERE appId=?').all(id).map(entryRow);
      const board = businessBoard(config, entries, Date.now());
      if (tasks) {
        const fields = businessEntryFields(config).filter(f => !f.key.startsWith('x'));
        return { name, description, formula: formulaText(config),
          headers: [...fields.map(f => f.label), '填报状态'],
          rows: board.rows.filter(row => !code || row.code === code).map(row => [
            ...fields.map(({ key }) => key === 'progress' ? row.progress + '%' : row[key] ?? '—'),
            row.conflict ? '待确认' : row.stale ? '已过期' : '已填报',
          ]) };
      }
      const columns = ['code', 'title', 'group', 'plan', 'actual', 'gap'];
      return { name, description, formula: formulaText(config) + ' 单位为' + config.unit + '。',
        headers: [...columns.map(key => config.labels[key]), '状态'],
        rows: board.rows.filter(row => !code || row.code === code).map(row => [...columns.map(key => row[key] ?? null),
          [row.conflict && '待确认', row.stale && '已过期', row.gap == null && '待填报'].filter(Boolean).join(' · ') || '已填报']) };
    };
    const submit = ({ deliveryId, values }) => {
      validate();
      if (access === 'view') fail('unavailable');
      try {
        this.receiveDelivery({ id, version, kind: access, values, deliveryId }, { sourceId: grantId, reporter, code }, actor);
      } catch (error) {
        if (['business/date', 'business/progress', 'business/status'].includes(error.code)) {
          return { message: config.showProgress === false ? '未提交，请核对截止日期和当前状态。' : '未提交，请核对截止日期、当前状态和完成进度（0–100 的整数）。' };
        }
        throw error;
      }
      return { message: '已收件，重复记录只计一次，冲突由负责人核对。回执 ' + deliveryId.slice(0, 12) };
    };
    const link = await openBusinessLink({ describe, submit, loopbackOnly: this.#loopbackOnly });
    try { validate(); if (this.#grants.size >= 20) fail('grant-limit'); }
    catch (e) { link.stop(); throw e; }
    const details = { grantId, id, access, reporter, code, projectId, expires };
    const stop = () => { clearInterval(check); this.#grants.delete(grantId); link.stop(); };
    const check = setInterval(() => { try { validate(); } catch { stop(); } }, 15000);
    check.unref();
    this.#grants.set(grantId, { ...details, stop });
    return { ...details, url: link.url };
  }
  canUse(ctx) {
    if (ctx?.actor?.kind !== 'local-owner' || ctx.external || ctx.cancelled || ctx.uncertain || ctx.agent?.signal?.aborted ||
        !ctx.employeeId || this.#store.getEmployee(ctx.employeeId)?.status !== 'active') return false;
    if (!ctx.projectId) return ctx.roomId === 'private:' + principalOf(ctx.actor) + ':' + ctx.employeeId;
    const project = this.#store.getProject(ctx.projectId);
    return ctx.roomId === ctx.projectId && this.#allowed(ctx.projectId, ctx.actor)
      && project.members.some(x => x.principalId === 'local:' + ctx.employeeId)
      && !project.members.some(x => /^(peer|human):/.test(x.principalId));
  }
  execute(name, args, ctx) {
    if (!this.canUse(ctx)) fail('unavailable');
    const tool = this.definitions.find(t => t.name === name);
    if (!tool || !matchesBusinessSchema(args, tool.parameters)) fail('invalid-input');
    const projectId = ctx.projectId ?? null;
    const employee = this.#store.getEmployee(ctx.employeeId).name;
    if (name === 'business_catalog') {
      return this.list({ includeDrafts: true }, ctx.actor)
        .filter(x => x.projectId === projectId && (!x.draft || x.employee === employee)).slice(0, 40).map(x => ({
        ...x, config: (x.draft ? this.#draft(x.id, ctx.actor) : this.#app(x.id, ctx.actor)).config,
      }));
    }
    if (Boolean(args.id) === Boolean(args.template)) fail('invalid-input');
    return transaction(this.#db, () => {
      const template = args.template && businessTemplate(args.template);
      // A fresh template must never overwrite a revision targeting a published app.
      const existing = args.id
        ? this.#db.prepare('SELECT id FROM drafts WHERE id=?').get(args.id)
        : this.#db.prepare(`SELECT id FROM drafts WHERE target IS NULL AND projectId IS ? AND employee=?
            AND json_extract(config,'$.name')=? ORDER BY createdAt DESC, rowid DESC LIMIT 1`)
          .get(projectId, employee, args.patch?.name ?? template.name);
      const draft = existing && this.#draft(existing.id, ctx.actor);
      const app = args.id && !draft ? this.#app(args.id, ctx.actor) : null;
      if ((app && app.projectId !== projectId) || (draft && (draft.projectId !== projectId || draft.employee !== employee))) fail('unavailable');
      const original = draft?.config ?? app?.config ?? template;
      const config = { ...original, ...args.patch, labels: { ...original.labels, ...args.patch?.labels } };
      if (args.id && original.mode !== config.mode) fail('mode');
      validateConfig(config);
      const id = draft?.id ?? randomUUID();
      if (draft) {
        this.#db.prepare('UPDATE drafts SET config=?, createdAt=? WHERE id=?')
          .run(JSON.stringify(config), Math.max(Date.now(), draft.createdAt + 1), id);
      } else {
        this.#db.prepare('INSERT INTO drafts VALUES(?,?,?,?,?,?,?)').run(id, app?.id ?? null, projectId, app?.version ?? 0,
          JSON.stringify(config), Date.now(), employee);
      }
      return { draftId: id, name: config.name, published: false, message: '草案已保存，请到业务应用预览并确认发布。' };
    });
  }
}
