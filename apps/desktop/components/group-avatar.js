export function groupMembers(project, employees = [], userProfile = {}, outgoingLinks = []) {
  const ownerId = project?.ownerPrincipalId ?? 'local-owner:owner';
  const peers = outgoingLinks.filter(link => link.projectId === project?.id).flatMap(link => link.joinedPeersJson ?? []);
  const members = [{ principalId: ownerId }, ...(project?.members ?? []).filter(m => m.principalId !== ownerId)];
  return [...new Map(members.map(member => [member.principalId, member])).values()].slice(0, 9).map(member => {
    if (member.principalId === 'local-owner:owner') return { ...userProfile, id: member.principalId, name: userProfile.displayName ?? '我' };
    const employee = employees.find(e => `local:${e.id}` === member.principalId);
    const peer = peers.find(p => (p.principalId ?? `human:${p.nodeId ?? p.id}`) === member.principalId);
    const externalEmployee = peers.flatMap(p => (p.employees ?? []).map(e => ({ ...e, principalId: e.principalId ?? `peer:${p.nodeId ?? p.id}:${e.employeeId}` }))).find(e => e.principalId === member.principalId);
    return { ...(employee ?? peer ?? externalEmployee ?? member), id: member.principalId, name: employee?.name ?? peer?.label ?? externalEmployee?.name ?? member.name ?? member.label ?? '外部伙伴' };
  });
}
export function groupGrid(count, size = 40) {
  const columns = count <= 1 ? 1 : count <= 4 ? 2 : 3;
  return { columns, cellSize: (size - 4 - (columns - 1) * 1.5) / columns };
}
