import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CrewLinkError, openDatabase, principalOf, requireOwner } from '../packages/runtime/shared.mjs';
import { digest, retrospective } from '../packages/runtime/retrospective.mjs';

const object = properties => ({ type: 'object', properties });
const string = maxLength => ({ type: 'string', minLength: 1, maxLength, validate: value => !!value.trim() && !value.includes('\0') });
const signature = { type: 'string', maxLength: 64, pattern: /^[a-f0-9]{64}$/ };
export const RETROSPECTIVE_SCHEMAS = Object.freeze({
  'retrospective:read': object({ projectId: { ...string(256), pattern: /^[A-Za-z0-9_.:-]+$/, optional: true }, jobRole: { ...string(120), optional: true } }),
  'retrospective:adopt': object({ key: signature, revision: signature, name: { ...string(100), pattern: /^[^\r\n]+$/ }, body: string(6000) }),
  'retrospective:undo': object({ key: signature, skillId: { ...string(36), pattern: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/ } }),
});

const changed = () => { throw new CrewLinkError('retrospective/changed'); };
const fingerprint = row => digest([row.id, row.source, row.content, row.enabled]);
function unchanged(skill, receipt) {
  if (fingerprint(skill) === receipt.fingerprint) return true;
  // Pre-U-133 receipts also hashed the original single-employee defaults.
  return digest([skill.id, skill.source, skill.content, skill.enabled, 'selected', [receipt.employee_id], false]) === receipt.fingerprint;
}

export function retrospectiveHandlers({ runtime, actor, dataDir }) {
  const owner = principalOf(requireOwner(actor));
  const skills = runtime.skillRegistry;
  const withReceipts = handler => input => {
    requireOwner(actor);
    const db = openDatabase(join(dataDir, 'retrospective.sqlite'));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS adopted(
        proposal TEXT PRIMARY KEY, skill_id TEXT NOT NULL, employee_id TEXT NOT NULL, project_id TEXT,
        fingerprint TEXT NOT NULL, sources TEXT NOT NULL, saved_at INTEGER NOT NULL
      )`);
      return handler(input, db);
    } finally { db.close(); }
  };
  return {
    'retrospective:read': withReceipts(({jobRole,...scope} = {}, db) => {
      const filter = {...scope,...(jobRole ? {role:jobRole} : {})};
      const report = retrospective(runtime, actor, filter);
      const employees = new Map(report.employees.map(employee => [employee.id, employee.name]));
      const saved = [];
      for (const row of db.prepare('SELECT * FROM adopted ORDER BY saved_at DESC').iterate()) {
        if (!employees.has(row.employee_id) || (filter.projectId && row.project_id !== filter.projectId)) continue;
        const skill = skills.get(row.skill_id, actor);
        if (!skill) continue;
        const sources = JSON.parse(row.sources).filter(source => {
          const message = runtime.workspaceStore.getMessage(source.messageId);
          if (!message?.audience.includes(owner)) return false;
          if (!source.projectId) return message.roomId === 'private:' + owner + ':' + row.employee_id;
          const project = runtime.workspaceStore.getProject(source.projectId);
          return message.roomId === source.projectId && project?.status === 'active' && !project.joinedLinkId &&
            project.ownerPrincipalId === owner && project.members.some(member => member.principalId === 'local:' + row.employee_id);
        });
        saved.push({ key: row.proposal, skillId: row.skill_id, employee: employees.get(row.employee_id),
          name: skill.name, at: row.saved_at, sources, canUndo: unchanged(skill, row) });
      }
      const existing = new Set(saved.map(row => row.key));
      return { ...report, drafts: report.drafts.filter(row => !existing.has(row.key)), saved };
    }),
    'retrospective:adopt': withReceipts(({ key, revision, name, body }, db) => {
      const proposal = retrospective(runtime, actor).drafts.find(item => item.key === key);
      if (!proposal || proposal.revision !== revision) changed();
      const previous = db.prepare('SELECT skill_id FROM adopted WHERE proposal=?').get(key);
      if (previous && skills.get(previous.skill_id,actor)) changed();
      const content = '---\nname: ' + JSON.stringify(name.trim()) +
        '\ndescription: "根据本机多次验收记录整理的工作流程"\n---\n' + body.trim();
      const skill = { id: randomUUID(), source: 'custom', content, enabled: true };
      // Write a receipt before enabling the skill. An interrupted insert without its
      // matching skill is ignored, and no enabled skill can lose its rollback key.
      db.prepare('INSERT OR REPLACE INTO adopted VALUES(?,?,?,?,?,?,?)').run(key, skill.id, proposal.employeeId,
        proposal.projectId, fingerprint(skill), JSON.stringify(proposal.sources), Date.now());
      skills.save(skill, actor);
      return { skillId: skill.id };
    }),
    'retrospective:undo': withReceipts(({ key, skillId }, db) => {
      const row = db.prepare('SELECT * FROM adopted WHERE proposal=? AND skill_id=?').get(key, skillId);
      const skill = row && skills.get(skillId, actor);
      if (!skill || !unchanged(skill, row)) changed();
      skills.delete(skillId, actor);
      db.prepare('DELETE FROM adopted WHERE proposal=? AND skill_id=?').run(key, skillId);
      return { undone: true };
    }),
  };
}
