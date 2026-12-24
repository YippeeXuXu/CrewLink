import { CrewLinkError, principalOf } from '../packages/runtime/shared.mjs';

const deny = () => { throw new CrewLinkError('chat/forward-denied'); };

// Resolve both endpoints again at dispatch time. Rebuild every quoted message from its identifier.
export function forwardInput({ sourceConversationId, messageIds, targetConversationId, note = '' }, store, actor, visibleRoomMessages) {
  const owner = principalOf(actor);
  const privatePrefix = 'private:' + owner + ':';
  function conversation(id, sending) {
    const project = store.getProject(id);
    if (project) {
      const cap = store.capabilities(id, actor);
      if (project.status !== 'active' || project.ownerPrincipalId !== owner || !cap.roomIds.includes(id) ||
          (sending && (!cap.canChat || !cap.canInvokeEmployees))) deny();
      if (project.joinedLinkId) {
        const link = store.listJoinedLinks(actor).find(item => item.id === project.joinedLinkId && item.roomId === id);
        if (!link || link.connectionStatus === 'offline') deny();
      }
      const audience = project.members.map(member => member.principalId);
      const external = Boolean(project.joinedLinkId || audience.some(p => p !== owner && !p.startsWith('local:')));
      const members = project.members.filter(member => member.principalId.startsWith('local:') &&
        store.getEmployee(member.principalId.slice(6))?.status === 'active');
      const recipient = members.find(member => member.role === 'coordinator') ?? members[0];
      return { audience, external, input: { projectId: id, employeeId: recipient?.principalId.slice(6) } };
    }
    if (id.startsWith(privatePrefix)) {
      const employeeId = id.slice(privatePrefix.length);
      if (!employeeId || store.getEmployee(employeeId)?.status !== 'active') deny();
      return { audience: [owner, 'local:' + employeeId], external: false, input: { employeeId } };
    }
    const peer = store.getPeerDm(id, actor);
    if (peer?.ownerPrincipalId !== owner || peer.status !== 'active') deny();
    return { audience: [owner], external: true, input: { roomId: id, kind: 'peer_dm' } };
  }

  const source = conversation(sourceConversationId, false);
  const target = conversation(targetConversationId, true);
  const requested = new Set(messageIds);
  const messages = visibleRoomMessages(sourceConversationId).filter(message => requested.has(message.messageId));
  if (!messages.length || messages.length !== messageIds.length || sourceConversationId === targetConversationId) deny();
  const body = messages.map(message => {
    if (message.roomId !== sourceConversationId || !message.audience.includes(owner)) deny();
    const author = message.authorPrincipalId;
    // There is no cross-project employee/partner sharing grant. Do not reattribute
    // a third party, a previous forward, or a restricted excerpt to the owner.
    if (target.external && (message.visibilityScope !== 'room_public' || message.role !== 'user' || author !== owner ||
        message.forwarded || message.replyTo || !Array.isArray(message.fileIds) || message.fileIds.length || message.attachments?.length ||
        !message.text?.trim() || !source.audience.every(id => message.audience.includes(id)))) deny();
    const name = author === owner ? store.getUserProfile().displayName :
      (author?.startsWith('local:') && store.getEmployee(author.slice(6))?.name) || message.authorLabel || '伙伴';
    return [name + '：', message.text?.trim(), ...(message.attachments ?? []).map(file => '[附件] ' + file.name)].filter(Boolean).join('\n');
  }).join('\n\n');
  const text = note.trim() ? '附言：' + note.trim() + '\n\n' + body : body;
  if (target.input.projectId && !target.input.employeeId) throw new CrewLinkError('employee/unavailable');
  return { ...target.input, text, forwarded: true, waitForAll: true };
}
