// Do not retain reply bodies, approval details or attachment metadata in the toast.
export function notificationTarget(event) {
  const { roomId } = event;
  if (!roomId) return null;
  if (event.type === 'run_status' && event.status === 'committed' && event.messageId && event.reason !== 'run/no-reply')
    return { roomId, messageId:event.messageId };
  const approval = event.type === 'approval_required' && event.approval;
  const choice = event.type === 'interaction' && event.interaction?.status === 'pending' && event.interaction;
  const id = approval?.id || choice?.id;
  return id ? { roomId, cardKey:JSON.stringify([roomId,approval?'approval':'choice',id]) } : null;
}
