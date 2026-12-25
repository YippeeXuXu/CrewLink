import { extractMentionedEmployeeIds } from './mentions.js';
import { canAssign, canPost } from './external-grants.js';

export function distinctMentionNames(members) {
  const names = new Set();
  return members.map(person => {
    const name = person.name, badge = person.badge ?? '本方员工';
    const duplicate = members.some(other => other !== person && other.name === name);
    // A partner's name must never turn into a broadcast or a second mention.
    const qualified = /^(所有人|all)(?:$|[^a-z0-9])/i.test(name) || /[@＠]/.test(name)
      ? badge + '·' + name.replace(/[@＠]/g,'﹫') : duplicate ? name + '（' + badge + '）' : name;
    let label = qualified;
    for (let n=2; names.has(label) || (label !== name && members.some(other => other.name === label)); n++) label = qualified + n;
    names.add(label);
    return { ...person, name:label, ...(duplicate && { ambiguousName:name }) };
  });
}

// The host's external roster is for display and public chat only. Never take
// employee IDs or execution rights from a remote profile.
export function hostMentionMembers(project, employees) {
  const local = project.members.flatMap(m => {
    const employee = employees.find(e => 'local:' + e.id === m.principalId);
    return employee && employee.status !== 'disabled' ? [employee] : [];
  });
  const partners = project.members.flatMap(m => {
    if (!/^(human|peer):/.test(m.principalId) || !m.name) return [];
    const badge = m.principalId.startsWith('human:') ? '外部伙伴' : '外部员工';
    return [{id:m.principalId, name:m.name, badge, remote:true, callable:false, partnerName:m.partnerName}];
  });
  return distinctMentionNames(partners.length ? [...local.map(e => ({...e,badge:'本方员工'})), ...partners] : local);
}

export function projectMentions(text, roster, joined) {
  if (!/[@＠]/.test(text)) return {ids:[],externalIds:[],targets:[],ambiguous:false};
  // Broadcast alerts are independent of dispatch. An explicit name beside
  // @所有人 still targets just that employee.
  const ids = extractMentionedEmployeeIds(text, roster);
  const externalIds = [], targets = [];
  for (const id of ids) {
    const person = roster.find(p => p.id === id);
    if (!joined && person.remote) externalIds.push(id);
    else if (!joined || person.callable) targets.push(id);
  }
  // Bare namesakes must never dispatch arbitrarily.
  const ambiguous = !ids.length && roster.some(p => p.ambiguousName) &&
    extractMentionedEmployeeIds(text, roster.filter(p => p.ambiguousName).map(p => ({id:p.id,name:p.ambiguousName}))).length > 0;
  return { ids, externalIds, targets, ambiguous };
}

export function remoteBadge(member) {
  if (member.role === 'owner') return '发起人';
  if (member.principalId.startsWith('human:')) return '外部伙伴';
  return member.assignable ? '对方员工·可安排' : '对方员工';
}

// Keep non-dispatchable people in the mention list. A display name alone must
// never choose between a namesake on this device and one on the other side.
export function joinedMembers(project, link, employees, userProfile) {
  const members = project.members.flatMap(member => {
    const id = member.principalId;
    if (id === project.ownerPrincipalId) return [{ id, name:userProfile?.displayName || '我', badge:'外部伙伴' }];
    if (id.startsWith('local:')) {
      const employee = employees.find(e => 'local:' + e.id === id && e.status === 'active');
      if (!employee || !link?.broughtEmployeeIdsJson?.includes(employee.id)) return [];
      return [{ ...employee, badge:'本方员工', callable:canPost(link.accessLevel) }];
    }
    const callable = id.startsWith('peer:') && member.assignable === true && canAssign(link?.accessLevel);
    return [{ id, name:member.name ?? '外部伙伴', badge:remoteBadge({ ...member, assignable:callable }), remote:true, callable }];
  });
  return distinctMentionNames(members);
}
