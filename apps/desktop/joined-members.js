import { distinctMentionNames } from '../../packages/shared/project-mentions.js';
import { canAssign, canPost } from '../../packages/shared/external-grants.js';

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
